import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DedupService } from '../modules/dedup/dedup.service';
import { shared } from '../shared/engine';

/**
 * The content identity of a question (dedup.questionHash), pinned for grouped
 * true/false questions.
 *
 * Two grouped questions that share one instruction line are different questions
 * whenever their statements differ, so the statements — their texts, their own
 * answers and their own marks, in order — are part of the hash. Their generated
 * ids are not: the same content published from two workspaces must still hash
 * the same way.
 *
 * A question with no statements must hash exactly as it did before grouped
 * true/false existed, so no stored content hash has to be rewritten.
 *
 * The hash is pure (it reads no repository), so the service is built with empty
 * dependencies; the database path that uses it is covered by
 * dedup.test.ts (the scan over real rows).
 */
const dedup = new DedupService({} as any, {} as any, {} as any, {} as any);

function grouped(overrides: Record<string, any> = {}) {
  return Object.assign(
    {
      type: 'tf',
      text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
      options: [],
      correct: null,
      correctIndexes: [],
      pairs: [],
      numericAnswer: null,
      tolerance: 0,
      acceptedAnswers: [],
      explanation: '',
      mediaUrl: '',
      formulas: [],
      statements: [
        { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 },
        { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
      ]
    },
    overrides
  );
}

test('the same instruction line with different statements is not the same question', () => {
  const base = dedup.questionHash(grouped());
  const otherText = dedup.questionHash(
    grouped({
      statements: [
        { id: 's-1', text: 'آب در دمای ۹۰ درجه می‌جوشد.', correct: true, points: 0.5 },
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 },
        { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
      ]
    })
  );
  assert.notEqual(otherText, base, 'a rewritten statement changes the content identity');

  const otherOrder = dedup.questionHash(
    grouped({
      statements: [
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 },
        { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
        { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
      ]
    })
  );
  assert.notEqual(otherOrder, base, 'the order of the statements is part of the content');

  const otherAnswer = dedup.questionHash(
    grouped({
      statements: [
        { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: true, points: 1 },
        { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
      ]
    })
  );
  assert.notEqual(otherAnswer, base, 'a different answer is a different question');

  const otherMark = dedup.questionHash(
    grouped({
      statements: [
        { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.75 },
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.75 },
        { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
      ]
    })
  );
  assert.notEqual(otherMark, base, 'a different mark on a statement is a different question');

  const fewer = dedup.questionHash(
    grouped({
      statements: [
        { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 1 },
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 }
      ]
    })
  );
  assert.notEqual(fewer, base, 'a dropped statement changes the content identity');
});

test('the same content hashes the same way whatever ids it was saved with', () => {
  const first = dedup.questionHash(grouped());
  const second = dedup.questionHash(
    grouped({
      statements: [
        { id: 'stmt-aaa', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
        { id: 'stmt-bbb', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 },
        { id: 'stmt-ccc', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
      ]
    })
  );
  assert.equal(second, first, 'a statement id is generated per row, so it is not content');
  assert.equal(dedup.questionHash(grouped()), first, 'the same content always hashes the same way');
});

test('a question without statements keeps the hash it had before grouped true/false existed', () => {
  const legacy = {
    type: 'mcq',
    text: 'پایتخت ایران کجاست؟',
    options: ['تهران', 'شیراز', 'تبریز'],
    correct: 0
  };
  // The pre-existing field list, hashed independently of the service: the
  // statements key is simply absent, so every stored hash still matches.
  const expected = createHash('sha256')
    .update(
      shared.dedup.canonicalJson({
        type: 'mcq',
        text: 'پایتخت ایران کجاست؟',
        options: ['تهران', 'شیراز', 'تبریز'],
        correct: 0,
        correctIndexes: [],
        pairs: [],
        numericAnswer: null,
        tolerance: 0,
        acceptedAnswers: [],
        explanation: '',
        mediaUrl: '',
        formulas: []
      })
    )
    .digest('hex');
  assert.equal(dedup.questionHash(legacy), expected);
  // An empty statement list adds no key at all, so a row that carries one
  // hashes exactly like the legacy row that does not.
  assert.equal(dedup.questionHash(Object.assign({}, legacy, { statements: [] })), expected);
  // A single-claim true/false question is a different content identity from a
  // grouped one with the same instruction line.
  const single = { type: 'tf', text: 'زمین گرد است.', correct: true };
  assert.notEqual(dedup.questionHash(Object.assign({}, single, { statements: grouped().statements })), dedup.questionHash(single));
});

test('a statement row that is not an object never becomes content', () => {
  const clean = dedup.questionHash(grouped());
  const junk = dedup.questionHash(grouped({ statements: (grouped().statements as any[]).concat([null, 'x', 7]) }));
  assert.equal(junk, clean, 'a corrupt row is ignored instead of changing the hash');
});
