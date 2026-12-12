'use strict';
/*
 * Student participation title — the badge beside the student's name and the
 * counter card.
 *
 * The module draws only what the server returned, so these tests pin the
 * wording and the numbers it renders (in Persian digits), the remaining-exam
 * distance, the top-of-ladder case, and that a missing answer draws nothing
 * instead of inventing a count.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'student-title.js'));

const T = shim.CM.studentTitle;

const payload = (deliveredExams, title, next) => ({ deliveredExams, title, next });

const EXPLORER = { key: 'explorer', label: 'کاشف', min: 20, max: 29 };
const ADVENTURER = { label: 'ماجراجو', at: 30, remaining: 7 };
const IMMORTAL = { key: 'immortal', label: 'جاودانه', min: 80, max: null };

test('the badge shows the server title beside the name', () => {
  const badge = T.badge(payload(23, EXPLORER, ADVENTURER));
  assert.ok(badge, 'a title from the server is rendered');
  assert.equal(badge.getAttribute('data-testid'), 'student-title-badge');
  assert.equal(badge.textContent, 'کاشف');
  // The tooltip states the server's own count, in Persian digits.
  assert.match(badge.getAttribute('title'), /۲۳/);
});

test('the card states the delivered count and the distance to the next title', () => {
  const card = T.card(payload(23, EXPLORER, ADVENTURER));
  assert.equal(card.getAttribute('data-testid'), 'student-title-card');
  const text = card.textContent;
  assert.match(text, /لقب شما/);
  assert.match(text, /کاشف/);
  assert.match(text, /۲۳/);
  assert.match(text, /آزمون تحویل‌شده/);
  assert.match(text, /۷ آزمون تا لقب «ماجراجو»/);
  const track = shim.findAll(card, (node) => node.classList.contains('student-title-track'))[0];
  assert.equal(track.getAttribute('role'), 'progressbar');
  assert.equal(track.getAttribute('aria-valuenow'), '30', 'three exams into a ten-exam title');
});

test('the card shows a full bar and no next title at the top of the ladder', () => {
  const card = T.card(payload(84, IMMORTAL, null));
  const text = card.textContent;
  assert.match(text, /جاودانه/);
  assert.match(text, /۸۴/);
  assert.match(text, /بالاترین لقب/);
  assert.doesNotMatch(text, /تا لقب/);
  const track = shim.findAll(card, (node) => node.classList.contains('student-title-track'))[0];
  assert.equal(track.getAttribute('aria-valuenow'), '100');
});

test('without server data nothing is drawn, so no count is ever invented', () => {
  assert.equal(T.badge(null), null);
  assert.equal(T.card(null), null);
  assert.equal(T.badge({}), null);
  assert.equal(T.card({}), null);
  assert.equal(T.badge({ deliveredExams: 12 }), null);
});
