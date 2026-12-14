'use strict';
/*
 * Exam reliability (R4) — KR-20 and Cronbach's alpha with hand-calculated
 * fixtures. The expected coefficients below were computed by hand from the
 * matrices in each test, not by re-running the implementation, so a change in
 * the formula or in the eligibility rules fails a real number.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

require('./support/harness');

const A = globalThis.CM.analytics;

/** Columns are items, each aligned to the same 12 answer sheets. */
function items(columns, points) {
  return columns.map((scores, index) => ({
    id: 'q' + (index + 1),
    points: points[index],
    scores: scores
  }));
}

// 12 students, four dichotomous items (mcq/tf scored 0 or full marks).
// p = [8/12, 8/12, 7/12, 7/12], sum p*q = 0.9305556,
// total variance (population) = 19/12 = 1.5833333
// KR-20 = 4/3 * (1 - 0.9305556 / 1.5833333) = 0.5497076 -> 0.550
const KR20_COLUMNS = [
  [1, 1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 0],
  [1, 1, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0],
  [1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 1, 1],
  [1, 1, 0, 1, 1, 1, 0, 1, 0, 0, 1, 0]
];

// 12 students, three polytomous items (0..2 partial credit).
// item variances = 0.638889, 0.666667, 0.722222; total variance = 67/12 = 5.5833333
// alpha = 3/2 * (1 - 2.027778 / 5.583333) = 0.955224 -> 0.955
const ALPHA_COLUMNS = [
  [2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 2, 0],
  [2, 2, 2, 1, 1, 1, 1, 0, 0, 0, 2, 0],
  [2, 2, 1, 1, 0, 0, 0, 0, 0, 0, 2, 0]
];

test('KR-20 matches the hand-calculated coefficient for dichotomous items', () => {
  const result = A.reliability(items(KR20_COLUMNS, [1, 1, 1, 1]), 12);
  assert.equal(result.available, true);
  assert.equal(result.metric, 'kr20');
  assert.equal(result.metricLabel, 'KR-20');
  assert.equal(result.coefficient, 0.55);
  assert.equal(result.students, 12);
  assert.equal(result.items, 4);
  assert.equal(result.interpretation.level, 'low');
  assert.match(result.caution, /همسانی درونی/);
});

test("Cronbach's alpha matches the hand-calculated coefficient for partial credit", () => {
  const result = A.reliability(items(ALPHA_COLUMNS, [2, 2, 2]), 12);
  assert.equal(result.available, true);
  assert.equal(result.metric, 'cronbach');
  assert.equal(result.metricLabel, 'آلفای کرونباخ');
  assert.equal(result.coefficient, 0.955);
  assert.equal(result.students, 12);
  assert.equal(result.items, 3);
  assert.equal(result.interpretation.level, 'very_high');
  assert.ok(Number.isFinite(result.coefficient));
  assert.ok(result.coefficient <= 1);
});

test('a mixed exam uses alpha, never KR-20 on non-dichotomous scores', () => {
  const columns = KR20_COLUMNS.slice(0, 3).concat([[2, 1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 0]]);
  const result = A.reliability(items(columns, [1, 1, 1, 2]), 12);
  assert.equal(result.available, true);
  assert.equal(result.metric, 'cronbach');
});

test('different item scales are scored on their actual values', () => {
  // Item maxima 2, 5 and 3; alpha = 1.5 * (1 - 4.73 / 12.41) = 0.9282837 -> 0.928
  const columns = [
    [2, 2, 1, 1, 1, 1, 0, 0, 0, 0],
    [5, 5, 3, 3, 2, 2, 1, 1, 0, 0],
    [3, 3, 2, 2, 1, 1, 1, 0, 0, 0]
  ];
  const result = A.reliability(items(columns, [2, 5, 3]), 10);
  assert.equal(result.available, true);
  assert.equal(result.metric, 'cronbach');
  assert.equal(result.coefficient, 0.928);
});

test('the minimum student sample is enforced with a Persian reason and the count', () => {
  const result = A.reliability(items(KR20_COLUMNS, [1, 1, 1, 1]), 9);
  assert.equal(result.available, false);
  assert.equal(result.coefficient, null);
  assert.equal(result.students, 9);
  assert.equal(result.items, 4);
  assert.match(result.reason, /۱۰ پاسخ‌برگ/);
});

test('the minimum item count is enforced with a Persian reason and the count', () => {
  const result = A.reliability(items(KR20_COLUMNS.slice(0, 2), [1, 1]), 12);
  assert.equal(result.available, false);
  assert.equal(result.students, 12);
  assert.equal(result.items, 2);
  assert.match(result.reason, /۳ سؤال/);
});

test('zero total variance is reported as unavailable, never as a coefficient', () => {
  const perfect = new Array(12).fill(1);
  const result = A.reliability(items([perfect, perfect, perfect], [1, 1, 1]), 12);
  assert.equal(result.available, false);
  assert.equal(result.coefficient, null);
  assert.match(result.reason, /واریانس/);
});

test('a sheet missing an item score is dropped, not filled with zero', () => {
  const columns = KR20_COLUMNS.map((column) => column.slice());
  columns[0][3] = null; // the fourth sheet has no score on the first item
  const result = A.reliability(items(columns, [1, 1, 1, 1]), 12);
  assert.equal(result.available, true);
  assert.equal(result.students, 11);
  assert.equal(result.items, 4);
});

test('a non-numeric score drops the sheet and never yields NaN', () => {
  const columns = KR20_COLUMNS.map((column) => column.slice());
  columns[1][5] = Number.NaN;
  const result = A.reliability(items(columns, [1, 1, 1, 1]), 12);
  assert.equal(result.available, true);
  assert.equal(result.students, 11);
  assert.ok(Number.isFinite(result.coefficient));
});

test('empty or malformed input returns a structured unavailable result', () => {
  const empty = A.reliability([], 0);
  assert.equal(empty.available, false);
  assert.equal(empty.coefficient, null);
  assert.ok(empty.reason);
  const malformed = A.reliability([{ id: 'x', points: 0, scores: [1, 0] }, null], 2);
  assert.equal(malformed.available, false);
  assert.equal(malformed.items, 0);
});

test('coefficients are rounded to three decimals', () => {
  const result = A.reliability(items(ALPHA_COLUMNS, [2, 2, 2]), 12);
  assert.equal(String(result.coefficient).split('.')[1].length, 3);
});

test('the interpretation bands stay cautious and educational', () => {
  assert.equal(A.reliabilityBand(0.95).level, 'very_high');
  assert.equal(A.reliabilityBand(0.82).level, 'high');
  assert.equal(A.reliabilityBand(0.74).level, 'acceptable');
  assert.equal(A.reliabilityBand(0.64).level, 'borderline');
  assert.equal(A.reliabilityBand(0.2).level, 'low');
  assert.equal(A.reliabilityBand(null), null);
});
