'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario } = require('./support/harness');

test('auto-grading normalizes Persian/Arabic characters, digits and spacing', () => {
  const G = CM.grading;
  const q = { type: 'short', points: 2, acceptedAnswers: ['میوه', 'سیب'] };
  assert.equal(G.gradeAnswer(q, 'مِيوه', {}).earned, 2);
  assert.equal(G.gradeAnswer(q, 'ميوه', {}).earned, 2);
  assert.equal(G.gradeAnswer(q, '  میوه  ', {}).earned, 2);
  assert.equal(G.gradeAnswer(q, 'سیب.', {}).earned, 2);
  assert.equal(G.gradeAnswer(q, 'گلابی', {}).earned, 0);

  const digits = { type: 'fill', points: 1, acceptedAnswers: ['12'] };
  assert.equal(G.gradeAnswer(digits, '۱۲', {}).earned, 1);
  assert.equal(G.gradeAnswer(digits, '١٢', {}).earned, 1);

  const latin = { type: 'short', points: 1, acceptedAnswers: ['DNA'] };
  assert.equal(G.gradeAnswer(latin, 'dna', {}).earned, 1);

  const math = { type: 'short', points: 1, acceptedAnswers: ['3/4'] };
  assert.equal(G.gradeAnswer(math, '3/4', {}).earned, 1);
  assert.equal(G.gradeAnswer(math, '34', {}).earned, 0);
});

test('questions without an explicit accepted answer are never auto-awarded', () => {
  const result = CM.grading.gradeAnswer({ type: 'short', points: 2, acceptedAnswers: [] }, 'هر چیزی', {});
  assert.equal(result.requiresManual, true);
  assert.equal(result.earned, 0);
  assert.equal(result.isCorrect, null);
});

test('mcq, true/false, unanswered and essay answers grade correctly', () => {
  const G = CM.grading;
  assert.equal(G.gradeAnswer({ type: 'mcq', points: 2, correct: 1, options: ['a', 'b'] }, 1, {}).earned, 2);
  assert.equal(G.gradeAnswer({ type: 'mcq', points: 2, correct: 1, options: ['a', 'b'] }, 0, {}).earned, 0);
  assert.equal(G.gradeAnswer({ type: 'mcq', points: 2, correct: 1, options: ['a', 'b'] }, '', {}).isCorrect, false);
  assert.equal(G.gradeAnswer({ type: 'tf', points: 1, correct: true }, true, {}).earned, 1);
  assert.equal(G.gradeAnswer({ type: 'tf', points: 1, correct: true }, 'false', {}).earned, 0);
  const essay = G.gradeAnswer({ type: 'essay', points: 5 }, 'متن', {});
  assert.equal(essay.requiresManual, true);
  assert.equal(essay.earned, 0);
});

test('result summary reports pending manual grading instead of a final score', () => {
  const summary = CM.grading.summarizeAnswers([
    { type: 'mcq', points: 2, earned: 2, isCorrect: true, answer: 1, requiresManual: false },
    { type: 'essay', points: 3, earned: 0, isCorrect: null, answer: 'متن', requiresManual: true, teacherScore: null }
  ]);
  assert.equal(summary.earned, 2);
  assert.equal(summary.total, 5);
  assert.equal(summary.pendingManual, 1);
  assert.equal(summary.manualPending, true);
  assert.equal(summary.status, 'pending_manual');
  assert.equal(summary.percentage, 40);
});

test('manual scores outside 0..max are rejected atomically', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const before = JSON.stringify(CM.store.getState().submissions);
  assert.throws(
    () => CM.Service.gradeSubmission(submitted.submission.id, { scores: { 1: 99 } }),
    /بین صفر/
  );
  assert.equal(JSON.stringify(CM.store.getState().submissions), before);
});

test('a submission cannot be finalized while manual grading is pending', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  assert.throws(
    () => CM.Service.gradeSubmission(submitted.submission.id, { scores: {}, finalize: true }),
    /نهایی نمی‌شود/
  );
  assert.equal(CM.Service.getSubmission(submitted.submission.id).status, 'pending_manual');
});

