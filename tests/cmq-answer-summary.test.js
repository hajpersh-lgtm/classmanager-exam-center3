'use strict';
/*
 * The compact CMQ review card has to be reviewable without opening the editor,
 * so the correct answer is summarised per question type and stays visible while
 * the editor is collapsed. These tests pin that summary for every supported
 * type, the explicit "no answer" state, and the distinction between a key the
 * source backs and one the teacher typed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { FakeNode, byClass } = require('./support/content-admin-shim');
const { CM } = require('./support/harness');

const root = path.join(__dirname, '..');
require(path.join(root, 'src/core/math.js'));
require(path.join(root, 'src/ui/cmq-review-card.js'));

const C = CM.cmqReviewCard;

function draft(overrides) {
  return Object.assign(
    {
      cmqId: 'q-1',
      type: 'mcq',
      text: 'پایتخت ایران کدام شهر است؟',
      options: ['تهران', 'شیراز', 'تبریز'],
      correct: 0,
      points: 1,
      scoreState: 'pdf',
      status: 'high',
      provenance: 'explicit',
      content: { verdict: 'verified', reasons: [], evidence: { sourcePages: 1, text: null } },
      warnings: [],
      extractorWarnings: [],
      formulas: []
    },
    overrides || {}
  );
}

const textOf = (node) => node.textContent;

test('answer summary — a single-choice question shows the option letter and its full text', () => {
  const summary = C.answerSummary(draft());
  assert.equal(summary.state, 'ok');
  assert.equal(summary.label, 'پاسخ صحیح');
  assert.deepEqual(summary.lines, ['گزینهٔ «الف» — تهران']);
});

test('answer summary — every correct option of a multiple-choice question is listed', () => {
  const summary = C.answerSummary(draft({ type: 'multi', correct: null, correctIndexes: [0, 2] }));
  assert.equal(summary.state, 'ok');
  assert.equal(summary.label, 'پاسخ‌های صحیح');
  assert.deepEqual(summary.lines, ['گزینهٔ «الف» — تهران', 'گزینهٔ «ج» — تبریز']);
});

test('answer summary — true/false shows the value itself, not an index', () => {
  assert.deepEqual(C.answerSummary(draft({ type: 'tf', correct: true, options: [] })).lines, ['درست']);
  assert.deepEqual(C.answerSummary(draft({ type: 'tf', correct: false, options: [] })).lines, ['نادرست']);
});

test('answer summary — short answer and fill-in show the accepted alternatives', () => {
  const summary = C.answerSummary(draft({ type: 'short', acceptedAnswers: ['تهران', 'تهران پایتخت'] }));
  assert.equal(summary.label, 'پاسخ پذیرفته‌شده');
  assert.deepEqual(summary.lines, ['تهران یا تهران پایتخت']);
});

test('answer summary — a descriptive question shows its rubric and says it is only suggested', () => {
  const withRubric = C.answerSummary(draft({ type: 'essay', explanation: 'به پایتخت بودن تهران اشاره کند.' }));
  assert.equal(withRubric.label, 'معیار تصحیح (پیشنهادی)');
  assert.deepEqual(withRubric.lines, ['به پایتخت بودن تهران اشاره کند.']);
  assert.match(withRubric.note, /پیشنهادی/);

  const withoutRubric = C.answerSummary(draft({ type: 'essay', explanation: '' }));
  assert.equal(withoutRubric.state, 'manual');
  assert.deepEqual(withoutRubric.lines, []);
  assert.match(withoutRubric.note, /تصحیح دستی/);
});

test('answer summary — matching shows the correct pairs', () => {
  const summary = C.answerSummary(
    draft({ type: 'matching', pairs: [{ left: 'تهران', right: 'ایران' }, { left: 'پاریس', right: 'فرانسه' }] })
  );
  assert.equal(summary.label, 'جفت‌های درست');
  assert.deepEqual(summary.lines, ['تهران ← ایران', 'پاریس ← فرانسه']);
});

test('answer summary — a numeric answer shows the value and its tolerance', () => {
  const summary = C.answerSummary(draft({ type: 'numeric', numericAnswer: 3.14, tolerance: 0.01 }));
  assert.deepEqual(summary.lines, ['۳٫۱۴']);
  assert.match(summary.note, /۰٫۰۱/);
});

test('answer summary — a question with no answer says so instead of showing an empty area', () => {
  const cases = [
    draft({ type: 'mcq', correct: null }),
    draft({ type: 'mcq', correct: 7 }),
    draft({ type: 'multi', correctIndexes: [] }),
    draft({ type: 'tf', correct: null }),
    draft({ type: 'short', acceptedAnswers: [] }),
    draft({ type: 'matching', pairs: [] }),
    draft({ type: 'numeric', numericAnswer: null })
  ];
  cases.forEach((row) => {
    const summary = C.answerSummary(row);
    assert.equal(summary.state, 'missing', row.type + ' must report a missing answer');
    assert.deepEqual(summary.lines, []);
    assert.equal(summary.empty, 'پاسخ صحیح تعیین نشده است');
  });
});

test('answer summary — an unsupported type is named, never silently dropped', () => {
  const summary = C.answerSummary(draft({ type: 'unsupported', originalType: 'diagram' }));
  assert.equal(summary.state, 'unknown');
  assert.match(summary.note, /پشتیبانی نمی‌شود/);
});

test('answer summary — a teacher-typed key is marked as the teacher’s own', () => {
  assert.equal(C.answerSummary(draft({ provenance: 'explicit' })).edited, false);
  assert.equal(C.answerSummary(draft({ provenance: 'teacher_confirmed' })).edited, true);
});

test('compact card — the answer is visible while the editor stays collapsed', () => {
  const card = C.render({ draft: draft(), index: 0, total: 1 });
  assert.ok(card instanceof FakeNode);
  const answer = byClass(card, 'cmq-answer');
  assert.equal(answer.length, 1, 'one answer block is rendered on the card');
  assert.match(textOf(answer[0]), /گزینهٔ «الف» — تهران/);
  assert.equal(byClass(answer[0], 'cmq-answer-line').length, 1);
  const details = byClass(card, 'cmq-compact-details');
  assert.equal(details.length, 1);
  assert.equal(details[0].getAttribute('hidden'), '', 'the full editor starts collapsed');
});

test('compact card — a missing answer and a teacher edit are both stated on the card', () => {
  const missing = C.render({ draft: draft({ correct: null, status: 'review' }), index: 0, total: 1 });
  assert.match(textOf(byClass(missing, 'cmq-answer')[0]), /پاسخ صحیح تعیین نشده است/);

  const edited = C.render({ draft: draft({ provenance: 'teacher_confirmed' }), index: 0, total: 1 });
  assert.match(textOf(byClass(edited, 'cmq-answer')[0]), /ویرایش معلم/);
});
