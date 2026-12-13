'use strict';
/*
 * Matching-pair editing: the «جفت‌ها» textarea round-trip.
 *
 * The stored sides of a pair may themselves contain '=' (a formula like
 * «x = 5»), so a plain `line.split('=')` silently truncated them and rewrote
 * the answer key on a routine edit. These tests pin the contract: the marked
 * separator survives any content, the visible textarea text stays the familiar
 * `left = right`, and old plain lines still parse exactly as before — so a
 * stored question is never rewritten by opening and saving it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
require(path.join(__dirname, '..', 'src', 'core', 'taxonomy.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'teacher-question-bank.js'));

const { CM } = shim;
const bank = CM.teacherQuestionBank;
// The zero-width mark is invisible; the rendered text never shows it.
const MARK = '​';

test('a pair whose left side is «x = 5» survives open + save unchanged', () => {
  const stored = [
    { id: 'pair_a', left: 'x = 5', right: 'پنج' },
    { id: 'pair_b', left: 'آب', right: 'H2O' }
  ];
  // Opening the form serializes the stored pairs into the textarea; saving
  // parses them back. Both sides must come back exactly as stored.
  const reopened = bank.parsePairsText(bank.pairsToText(stored));
  assert.deepEqual(reopened.map((pair) => [pair.left, pair.right]), [
    ['x = 5', 'پنج'],
    ['آب', 'H2O']
  ]);
});

test('a pair whose right side contains «=» also round-trips', () => {
  const stored = [{ id: 'pair_c', left: 'مساحت مستطیل', right: 'a = b × h' }];
  const reopened = bank.parsePairsText(bank.pairsToText(stored));
  assert.deepEqual(reopened.map((pair) => [pair.left, pair.right]), [['مساحت مستطیل', 'a = b × h']]);
});

test('the visible textarea text is still «left = right»', () => {
  const stored = [
    { id: 'pair_a', left: 'x = 5', right: 'پنج' },
    { id: 'pair_b', left: 'آب', right: 'H2O' }
  ];
  const text = bank.pairsToText(stored);
  assert.equal(
    text.split(MARK).join(''),
    stored.map((pair) => pair.left + ' = ' + pair.right).join('\n')
  );
  // The mark the parser relies on really is in the serialized line.
  assert.ok(text.indexOf(MARK) >= 0, 'the separator is marked');
});

test('old plain «left = right» lines still parse exactly as before', () => {
  assert.deepEqual(bank.parsePairsText('آب = H2O\nنمک = NaCl'), [
    { left: 'آب', right: 'H2O' },
    { left: 'نمک', right: 'NaCl' }
  ]);
  // A stored question written before the marked separator existed — pairs
  // without '=' in their content — keeps round-tripping through the new
  // serializer without any change.
  const legacy = [
    { id: 'pair_a', left: 'آب', right: 'H2O' },
    { id: 'pair_b', left: 'نمک', right: 'NaCl' }
  ];
  assert.deepEqual(bank.parsePairsText(bank.pairsToText(legacy)), [
    { left: 'آب', right: 'H2O' },
    { left: 'نمک', right: 'NaCl' }
  ]);
});

test('an incomplete pair line is still dropped instead of stored half-empty', () => {
  assert.deepEqual(bank.parsePairsText('آب =\n= H2O\nنمک = NaCl'), [{ left: 'نمک', right: 'NaCl' }]);
});