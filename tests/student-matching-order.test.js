'use strict';
/*
 * Server-mode student sheet: the right column of a matching question.
 *
 * The frozen exam snapshot always ships rightOptions sorted by pair id, so a
 * question that asked for shuffleRight was silently rendered in the sorted
 * order — the flag was a no-op in server mode. These tests pin the render-time
 * contract: the order differs from the snapshot's sorted order when the flag
 * is set, is a pure permutation of the same pair ids (the answer map is keyed
 * by pair id, never by position), and is stable across re-renders of the same
 * view, while the snapshot content itself is never touched.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
require(path.join(__dirname, '..', 'src', 'ui', 'server.js'));

const { CM } = shim;

// Exactly what the server snapshot emits: pairs sorted by pair id.
const pairs = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, index) => ({ id, left: 'مورد ' + id }));
const rightOptions = pairs.map((pair) => ({ id: pair.id, text: 'گزینه ' + pair.id }));
const sortedIds = rightOptions.map((option) => option.id);

test('shuffleRight is honoured: the rendered order differs from the sorted snapshot order', () => {
  const question = { id: 'q_match', type: 'matching', pairs, rightOptions, shuffleRight: true };
  const rendered = CM.server.matchingRightOptions('attempt_1', question);
  assert.deepEqual(rendered.map((option) => option.id).sort(), sortedIds, 'the same options, only reordered');
  assert.notDeepEqual(rendered.map((option) => option.id), sortedIds, 'the right column is shuffled');
});

test('the shuffled order is stable across re-renders of the same view', () => {
  const question = { id: 'q_match', type: 'matching', pairs, rightOptions, shuffleRight: true };
  const first = CM.server.matchingRightOptions('attempt_1', question).map((option) => option.id);
  const second = CM.server.matchingRightOptions('attempt_1', question).map((option) => option.id);
  const third = CM.server.matchingRightOptions('attempt_1', question).map((option) => option.id);
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
});

test('without the flag the snapshot order is rendered unchanged', () => {
  const question = { id: 'q_match', type: 'matching', pairs, rightOptions, shuffleRight: false };
  assert.deepEqual(CM.server.matchingRightOptions('attempt_1', question), rightOptions);
});

test('a single option is never shuffled away from itself', () => {
  const question = { id: 'q_match', type: 'matching', pairs: [pairs[0]], rightOptions: [rightOptions[0]], shuffleRight: true };
  assert.deepEqual(CM.server.matchingRightOptions('attempt_1', question), [rightOptions[0]]);
});

test('the snapshot content itself is not modified by the render-time shuffle', () => {
  const question = { id: 'q_match', type: 'matching', pairs, rightOptions, shuffleRight: true };
  CM.server.matchingRightOptions('attempt_1', question);
  assert.deepEqual(question.rightOptions.map((option) => option.id), sortedIds, 'rightOptions stay sorted as frozen');
});