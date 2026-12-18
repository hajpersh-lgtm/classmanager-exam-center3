'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario, now } = require('./support/harness');

test('students only see active assignments of their own class', () => {
  setup();
  const s = makeScenario();
  const mine = CM.Service.studentAssignments(s.student.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].assignment.id, s.assignment.id);
  assert.equal(mine[0].availability, 'available');
  assert.equal(CM.Service.studentAssignments(s.outsider.id).length, 0);
});

test('unpublished or unassigned examinations are not reachable', () => {
  setup();
  const s = makeScenario();
  CM.Service.setExamStatus(s.exam.id, 'draft');
  assert.equal(CM.Service.studentAssignments(s.student.id).length, 0);
  assert.throws(() => CM.Service.startAttempt(s.assignment.id, s.student.id), /در دسترس/);
  CM.Service.setExamStatus(s.exam.id, 'published');
  assert.equal(CM.Service.studentAssignments(s.student.id).length, 1);
});

test('an attempt persists answers, resumes after reload and submits exactly once', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  assert.ok(started.attempt.id);
  assert.equal(started.resumed, false);

  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'توضیح کامل', s.student.id);

  const resumed = CM.Service.startAttempt(s.assignment.id, s.student.id);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.attempt.id, started.attempt.id);
  assert.equal(resumed.attempt.answers[s.mcqQuestionId], 1);
  assert.equal(resumed.attempt.answers[s.essayQuestionId], 'توضیح کامل');

  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  // A graded exam's mark is not released with the submission response; the
  // stored record still carries the auto-graded score for the teacher.
  assert.equal(submitted.submission.earned, null);
  assert.equal(submitted.submission.released, false);
  assert.equal(CM.store.getState().submissions[0].earned, 2);
  assert.equal(submitted.submission.manualPending, true);
  assert.equal(submitted.submission.status, 'pending_manual');

  const duplicate = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.submission.id, submitted.submission.id);

  const state = CM.store.getState();
  assert.equal(state.submissions.length, 1);
  assert.equal(state.attempts[0].status, 'submitted');
  assert.equal(state.attempts[0].submissionId, submitted.submission.id);

  assert.throws(() => CM.Service.startAttempt(s.assignment.id, s.student.id), /قبلاً/);
  assert.equal(CM.store.getState().attempts.length, 1);
});

test('graded results stay hidden until the teacher finishes grading', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  let results = CM.Service.getStudentResults(s.student.id);
  assert.equal(results.length, 1);
  assert.equal(results[0].released, false);
  assert.equal(results[0].earned, null);
  assert.equal(CM.Service.getStudentSubmissionDetail(submitted.submission.id, s.student.id).locked, true);

  CM.Service.gradeSubmission(submitted.submission.id, { scores: { 1: 2.5 }, feedback: 'خوب بود', finalize: true });
  results = CM.Service.getStudentResults(s.student.id);
  assert.equal(results[0].released, true);
  assert.equal(results[0].earned, 4.5);
  assert.equal(results[0].percentage, 90);
  const detail = CM.Service.getStudentSubmissionDetail(submitted.submission.id, s.student.id);
  assert.equal(detail.locked, false);
  assert.equal(detail.feedback, 'خوب بود');
  assert.ok(detail.answers[0].correctAnswer);
});

test('practice assignments allow a new attempt after submission', () => {
  setup();
  const s = makeScenario({ assignmentType: 'practice', examType: 'practice' });
  const first = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(first.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.submitAttempt(first.attempt.id, { studentId: s.student.id });

  const second = CM.Service.startAttempt(s.assignment.id, s.student.id);
  assert.equal(second.resumed, false);
  assert.notEqual(second.attempt.id, first.attempt.id);
  assert.equal(CM.Service.studentAssignments(s.student.id)[0].attemptCount, 1);
});

test('timeout auto-submits an active attempt and records it as automatic', () => {
  setup();
  const s = makeScenario({ duration: 1 });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id, now(0));
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);

  const sync = CM.Service.syncExpiredAttempts(s.student.id, now(120000));
  assert.equal(sync.closed, 1);
  const state = CM.store.getState();
  assert.equal(state.attempts[0].status, 'submitted');
  assert.equal(state.attempts[0].autoSubmitted, true);
  assert.equal(state.submissions.length, 1);
  assert.equal(state.submissions[0].autoSubmitted, true);
  assert.equal(state.submissions[0].earned, 2);
});

