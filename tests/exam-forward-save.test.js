'use strict';
/*
 * One click on «بعدی» for a typed answer.
 *
 * A fill-in-the-blank (or essay/numeric) answer saves on `change`, and a click
 * on «بعدی» blurs the field first — so the click itself starts the save. The
 * sheet used to decide the question was blank before that save came back, showed
 * the «پاسخ ثبت نشده» notice, and needed a second click to advance. The decision
 * is now one pure rule: an unanswered question with a save in flight is waited
 * for, one with no save asks first, and an answered one simply moves. A save the
 * server refused leaves the student on the question with the typed answer.
 *
 * The rule lives in `CM.server.forwardMoveDecision` so these tests pin the
 * decision itself; the rendered sheet is exercised against the running app.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'ui', 'server.js'));

const decide = shim.CM.server.forwardMoveDecision;

test('a typed answer whose save is still in flight advances after that save', () => {
  // The click blurred the field, the save is in flight: wait for it, do not ask.
  assert.equal(decide(true, true), 'wait');
});

test('a genuinely blank question still asks before it is left', () => {
  assert.equal(decide(true, false), 'confirm');
});

test('an answered question advances immediately', () => {
  assert.equal(decide(false, false), 'advance');
  assert.equal(decide(false, true), 'advance');
});

test('the decision only ever waits for a save that is actually pending', () => {
  // No combination may skip the confirmation for a question the server holds no
  // answer for: without a save in flight the student is always asked first.
  for (const pending of [false, true]) {
    assert.notEqual(decide(true, pending), 'advance', 'an unanswered question never moves silently');
  }
  assert.equal(decide(true, false), 'confirm');
});
