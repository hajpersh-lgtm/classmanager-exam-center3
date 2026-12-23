import test from 'node:test';
import assert from 'node:assert/strict';
import { orderByIds, shuffledIds } from '../modules/exams/attempt-order';

/**
 * The question order one attempt runs in — the pure half of the shuffle.
 *
 * Proven here, without a database or a server:
 *
 *  1. `shuffledIds` is a permutation: same ids, none lost, none duplicated, and
 *     the caller's array is never mutated;
 *  2. the same random source produces the same order (the order is a decision
 *     the attempt stores, not something recomputed per read);
 *  3. the shuffle is unbiased: over many draws with a seeded source, every id
 *     reaches the first position about equally often;
 *  4. `orderByIds` re-applies a stored order and stays total when the stored
 *     order and the snapshot disagree — a question the order does not name is
 *     kept at the end, an id the snapshot no longer has is skipped, and a
 *     repeated id is not duplicated.
 */

/** A small deterministic PRNG (mulberry32), so the "random" test is repeatable. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return (maxExclusive: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.min(maxExclusive - 1, Math.floor(value * maxExclusive));
  };
}

const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

test('shuffledIds returns a permutation and leaves the input alone', () => {
  const source = ids.slice();
  const order = shuffledIds(source, seeded(7));
  assert.deepEqual(source, ids, 'the caller’s array must not be reordered');
  assert.equal(order.length, ids.length);
  assert.deepEqual(order.slice().sort(), ids.slice().sort());
  assert.equal(new Set(order).size, ids.length);
});

test('the same source produces the same order', () => {
  assert.deepEqual(shuffledIds(ids, seeded(11)), shuffledIds(ids, seeded(11)));
});

test('the first position is not biased towards any id', () => {
  const draws = 6000;
  const counts = new Map(ids.map((id) => [id, 0]));
  for (let run = 0; run < draws; run += 1) {
    const order = shuffledIds(ids, seeded(run + 1));
    counts.set(order[0], (counts.get(order[0]) || 0) + 1);
  }
  // Each id is expected in 1000 of 6000 draws. A wide band keeps the test
  // deterministic (the source is seeded) while still failing loudly on a real
  // bias — a fixed order, a broken swap or an off-by-one loop.
  const expected = draws / ids.length;
  for (const id of ids) {
    const seen = counts.get(id) || 0;
    assert.ok(
      seen > expected * 0.8 && seen < expected * 1.2,
      `${id} started ${seen} of ${draws} draws; expected about ${expected}`
    );
  }
});

test('orderByIds applies a stored order without losing or duplicating a question', () => {
  const questions = [{ id: 'q1' }, { id: 'q2' }, { id: 'q3' }];
  assert.deepEqual(
    orderByIds(questions, ['q3', 'q1', 'q2']).map((row) => row.id),
    ['q3', 'q1', 'q2']
  );
  // A question the stored order does not name stays, after the named ones.
  assert.deepEqual(
    orderByIds(questions, ['q3']).map((row) => row.id),
    ['q3', 'q1', 'q2']
  );
  // An id the snapshot no longer holds is skipped, and a repeated id is not
  // applied twice.
  assert.deepEqual(
    orderByIds(questions, ['q2', 'gone', 'q2', 'q1']).map((row) => row.id),
    ['q2', 'q1', 'q3']
  );
  // No stored order (an attempt written before the feature) keeps the original.
  assert.deepEqual(orderByIds(questions, null).map((row) => row.id), ['q1', 'q2', 'q3']);
  assert.deepEqual(orderByIds(questions, []).map((row) => row.id), ['q1', 'q2', 'q3']);
});