test('partial grading is saved without pretending the submission is final', () => {
  setup();
  const s = makeScenario();
  const extraEssay = CM.Service.saveQuestion({
    text: 'سؤال تشریحی دوم',
    type: 'essay',
    subject: 'ریاضی',
    grade: 'ششم'
  });
  const exam = CM.Service.getExam(s.exam.id);
  CM.Service.saveExam(
    Object.assign({}, exam, { questions: exam.questions.concat([CM.schema.snapshotFromBankQuestion(extraEssay, 1)]) }),
    exam.id
  );
  const updated = CM.Service.getExam(s.exam.id);
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, updated.questions[2].id, 'پاسخ دوم', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const partial = CM.Service.gradeSubmission(submitted.submission.id, { scores: { 1: 1.5 }, feedback: 'در حال بررسی' });
  assert.equal(partial.status, 'pending_manual');
  assert.equal(partial.manualPending, true);
  assert.equal(partial.earned, 3.5);
  assert.equal(partial.gradedAt, null);

  const final = CM.Service.gradeSubmission(submitted.submission.id, { scores: { 1: 2.5, 2: 1 }, feedback: 'پایان', finalize: true });
  assert.equal(final.status, 'graded');
  assert.equal(final.manualPending, false);
  assert.equal(final.earned, 5.5);
  assert.ok(final.gradedAt);
  assert.equal(CM.Service.getStudentResults(s.student.id)[0].released, true);
});

test('reopening a graded submission returns it to pending state', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  CM.Service.gradeSubmission(submitted.submission.id, { scores: { 1: 3 } });

  const reopened = CM.Service.reopenSubmission(submitted.submission.id);
  assert.equal(reopened.status, 'pending_manual');
  assert.equal(reopened.manualPending, true);
  assert.ok(reopened.reopenedAt);
});

test('reports avoid misleading averages when nothing is graded', () => {
  setup();
  const s = makeScenario();
  const empty = CM.Service.buildReport({ examId: s.exam.id });
  assert.equal(empty.summary.submissions, 0);
  assert.equal(empty.summary.average, null);
  assert.equal(empty.summary.highest, null);
  assert.equal(empty.participation.eligible, 1);
  assert.equal(empty.participation.submitted, 0);

  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const pending = CM.Service.buildReport({ examId: s.exam.id });
  assert.equal(pending.summary.pending, 1);
  assert.equal(pending.summary.average, null);

  CM.Service.gradeSubmission(submitted.submission.id, { scores: { 1: 3 }, finalize: true });
  const final = CM.Service.buildReport({ examId: s.exam.id });
  assert.equal(final.summary.average, 100);
  assert.equal(final.summary.highest, 100);
  assert.equal(final.summary.lowest, 100);
  assert.equal(final.participation.submitted, 1);
  assert.equal(final.questionStats.length, 2);
  assert.equal(final.questionStats[0].correctRate, 100);
});

test('question-level statistics reflect answers and pending manual grading', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 0, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const report = CM.Service.buildReport({ examId: s.exam.id });
  assert.equal(report.questionStats[0].correctRate, 0);
  assert.equal(report.questionStats[0].answered, 1);
  assert.equal(report.questionStats[1].pendingManual, 1);
});

test('CSV export escapes quotes and includes a BOM', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  const csv = CM.Service.reportCsv({});
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"علی رضایی"'));
  assert.ok(csv.includes('"در انتظار تصحیح"'));
  const cell = CM.util.csvCell('a"b,c');
  assert.equal(cell, '"a""b,c"');
});

test('question bank snapshots stay independent from later bank edits', () => {
  setup();
  const s = makeScenario();
  CM.Service.saveQuestion({ text: 'نسخه دوم سؤال', type: 'mcq', subject: 'ریاضی', grade: 'ششم', options: ['۱', '۲'], correct: 0 }, s.mcq.id);
  const exam = CM.Service.getExam(s.exam.id);
  assert.equal(exam.questions[0].text, 'حاصل ۲+۲ چند است؟');
  assert.equal(exam.questions[0].sourceVersion, 1);
});

test('duplicate bank questions are detectable without blocking explicit confirmation', () => {
  setup();
  const s = makeScenario();
  const draft = CM.schema.normalizeQuestionDraft({
    text: '  حاصل ۲+۲ چند است؟ ',
    type: 'mcq',
    subject: 'ریاضی',
    options: ['۳', '۴'],
    correct: 1
  });
  assert.equal(CM.Service.findDuplicateQuestion(draft, s.mcq.id), undefined);
  assert.ok(CM.Service.findDuplicateQuestion(draft, null));
});
