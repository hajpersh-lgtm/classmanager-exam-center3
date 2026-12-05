import test from 'node:test';
import assert from 'node:assert/strict';
import { hashSecret, verifySecret, studentCode, pinValue } from '../modules/auth/password';
import { RateLimiter } from '../modules/auth/rate-limit';
import {
  PERMISSIONS,
  SUPER_ADMIN_PERMISSIONS,
  permissionsForRole,
  roleForUser,
  roleHasPermission
} from '../modules/admin/permissions';
import { secretsMatch } from '../modules/admin/secrets';
import { shared } from '../shared/engine';

test('password hashing: scrypt hashes are salted, verifiable and never plaintext', () => {
  const first = hashSecret('Secret12345');
  const second = hashSecret('Secret12345');
  assert.notEqual(first, second, 'two hashes of the same password must differ (unique salt)');
  assert.ok(first.startsWith('scrypt$'));
  assert.ok(!first.includes('Secret12345'));
  assert.equal(verifySecret('Secret12345', first), true);
  assert.equal(verifySecret('wrong', first), false);
  assert.equal(verifySecret('', first), false);
  assert.equal(verifySecret('x', null), false);
  assert.equal(verifySecret('x', 'garbage'), false);
});

test('student codes and PINs are generated, not hardcoded', () => {
  const codes = new Set(Array.from({ length: 20 }, () => studentCode()));
  assert.ok(codes.size > 15);
  for (const code of codes) assert.match(code, /^[A-Z2-9]{6}$/);
  const pin = pinValue();
  assert.match(pin, /^\d{6}$/);
});

test('platform roles: only a stored platform admin gets admin permissions', () => {
  assert.equal(roleForUser({ isPlatformAdmin: true }), 'super_admin');
  assert.equal(roleForUser({ isPlatformAdmin: false }), 'teacher');
  assert.equal(roleForUser(null), 'teacher');
  assert.deepEqual(permissionsForRole('teacher'), []);
  assert.deepEqual(permissionsForRole('student'), []);
  assert.deepEqual(permissionsForRole('super_admin'), SUPER_ADMIN_PERMISSIONS);
  for (const permission of Object.values(PERMISSIONS)) {
    assert.equal(roleHasPermission('super_admin', permission), true);
    assert.equal(roleHasPermission('teacher', permission), false);
  }
});

test('bootstrap secret comparison is constant-time and rejects empty values', () => {
  assert.equal(secretsMatch('correct-secret-value', 'correct-secret-value'), true);
  assert.equal(secretsMatch('wrong-secret-value', 'correct-secret-value'), false);
  assert.equal(secretsMatch('', 'correct-secret-value'), false);
  assert.equal(secretsMatch('correct-secret-value', ''), false);
  assert.equal(secretsMatch(null, 'correct-secret-value'), false);
});

test('rate limiter blocks after the configured number of attempts and resets', () => {
  const limiter = new RateLimiter(2, 60_000);
  limiter.hit('k');
  limiter.hit('k');
  assert.throws(() => limiter.hit('k'));
  limiter.reset('k');
  limiter.hit('k');
});

test('shared grading engine preserves v1.3/v1.4 rules for all eight types', () => {
  const g = shared.grading;
  const settings = shared.schema.defaultGradingSettings();

  assert.equal(g.gradeAnswer({ type: 'mcq', options: ['a', 'b'], correct: 1, points: 2 }, 1, settings).earned, 2);
  assert.equal(g.gradeAnswer({ type: 'mcq', options: ['a', 'b'], correct: 1, points: 2 }, 0, settings).earned, 0);

  assert.equal(g.gradeAnswer({ type: 'multi', options: ['a', 'b', 'c'], correctIndexes: [0, 2], points: 3 }, [2, 0], settings).earned, 3);
  assert.equal(g.gradeAnswer({ type: 'multi', options: ['a', 'b', 'c'], correctIndexes: [0, 2], points: 3 }, [0], settings).earned, 0);

  assert.equal(g.gradeAnswer({ type: 'tf', correct: true, points: 1 }, true, settings).earned, 1);
  assert.equal(g.gradeAnswer({ type: 'tf', correct: true, points: 1 }, false, settings).earned, 0);

  assert.equal(g.gradeAnswer({ type: 'essay', points: 5 }, 'text', settings).requiresManual, true);

  assert.equal(g.gradeAnswer({ type: 'fill', acceptedAnswers: ['تهران'], points: 1 }, ' تهران ', settings).earned, 1);

  const matching = {
    type: 'matching',
    points: 4,
    pairs: [
      { id: 'a', left: 'A', right: '1' },
      { id: 'b', left: 'B', right: '2' }
    ]
  };
  assert.equal(g.gradeAnswer(matching, { a: 'a' }, settings).earned, 2);
  assert.equal(g.gradeAnswer(matching, { a: 'a', b: 'b' }, settings).earned, 4);

  assert.equal(g.gradeAnswer({ type: 'numeric', numericAnswer: 10, tolerance: 0.5, points: 2 }, '10.4', settings).earned, 2);
  assert.equal(g.gradeAnswer({ type: 'numeric', numericAnswer: 10, tolerance: 0.5, points: 2 }, '11', settings).earned, 0);

  assert.equal(g.gradeAnswer({ type: 'short', acceptedAnswers: ['پایتخت'], points: 1 }, 'پایتخت', settings).earned, 1);
  assert.equal(g.gradeAnswer({ type: 'short', acceptedAnswers: [], points: 1 }, 'anything', settings).requiresManual, true);
  assert.equal(g.gradeAnswer({ type: 'short', acceptedAnswers: [], points: 1 }, 'anything', settings).earned, 0);
});