test('deadline policy "block" closes the attempt without a submission', () => {
  setup();
  const s = makeScenario({ duration: 1, deadlinePolicy: 'block' });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id, now(0));
  const sync = CM.Service.syncExpiredAttempts(s.student.id, now(120000));
  assert.equal(sync.closed, 1);
  const state = CM.store.getState();
  assert.equal(state.attempts[0].status, 'expired');
  assert.equal(state.submissions.length, 0);
  assert.throws(() => CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id }), /بسته/);
});

test('expired assignments cannot be started and late answers are rejected', () => {
  setup();
  const s = makeScenario({ duration: 1 });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id, now(0));
  const result = CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id, now(120000));
  assert.equal(result.expired, true);
  assert.equal(CM.store.getState().submissions.length, 1);
  assert.throws(
    () => CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id),
    /ارسال شده/
  );
});

test('assignments cannot be created for drafts or with an invalid window', () => {
  setup();
  const s = makeScenario();
  const draft = CM.Service.saveExam({
    title: 'پیش‌نویس',
    subject: 'ریاضی',
    grade: 'ششم',
    status: 'draft',
    questions: [CM.schema.snapshotFromBankQuestion(s.mcq, 1)]
  });
  assert.throws(
    () => CM.Service.createAssignment({ examId: draft.id, classId: s.classroom.id, type: 'graded', startsAt: now(0) }),
    /منتشرشده/
  );
  assert.throws(
    () => CM.Service.createAssignment({
      examId: s.exam.id,
      classId: s.classroom.id,
      type: 'graded',
      startsAt: now(0),
      dueAt: now(-3600000)
    }),
    /بعد از زمان شروع/
  );
  const past = CM.Service.createAssignment({
    examId: s.exam.id,
    classId: s.classroom.id,
    type: 'graded',
    startsAt: now(-7200000),
    dueAt: now(-3600000)
  });
  assert.throws(() => CM.Service.startAttempt(past.id, s.student.id), /مهلت/);
});

test('an assignment with attempts cannot be moved to another exam or class', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  assert.ok(started.attempt);
  const otherExam = CM.Service.saveExam({
    title: 'آزمون دیگر',
    subject: 'ریاضی',
    grade: 'ششم',
    status: 'published',
    questions: [CM.schema.snapshotFromBankQuestion(s.mcq, 1)]
  });
  assert.throws(
    () => CM.Service.updateAssignment(s.assignment.id, { examId: otherExam.id }),
    /قابل تغییر نیست/
  );
  const updated = CM.Service.updateAssignment(s.assignment.id, { instructions: 'راهنمای تازه' });
  assert.equal(updated.instructions, 'راهنمای تازه');
});

test('soft-deleting an assignment hides it but keeps submissions', () => {
  setup();
  const s = makeScenario({ assignmentType: 'practice', examType: 'practice' });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  CM.Service.deleteAssignment(s.assignment.id);
  assert.equal(CM.Service.studentAssignments(s.student.id).length, 0);
  assert.equal(CM.Service.listAssignments({}).length, 0);
  assert.equal(CM.Service.buildReport({}).rows.length, 1);
});

test('a student session cannot act on another student’s attempt', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.auth.setStudent(s.outsider.id);
  assert.throws(
    () => CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id),
    /مجاز نیست/
  );
  assert.throws(() => CM.Service.getAttempt(started.attempt.id, s.student.id), /مجاز نیست/);
  CM.auth.setStudent(null);
});

