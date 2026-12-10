'use strict';
/*
 * Security and integrity hardening tests: student answer-key isolation, CSV
 * formula injection, concurrent tabs, participation calculations and question
 * version isolation.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario, now } = require('./support/harness');

function plain(value) {
  return JSON.stringify(value);
}

test('an in-progress attempt never exposes answer keys or explanations', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);

  const payload = plain(CM.Service.getAttempt(started.attempt.id, s.student.id));
  assert.equal(payload.includes('acceptedAnswers'), false);
  assert.equal(payload.includes('"correct"'), false);
  assert.equal(payload.includes('explanation'), false);
  assert.equal(payload.includes('isCorrect'), false);

  const attempt = CM.Service.getAttempt(started.attempt.id, s.student.id);
  assert.equal(attempt.attempt.examSnapshot.questions[0].correct, undefined);
  assert.equal(attempt.attempt.answers[s.mcqQuestionId], 1);
});

test('a graded submission response is a student-safe projection', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const payload = plain(submitted.submission);
  assert.equal(payload.includes('examSnapshot'), false);
  assert.equal(payload.includes('acceptedAnswers'), false);
  assert.equal(payload.includes('explanation'), false);
  assert.equal(submitted.submission.earned, null);
  assert.equal(submitted.submission.released, false);

  // The stored record keeps everything the teacher needs.
  const stored = CM.store.getState().submissions[0];
  assert.equal(stored.earned, 2);
  assert.ok(Array.isArray(stored.examSnapshot.questions));
});

test('practice submissions release their result immediately', () => {
  setup();
  const s = makeScenario({ examType: 'practice', assignmentType: 'practice' });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  assert.equal(submitted.submission.released, true);
  assert.equal(submitted.submission.earned, 2);
  assert.equal(submitted.submission.answers[0].isCorrect, true);
});

test('expired attempt auto-submission does not leak the answer key', () => {
  setup();
  const s = makeScenario({ duration: 1 });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const late = CM.Service.saveAttemptAnswer(
    started.attempt.id, s.mcqQuestionId, 1, s.student.id, now(5 * 60000)
  );
  assert.equal(late.expired, true);
  const payload = plain(late.submission);
  assert.equal(payload.includes('examSnapshot'), false);
  assert.equal(payload.includes('acceptedAnswers'), false);
});

test('CSV exports neutralise spreadsheet formulas', () => {
  const csv = CM.util.toCsv([
    ['=HYPERLINK("http://evil","click")', '+1+1', '-2+3', '@SUM(A1)', 'سالم', -5]
  ]);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"",""click"")"`));
  assert.ok(csv.includes(`"'+1+1"`));
  assert.ok(csv.includes(`"'-2+3"`));
  assert.ok(csv.includes(`"'@SUM(A1)"`));
  assert.ok(csv.includes('"سالم"'));
  assert.ok(csv.includes('"-5"'), 'numeric cells keep their numeric form');
});

test('student CSV export escapes formula prefixes from stored names', () => {
  setup();
  CM.Service.createClass({ name: 'ششم ب', grade: 'ششم' });
  const klass = CM.Service.listClasses()[0];
  CM.Service.createStudent({ firstName: '=cmd|calc', lastName: 'تست', classIds: [klass.id] });
  const csv = CM.Service.studentsCsv();
  assert.ok(csv.includes(`"'=cmd|calc تست"`));
  assert.equal(csv.includes('"=cmd|calc تست"'), false);
});

test('a second tab cannot overwrite changes written by the first tab', () => {
  const adapter = CM.storage.createMemoryAdapter();
  const storeA = CM.createStore(adapter);
  const storeB = CM.createStore(adapter);
  storeA.init();
  storeB.init();

  storeA.update((draft) => {
    draft.classes.push({
      id: 'class_tab_a', workspaceId: draft.activeWorkspaceId, name: 'کلاس الف', grade: 'ششم',
      classCode: '', subject: '', note: '', createdAt: now(), updatedAt: now()
    });
    return true;
  });

  assert.throws(
    () => storeB.update((draft) => {
      draft.classes = [];
      return true;
    }),
    (err) => err.code === 'CONFLICT'
  );

  // After adopting the other tab's document the same write succeeds.
  assert.equal(storeB.reload(), true);
  assert.equal(storeB.getState().classes.length, 1);
  storeB.update((draft) => {
    draft.classes.push({
      id: 'class_tab_b', workspaceId: draft.activeWorkspaceId, name: 'کلاس ب', grade: 'ششم',
      classCode: '', subject: '', note: '', createdAt: now(), updatedAt: now()
    });
    return true;
  });
  assert.equal(storeA.reload(), true);
  assert.equal(storeA.getState().classes.length, 2);
});

test('participation counts each active eligible student once', () => {
  setup();
  const s = makeScenario({ assignmentType: 'practice' });
  const secondClass = CM.Service.createClass({ name: 'ششم ج', grade: 'ششم' });
  const secondAssignment = CM.Service.createAssignment({
    examId: s.exam.id,
    classId: secondClass.id,
    type: 'practice',
    startsAt: now(-60000),
    active: true
  });
  // A student in both classes must not be counted twice.
  const dual = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [s.classroom.id, secondClass.id] });
  // An inactive student is not eligible.
  const inactive = CM.Service.createStudent({ firstName: 'نگار', lastName: 'سلیمی', classIds: [s.classroom.id] });
  CM.Service.updateStudent(inactive.id, { firstName: 'نگار', lastName: 'سلیمی', classIds: [s.classroom.id], status: 'inactive' });

  const first = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.submitAttempt(first.attempt.id, { studentId: s.student.id });
  const second = CM.Service.startAttempt(secondAssignment.id, dual.id);
  CM.Service.submitAttempt(second.attempt.id, { studentId: dual.id });

  const report = CM.Service.buildReport({ examId: s.exam.id });
  assert.equal(report.participation.eligible, 2);
  assert.equal(report.participation.submitted, 2);
  assert.equal(report.participation.percent, 100);

  // Report filters must not distort participation.
  const filtered = CM.Service.buildReport({ examId: s.exam.id, studentId: s.student.id });
  assert.equal(filtered.participation.eligible, 2);
  assert.equal(filtered.participation.submitted, 2);
});

test('assignment statistics count distinct participants', () => {
  setup();
  const s = makeScenario({ assignmentType: 'practice' });
  const first = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.submitAttempt(first.attempt.id, { studentId: s.student.id });
  const second = CM.Service.startAttempt(s.assignment.id, s.student.id);
  assert.equal(second.resumed, false);
  CM.Service.submitAttempt(second.attempt.id, { studentId: s.student.id });

  const stats = CM.Service.assignmentStats(s.assignment.id);
  assert.equal(stats.studentCount, 1);
  assert.equal(stats.started, 1);
  assert.equal(stats.submitted, 1);
  assert.equal(stats.completion, 100);
});

test('editing a bank question never changes a published exam', () => {
  setup();
  const s = makeScenario();
  const before = CM.Service.getExam(s.exam.id);
  CM.Service.saveQuestion({
    text: 'متن سؤال تغییر یافته',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۱', '۲', '۳', '۴'],
    correct: 0,
    difficulty: 'آسان'
  }, s.mcq.id);
  const after = CM.Service.getExam(s.exam.id);
  assert.equal(plain(after.questions), plain(before.questions));
  assert.equal(after.questions[0].text, before.questions[0].text);
  assert.equal(after.questions[0].correct, before.questions[0].correct);
});
