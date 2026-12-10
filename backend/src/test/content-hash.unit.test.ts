import test from 'node:test';
import assert from 'node:assert/strict';
import { examContentHash, gameContentHash, questionContentHash } from '../common/content-hash';

/**
 * The content hash is what makes «this exact question already exists» a
 * database lookup instead of a scan. It must follow the content only: the
 * same question filed under another chapter is still the same question, while
 * a different answer key is a different one.
 */

const BASE = {
  type: 'mcq',
  text: 'مجموع ۲ و ۳ چند است؟',
  options: ['۴', '۵', '۶', '۷'],
  correct: 1
};

test('the hash is a sha256 hex digest', () => {
  assert.match(questionContentHash(BASE), /^[0-9a-f]{64}$/);
});

test('the same question under another chapter, grade or tags is the same content', () => {
  const moved = Object.assign({}, BASE, { chapter: 'فصل ۲', grade: 'هشتم', subject: 'ریاضی', tags: ['جمع'] });
  assert.equal(questionContentHash(BASE), questionContentHash(moved));
});

test('a different answer key or option set is different content', () => {
  const otherAnswer = Object.assign({}, BASE, { correct: 2 });
  const otherOptions = Object.assign({}, BASE, { options: ['۴', '۵', '۶', '۸'] });
  assert.notEqual(questionContentHash(BASE), questionContentHash(otherAnswer));
  assert.notEqual(questionContentHash(BASE), questionContentHash(otherOptions));
});

test('an exam hash follows its title and its questions', () => {
  const one = examContentHash({ title: 'آزمون فصل ۱' }, [BASE]);
  assert.equal(one, examContentHash({ title: 'آزمون فصل ۱' }, [BASE]));
  assert.notEqual(one, examContentHash({ title: 'آزمون فصل ۲' }, [BASE]));
  assert.notEqual(one, examContentHash({ title: 'آزمون فصل ۱' }, [BASE, BASE]));
});

test('a game hash follows its type, title and content', () => {
  const game = { gameType: 'quiz', title: 'بازی جمع', content: { stages: [{ text: '۲+۳' }] } };
  assert.equal(gameContentHash(game), gameContentHash(Object.assign({}, game)));
  assert.notEqual(gameContentHash(game), gameContentHash(Object.assign({}, game, { title: 'بازی تفریق' })));
  assert.notEqual(gameContentHash(game), gameContentHash(Object.assign({}, game, { gameType: 'memory' })));
});
