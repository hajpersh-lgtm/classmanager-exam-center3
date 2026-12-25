'use strict';
/*
 * Near-answer review fields on a short/fill answer.
 *
 * The automatic grader stays all-or-nothing: an answer that is not an accepted
 * one earns zero and is marked wrong, exactly as before. What is new is a
 * measurable second opinion for the teacher: when the student's answer covers
 * enough of the accepted answer to be worth a look, the result carries
 * `needsReview`, a partial `suggestedScore` in whole quarters strictly inside
 * the question's mark, and a short Persian `reviewReason`. The automatic mark,
 * `isCorrect` and `requiresManual` are untouched, so totals do not move.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

const G = CM.grading;
const NEAR = 'مکان‌های دینی و آثار تاریخی';

test('an exact accepted answer is unchanged: no review flag, full mark', () => {
  const question = { type: 'short', points: 1, acceptedAnswers: [NEAR] };
  const result = G.gradeAnswer(question, 'مکان‌های دینی و آثار تاریخی', {});
  assert.equal(result.earned, 1);
  assert.equal(result.isCorrect, true);
  assert.equal(result.requiresManual, false);
  assert.ok(!result.needsReview, 'a correct answer is never flagged for review');
  assert.equal(result.suggestedScore ?? null, null);
});

test('a near answer is flagged with a partial mark of half the question', () => {
  const question = { type: 'short', points: 1, acceptedAnswers: [NEAR] };
  const result = G.gradeAnswer(question, 'مکانه‌های دیدنی', {});
  // The machine's verdict is unchanged: still wrong, still zero.
  assert.equal(result.earned, 0);
  assert.equal(result.isCorrect, false);
  assert.equal(result.requiresManual, false);
  // …but the teacher is told to look, and offered half of the mark.
  assert.equal(result.needsReview, true);
  assert.equal(result.suggestedScore, 0.5);
  assert.match(result.reviewReason, /پاسخ نزدیک به پاسخ صحیح/);
  assert.match(result.reviewReason, /۵۰٪/);
});

test('an unrelated wrong answer stays a plain wrong answer', () => {
  const question = { type: 'fill', points: 2, acceptedAnswers: [NEAR] };
  const result = G.gradeAnswer(question, 'گلابی', {});
  assert.equal(result.earned, 0);
  assert.equal(result.isCorrect, false);
  assert.equal(result.needsReview, false);
  assert.equal(result.suggestedScore, null);
});

test('an essay is still manual and carries no suggested score', () => {
  const result = G.gradeAnswer({ type: 'essay', points: 2 }, 'هر چه می‌خواهد', {});
  assert.equal(result.requiresManual, true);
  assert.equal(result.isCorrect, null);
  assert.equal(result.earned, 0);
  assert.equal(result.suggestedScore ?? null, null);
  assert.ok(!result.needsReview, 'an essay is never flagged as a near answer');
});

test('the suggested score is always a quarter strictly inside the question mark', () => {
  const answers = ['مکانه‌های دیدنی', 'مکان‌های دینی', 'آثار تاریخی', 'مکان های دینی و آثار'];
  const marks = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4.25];
  marks.forEach((points) => {
    answers.forEach((answer) => {
      const result = G.gradeAnswer({ type: 'short', points: points, acceptedAnswers: [NEAR] }, answer, {});
      if (result.suggestedScore == null) return;
      assert.equal(CM.scoring.isQuarter(result.suggestedScore), true, 'quarter value for ' + points);
      assert.ok(result.suggestedScore > 0, 'a suggestion is worth something');
      assert.ok(result.suggestedScore < points, 'a suggestion never takes the whole mark');
      assert.ok(result.suggestedScore <= points - 0.25 + 1e-9, 'a suggestion leaves a quarter unearned');
      assert.equal(result.needsReview, true);
      assert.equal(result.earned, 0, 'the automatic mark is never changed by the suggestion');
    });
  });
});

test('the automatic totals do not move and the grading row carries the review fields', () => {
  const questions = [
    { id: 'q1', text: 'اماکن', type: 'short', points: 1, acceptedAnswers: [NEAR] },
    { id: 'q2', text: 'میوه', type: 'short', points: 1, acceptedAnswers: ['میوه'] }
  ];
  const rows = G.gradeAttemptQuestions(questions, { q1: 'مکانه‌های دیدنی', q2: 'میوه' }, {});
  assert.equal(rows[0].earned, 0);
  assert.equal(rows[0].autoEarned, 0);
  assert.equal(rows[0].isCorrect, false);
  assert.equal(rows[0].needsReview, true);
  assert.equal(rows[0].suggestedScore, 0.5);
  assert.match(rows[0].reviewReason, /پاسخ نزدیک/);
  assert.equal(rows[1].needsReview, false);
  assert.equal(rows[1].suggestedScore, null);
  const summary = G.summarizeAnswers(rows);
  assert.equal(summary.earned, 1, 'only the exact answer earns its mark');
  assert.equal(summary.total, 2);
});