test('assignment statistics count participation and pending grading', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ', s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  const stats = CM.Service.assignmentStats(s.assignment.id);
  assert.equal(stats.studentCount, 1);
  assert.equal(stats.submitted, 1);
  assert.equal(stats.pending, 1);
  assert.equal(stats.completion, 100);
});

test('an admitted attempt keeps its full duration after the admission deadline', () => {
  setup();
  const s = makeScenario({ duration: 30, dueAt: now(5 * 60000) });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id, now(0));
  const attempt = CM.store.getState().attempts[0];
  assert.equal(new Date(attempt.expiresAt).getTime() - new Date(attempt.startedAt).getTime(), 30 * 60000);
  assert.ok(new Date(attempt.expiresAt).getTime() > new Date(s.assignment.dueAt).getTime());

  // The deadline still blocks new admissions.
  const late = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [s.classroom.id] });
  CM.auth.setStudent(late.id);
  assert.throws(() => CM.Service.startAttempt(s.assignment.id, late.id, now(6 * 60000)), /مهلت/);

  // The admitted student keeps working past the deadline, with the attempt visible.
  CM.auth.setStudent(s.student.id);
  const items = CM.Service.studentAssignments(s.student.id, now(6 * 60000));
  assert.equal(items[0].availability, 'expired');
  assert.ok(items[0].attempt);
  const saved = CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id, now(6 * 60000));
  assert.ok(saved.savedAt);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  assert.equal(submitted.duplicate, false);
  assert.equal(CM.store.getState().submissions.length, 1);
});

test('moving the device clock backwards does not extend an active attempt', () => {
  setup();
  const s = makeScenario({ duration: 1 });
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id, now(0));
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id, now(0));

  const rewound = CM.Service.getAttempt(started.attempt.id, s.student.id, now(-5 * 60000));
  assert.ok(rewound.remainingSeconds <= 60);

  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 2, s.student.id, now(-5 * 60000));
  const attempt = CM.store.getState().attempts[0];
  assert.ok(new Date(attempt.lastSeenAt).getTime() >= new Date(attempt.startedAt).getTime());

  // The real deadline still closes the attempt.
  const sync = CM.Service.syncExpiredAttempts(s.student.id, now(61000));
  assert.equal(sync.closed, 1);
  assert.equal(CM.store.getState().submissions.length, 1);
});

test('the assignment edit form shows the stored deadline in local time, not UTC', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'server-teacher.js'), 'utf8');
  const editLine = source.split('\n').find((line) => line.includes('CM.datepicker.create') && line.includes('row.dueAt'));
  assert.ok(editLine, 'the edit modal builds a Jalali picker from row.dueAt');
  assert.match(editLine, /withTime: true/, 'the deadline keeps its hour and minute');
  assert.match(editLine, /value: row\.dueAt \|\| null/, 'the stored instant is handed over unformatted');
  // Formatting the stored instant through toISOString would show UTC (3:30
  // behind Iran) and shift the deadline on save; the picker reads it in the
  // device's local clock instead.
  assert.equal(/toISOString\(\)\.slice\(0, ?16\)/.test(editLine), false);
  assert.equal(/datetime-local/.test(editLine), false);

  // The picker's own round trip: what it renders for an instant, read back,
  // is the same instant — so saving an untouched deadline changes nothing.
  const instant = '2026-03-21T14:30:00.000Z';
  const d = new Date(instant);
  const parts = CM.jalali.partsOf(d);
  const typed = CM.jalali.formatInput(parts, true, d.getHours(), d.getMinutes());
  const parsed = CM.jalali.parseInput(typed);
  assert.deepEqual(parsed, { jy: parts.jy, jm: parts.jm, jd: parts.jd, hour: d.getHours(), minute: d.getMinutes() });
  const back = CM.jalali.toDate(parsed.jy, parsed.jm, parsed.jd, parsed.hour, parsed.minute);
  assert.equal(back.getTime(), d.getTime());
  assert.equal(CM.util.toLocalInputValue(instant), d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + 'T' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'));
});
