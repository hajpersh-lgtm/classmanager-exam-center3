'use strict';
/*
 * Scoring rules: a score from the PDF is read exactly, an even split only runs
 * on request, and rebalancing moves the adjustable questions only — never a
 * value the PDF stated, never below the minimum and never past the maximum.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

const scoring = () => CM.scoring;

function sum(rows) {
  return Math.round(rows.reduce((total, row) => total + row.points, 0) * 100) / 100;
}

test('scoring — a stated score is read exactly and missing stays distinct from invalid', () => {
  setup();
  const S = scoring();
  assert.deepEqual(S.readScore(2.75), { state: 'ok', value: 2.75, raw: 2.75 });
  assert.deepEqual(S.readScore('2.75'), { state: 'ok', value: 2.75, raw: '2.75' });
  assert.deepEqual(S.readScore('0.25'), { state: 'ok', value: 0.25, raw: '0.25' });
  // CMQ 3.0: the smallest increment is a quarter, so a mark between two
  // quarters is refused with a reason instead of being rounded to something
  // the teacher never wrote.
  assert.equal(S.readScore(1.333).state, 'invalid');
  assert.equal(S.readScore(1.333).reason, 'QUARTER');
  assert.equal(S.readScore(0.78).state, 'invalid');
  assert.equal(S.readScore(undefined).state, 'missing');
  assert.equal(S.readScore('').state, 'missing');
  assert.equal(S.readScore(0).state, 'invalid');
  assert.equal(S.readScore(-2).state, 'invalid');
  assert.equal(S.readScore(101).state, 'invalid');
  assert.equal(S.readScore('abc').state, 'invalid');
});

test('scoring — the total is the sum of the question points', () => {
  setup();
  assert.equal(scoring().totalOf([{ points: 2 }, { points: 3.5 }, { points: 1.333 }]), 6.83);
  assert.equal(scoring().totalOf([]), 0);
});

test('scoring — an even split reaches the target in 0.25 steps', () => {
  setup();
  const result = scoring().evenSplit(20, 3);
  assert.equal(result.ok, true);
  assert.deepEqual(result.points, [6.75, 6.75, 6.5]);
  assert.equal(result.points.reduce((a, b) => a + b, 0), 20);
});

test('scoring — an even split refuses an unreachable or non-quarter target', () => {
  setup();
  const S = scoring();
  assert.equal(S.evenSplit(0, 3).reason, 'TARGET_INVALID');
  assert.equal(S.evenSplit(0.5, 3).reason, 'TARGET_TOO_LOW');
  assert.equal(S.evenSplit(20, 0).reason, 'NO_QUESTIONS');
  assert.equal(S.evenSplit(20.1, 3).reason, 'TARGET_NOT_QUARTER');
});

test('scoring — rebalancing brings the total to the target and leaves PDF scores alone', () => {
  setup();
  const rows = [
    { questionId: 'q-1', points: 5, locked: true },
    { questionId: 'q-2', points: 1, locked: false },
    { questionId: 'q-3', points: 3, locked: false }
  ];
  const result = scoring().rebalance(rows, 1, 20);
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].points, 5, 'the PDF score never moves');
  assert.equal(sum(result.rows), 20);
  assert.equal(result.rows[1].points, 1);
  assert.equal(result.rows[2].points, 14);
  // Every other field survives, so the edited rows can still be saved.
  assert.deepEqual(result.rows.map((row) => row.questionId), ['q-1', 'q-2', 'q-3']);
});

test('scoring — rebalancing spreads proportionally over the adjustable questions', () => {
  setup();
  const rows = [
    { points: 2, locked: false },
    { points: 6, locked: false },
    { points: 2, locked: false }
  ];
  const result = scoring().rebalance(rows, 0, 20);
  assert.equal(result.ok, true);
  assert.equal(sum(result.rows), 20);
  assert.equal(result.rows[0].points, 2);
  assert.ok(result.rows[1].points > result.rows[2].points, 'the larger question keeps the larger share');
});

test('scoring — a legacy PDF score that is not a quarter value refuses the rebalance', () => {
  setup();
  const rows = [
    { points: 1.333, locked: true },
    { points: 1.333, locked: true },
    { points: 1.333, locked: true },
    { points: 1, locked: false },
    { points: 1, locked: false }
  ];
  const result = scoring().rebalance(rows, 3, 20);
  // The remainder after the locked values is not a whole quarter, so no set of
  // quarter marks can reach the target. Nothing is changed and the caller is
  // told why, instead of a fractional mark being invented.
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'TARGET_NOT_QUARTER');
});

test('scoring — rebalancing never drops a question below the minimum', () => {
  setup();
  const result = scoring().rebalance([{ points: 20 }, { points: 0.25 }], 0, 20);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'TARGET_TOO_LOW');
});

test('scoring — rebalancing keeps every value inside the maximum', () => {
  setup();
  const result = scoring().rebalance([{ points: 1 }, { points: 99 }, { points: 1 }], 0, 199);
  assert.equal(result.ok, true);
  assert.ok(result.rows.every((row) => row.points >= 0.25 && row.points <= 100));
  assert.equal(sum(result.rows), 199);
});

test('scoring — an unreachable target changes nothing and says why', () => {
  setup();
  const S = scoring();
  assert.equal(S.rebalance([{ points: 1 }, { points: 1 }], 0, 0.1).reason, 'TARGET_NOT_QUARTER');
  assert.equal(S.rebalance([{ points: 1 }, { points: 1 }, { points: 1 }], 0, 0.25).reason, 'TARGET_TOO_LOW');
  assert.equal(S.rebalance([{ points: 1 }, { points: 1 }], 0, 1000).reason, 'TARGET_TOO_HIGH');
  assert.equal(S.rebalance([{ points: 4, locked: true }], 0, 20).reason, 'NO_ADJUSTABLE');
  assert.equal(S.rebalance([{ points: 1 }, { points: 1 }], 0, 0).reason, 'TARGET_INVALID');
});

test('scoring — the AI suggestion is read from JSON, plain text and Persian digits', () => {
  setup();
  const S = scoring();
  assert.equal(S.readSuggestion('{"points": 2.5}'), 2.5);
  assert.equal(S.readSuggestion('بارم پیشنهادی: ۳٫۷۵'), 3.75);
  assert.equal(S.readSuggestion('0.5'), 0.5);
  assert.equal(S.readSuggestion('نامشخص'), null);
  assert.equal(S.readSuggestion('{"points": 0}'), null);
  assert.equal(S.readSuggestion('{"points": 500}'), null);
});

test('scoring — the suggestion prompt carries the type, difficulty and expected answer', () => {
  setup();
  const prompt = scoring().suggestionPrompt({
    type: 'mcq',
    text: 'حاصل ۲+۲ چند است؟',
    difficulty: 'آسان',
    options: ['۳', '۴', '۵'],
    correct: 1
  });
  assert.match(prompt.prompt, /حاصل ۲\+۲/);
  assert.match(prompt.prompt, /آسان/);
  assert.match(prompt.prompt, /۴/);
  assert.match(prompt.system, /JSON/);
});
