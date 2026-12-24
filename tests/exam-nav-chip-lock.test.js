'use strict';
/*
 * The question chips of a «no going back» exam.
 *
 * `saveAnswer` in backend/src/modules/attempts/attempts.service.ts refuses a
 * write to a question behind the furthest one the attempt reached — but only
 * when that question already carries a saved answer. A question the student
 * left blank stays writable, so opening the next one can never lock it for
 * good (the F1 defect). The student sheet must offer exactly that window,
 * otherwise a chip either sends a request the server answers with 409 or hides
 * a question the student can still answer.
 *
 * The rule lives in two pure helpers (`CM.server.questionIsOpen` and
 * `CM.server.initialQuestionIndex`) so these tests pin the decision itself
 * instead of reading the source. The rendered chips are exercised against the
 * running app by the browser check; here the contract is the subject.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'ui', 'server.js'));

const nav = shim.CM.server;
const open = nav.questionIsOpen;
const startAt = nav.initialQuestionIndex;

test('a new locked attempt opens the first question and the one after it', () => {
  // furthestIndex 0 is what the server reports before anything was answered.
  assert.equal(open(false, 0, false, 0), true, 'the current question is open');
  assert.equal(open(false, 0, false, 1), true, 'the next question is open');
  assert.equal(open(false, 0, false, 2), false, 'a question beyond the next one is locked');
  assert.equal(open(false, 0, false, 5), false, 'and stays locked however far it is');
});

test('an answered question the student has left behind is locked', () => {
  // furthestIndex 2: the student reached question 3, so 1 and 2 are behind it.
  assert.equal(open(false, 2, true, 0), false, 'an answered first question is locked');
  assert.equal(open(false, 2, true, 1), false, 'an answered second question is locked');
  assert.equal(open(false, 2, true, 2), true, 'the furthest question stays open');
  assert.equal(open(false, 2, true, 3), true, 'only the one right after it unlocks');
  assert.equal(open(false, 2, true, 4), false, 'nothing further unlocks early');
});

test('a question left blank behind the furthest one stays open', () => {
  // F1: the student opened question 2 and answered it, so question 1 is behind
  // the furthest question — but it was never answered, and the server still
  // accepts a write to it. The sheet must keep offering it.
  assert.equal(open(false, 1, false, 0), true, 'the skipped question can still be answered');
  assert.equal(open(false, 2, false, 0), true, 'however far ahead the student moved');
  assert.equal(open(false, 2, false, 1), true, 'every blank question behind stays open');
  assert.equal(open(false, 2, true, 1), false, 'while the answered one right beside it is locked');
});

test('the lock never hides a blank question, at any depth', () => {
  for (let furthest = 0; furthest < 6; furthest += 1) {
    for (let index = 0; index < furthest; index += 1) {
      assert.equal(open(false, furthest, false, index), true, `blank question ${index + 1} behind furthest ${furthest + 1}`);
      assert.equal(open(false, furthest, true, index), false, `answered question ${index + 1} behind furthest ${furthest + 1}`);
    }
    assert.equal(open(false, furthest, true, furthest), true, `furthest ${furthest + 1} itself`);
    assert.equal(open(false, furthest, true, furthest + 1), true, `the question after furthest ${furthest + 1}`);
    assert.equal(open(false, furthest, true, furthest + 2), false, `two past furthest ${furthest + 1}`);
  }
});

test('an exam that allows going back keeps every chip open', () => {
  for (let index = 0; index < 6; index += 1) {
    assert.equal(open(true, 3, true, index), true, `question ${index + 1} stays reachable`);
  }
  assert.equal(open(true, 0, false, 9), true, 'the permissive rule ignores progress entirely');
});

test('an attempt started without the control keeps the old navigation', () => {
  // A snapshot saved before the control existed has no key, and the API reports
  // the permissive default — the sheet must not lock anything for it.
  const legacyControls = { proctoring: false };
  assert.equal(open(legacyControls.allowPreviousQuestion, 2, true, 0), true);
  assert.equal(open(legacyControls.allowPreviousQuestion, 2, false, 1), true);
});

test('a reload or a second visit reopens the furthest question reached', () => {
  assert.equal(startAt(false, 0, 3), 0, 'a fresh attempt opens question 1');
  assert.equal(startAt(false, 1, 3), 1, 'after question 2 the sheet reopens on question 2');
  assert.equal(startAt(false, 2, 3), 2, 'the last question is reopened, not the first');
  assert.equal(startAt(false, 9, 3), 2, 'progress past the end still clamps to the last question');
  assert.equal(startAt(false, 0, 0), 0, 'an empty exam does not produce a negative index');
});

test('an exam that allows going back still opens on the first question', () => {
  assert.equal(startAt(true, 0, 3), 0);
  assert.equal(startAt(true, 2, 3), 0, 'free navigation keeps its old entry point');
});
