'use strict';
/*
 * Regression tests for the 1.1.0 integrity audit: legacy release, PIN
 * fail-open, historical grading, deep backup validation, CSV imports, save
 * progress, CSV injection, PIN exposure, merge rollback and storage events.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM, setup, makeScenario, now } = require('./support/harness');

// The UI guard is exercised without a DOM; dom.js/shell.js only touch the
// document inside their render functions.
require(path.join(__dirname, '..', 'src', 'ui', 'dom.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'shell.js'));

function submittedScenario() {
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ تشریحی', s.student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  return { scenario: s, submission: submitted.submission };
}

test('a submission without an assignment is never released as practice', () => {
  setup();
  const { scenario, submission } = submittedScenario();
  // Simulate a migrated 0.7.0 record: no assignment to inherit a type from.
  CM.store.update((draft) => {
    const stored = draft.submissions.find((x) => x.id === submission.id);
    stored.assignmentId = null;
    stored.status = 'pending_manual';
    stored.manualPending = true;
  });

  const results = CM.Service.getStudentResults(scenario.student.id);
  assert.equal(results.length, 1);
  assert.equal(results[0].released, false);
  assert.equal(results[0].earned, null);
  assert.equal(results[0].total, null);
  assert.equal(CM.Service.getStudentSubmissionDetail(submission.id, scenario.student.id).locked, true);

  // An explicit grading pass still releases the unassigned record.
  CM.Service.gradeSubmission(submission.id, { scores: { 1: 3 }, finalize: true });
  const after = CM.Service.getStudentResults(scenario.student.id);
  assert.equal(after[0].released, true);
  assert.equal(after[0].earned, 5);
  assert.equal(CM.Service.getStudentSubmissionDetail(submission.id, scenario.student.id).locked, false);
});

test('the assignment list hides marks until the result is released', () => {
  setup();
  const pending = submittedScenario();
  const pendingList = CM.Service.studentAssignments(pending.scenario.student.id);
  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0].submission.released, false);
  assert.equal(pendingList[0].submission.earned, null);
  assert.equal(pendingList[0].submission.total, null);

  setup();
  const released = submittedScenario();
  CM.Service.gradeSubmission(released.submission.id, { scores: { 1: 3 }, finalize: true });
  const releasedList = CM.Service.studentAssignments(released.scenario.student.id);
  assert.equal(releasedList[0].submission.released, true);
  assert.equal(releasedList[0].submission.earned, 5);
});

test('PIN verification fails closed when hash or salt is missing', async () => {
  assert.equal(await CM.auth.verifyPin('1234', null, null), false);
  assert.equal(await CM.auth.verifyPin('1234', '', ''), false);
  assert.equal(await CM.auth.verifyPin('1234', 'somehash', null), false);
  assert.equal(await CM.auth.verifyPin('1234', null, 'somesalt'), false);
  assert.equal(await CM.auth.verifyPin('', 'somehash', 'somesalt'), false);

  setup();
  const s = makeScenario();
  await CM.Service.applyStudentPin(s.student.id, '4321');
  // A corrupted record (hash kept, salt lost) must reject every PIN.
  CM.store.update((draft) => {
    const student = draft.students.find((x) => x.id === s.student.id);
    student.pinSalt = null;
  });
  await assert.rejects(() => CM.Service.signInStudent(s.student.studentCode, '4321'), /درست نیست/);
  assert.equal(CM.auth.getStudentId(), null);
});

test('saving grading progress never finalizes or releases the result', () => {
  setup();
  const { scenario, submission } = submittedScenario();

  const saved = CM.Service.gradeSubmission(submission.id, { scores: { 1: 3 }, feedback: 'در حال بررسی' });
  assert.equal(saved.status, 'pending_manual');
  assert.equal(saved.manualPending, true);
  assert.equal(saved.gradedAt, null);
  assert.equal(CM.Service.getStudentResults(scenario.student.id)[0].released, false);

  const final = CM.Service.gradeSubmission(submission.id, { scores: { 1: 3 }, finalize: true });
  assert.equal(final.status, 'graded');
  assert.equal(final.manualPending, false);
  assert.ok(final.gradedAt);
  assert.equal(CM.Service.getStudentResults(scenario.student.id)[0].released, true);
});

test('reports use the historical snapshot after the exam is edited', () => {
  setup();
  const { scenario, submission } = submittedScenario();
  CM.Service.gradeSubmission(submission.id, { scores: { 1: 3 }, finalize: true });

  const before = CM.Service.buildReport({ examId: scenario.exam.id });
  assert.equal(before.questionStats[0].text, 'حاصل ۲+۲ چند است؟');
  assert.equal(before.questionStats[0].points, 2);
  assert.equal(before.rows[0].subject, 'ریاضی');

  const exam = CM.Service.getExam(scenario.exam.id);
  exam.subject = 'علوم';
  exam.questions[0].text = 'متن کاملاً تغییر یافته';
  exam.questions[0].points = 10;
  CM.Service.saveExam(exam, exam.id);

  const after = CM.Service.buildReport({ examId: scenario.exam.id });
  assert.equal(after.questionStats.length, 2);
  assert.equal(after.questionStats[0].text, 'حاصل ۲+۲ چند است؟');
  assert.equal(after.questionStats[0].points, 2);
  assert.equal(after.questionStats[0].correctRate, 100);
  assert.equal(after.rows[0].subject, 'ریاضی');
  assert.equal(after.summary.average, 100);
});

test('nested exam snapshots and attempt data are validated before restore', () => {
  setup();
  submittedScenario();
  const payload = CM.Service.exportBackup();
  assert.equal(CM.Service.validateBackupPayload(payload).ok, true);

  const badSnapshot = CM.util.deepClone(payload);
  badSnapshot.data.submissions[0].examSnapshot = 'not-an-object';
  const rejectedSnapshot = CM.Service.validateBackupPayload(badSnapshot);
  assert.equal(rejectedSnapshot.ok, false);
  assert.ok(rejectedSnapshot.errors.some((e) => e.includes('examSnapshot')));

  const badQuestions = CM.util.deepClone(payload);
  badQuestions.data.submissions[0].examSnapshot.questions = 'not-an-array';
  assert.equal(CM.Service.validateBackupPayload(badQuestions).ok, false);

  const badAnswers = CM.util.deepClone(payload);
  badAnswers.data.attempts[0].answers = [];
  assert.equal(CM.Service.validateBackupPayload(badAnswers).ok, false);

  const badAttemptSnapshot = CM.util.deepClone(payload);
  badAttemptSnapshot.data.attempts[0].examSnapshot = 42;
  assert.equal(CM.Service.validateBackupPayload(badAttemptSnapshot).ok, false);

  // A rejected file changes nothing.
  const before = JSON.stringify(CM.store.getState());
  assert.throws(() => CM.Service.importBackup(badSnapshot, { mode: 'merge' }));
  assert.equal(JSON.stringify(CM.store.getState()), before);
});

test('identical student names are accepted in different classes only', () => {
  setup();
  const firstClass = CM.Service.createClass({ name: 'ششم ب' });
  const secondClass = CM.Service.createClass({ name: 'ششم ج' });
  const row = { firstName: 'زهرا', lastName: 'محمدی' };

  assert.equal(CM.Service.importStudents([row], { classId: firstClass.id }).added, 1);
  // Same name in another class is a different student, not a duplicate.
  assert.equal(CM.Service.importStudents([row], { classId: secondClass.id }).added, 1);
  // Same name in the same class is still rejected.
  assert.equal(CM.Service.importStudents([row], { classId: firstClass.id }).skipped, 1);
  // A duplicated student code is always rejected, even inside one batch.
  const duplicateCode = CM.Service.importStudents(
    [
      { firstName: 'رضا', lastName: 'کریمی', studentCode: 'S-9001' },
      { firstName: 'مریم', lastName: 'کریمی', studentCode: 'S-9001' }
    ],
    { classId: firstClass.id }
  );
  assert.equal(duplicateCode.added, 1);
  assert.equal(duplicateCode.skipped, 1);
});

test('CSV cells with leading spaces, tabs or control characters cannot inject formulas', () => {
  const dangerous = ['=1+1', '  =1+1', '\t=1+1', '\n=1+1', '\u0000@SUM(A1)', '\r-2+3', '   +1+1'];
  dangerous.forEach((value) => {
    const cell = CM.util.csvCell(value);
    assert.equal(cell.charAt(1), "'", 'expected an apostrophe guard for ' + JSON.stringify(value));
  });
  assert.equal(CM.util.csvCell('سالم'), '"سالم"');
  assert.equal(CM.util.csvCell(-5), '"-5"');
  assert.equal(CM.util.csvCell('  پاسخ عادی'), '"  پاسخ عادی"');
});

test('exported backups never contain PIN hashes or salts, and restores keep PINs working', async () => {
  setup();
  const s = makeScenario();
  await CM.Service.applyStudentPin(s.student.id, '4321');
  const storedBefore = CM.store.getState().students.find((x) => x.id === s.student.id);
  const payload = CM.Service.exportBackup();
  assert.equal(JSON.stringify(payload).includes('pinHash'), false);
  assert.equal(JSON.stringify(payload).includes('pinSalt'), false);

  // Replace restore on the same workspace re-links the PIN by student id.
  const replaced = CM.Service.importBackup(payload, { mode: 'replace', confirmReplace: true });
  assert.equal(replaced.relinkedPins, 1);
  const restored = CM.store.getState().students.find((x) => x.id === s.student.id);
  assert.ok(restored.pinHash);
  assert.equal(restored.pinSalt, storedBefore.pinSalt);
  const signed = await CM.Service.signInStudent(restored.studentCode, '4321');
  assert.equal(signed.id, s.student.id);
  CM.auth.setStudent(null);

  // Merge restore keeps the existing (still protected) student untouched.
  CM.Service.importBackup(payload, { mode: 'merge' });
  const merged = CM.store.getState().students.find((x) => x.id === s.student.id);
  assert.ok(merged.pinHash);
  const afterMerge = await CM.Service.signInStudent(merged.studentCode, '4321');
  assert.equal(afterMerge.id, s.student.id);
  CM.auth.setStudent(null);

  // Backward compatibility: an older file that still carries the hash imports
  // and keeps authenticating exactly as before.
  const legacyFile = CM.util.deepClone(payload);
  const legacyEntry = legacyFile.data.students.find((x) => x.id === s.student.id);
  legacyEntry.pinHash = storedBefore.pinHash;
  legacyEntry.pinSalt = storedBefore.pinSalt;
  CM.store = CM.createStore(CM.storage.createMemoryAdapter());
  CM.store.init();
  CM.Service.importBackup(legacyFile, { mode: 'replace', confirmReplace: true });
  const legacyStudent = CM.store.getState().students.find((x) => x.id === s.student.id);
  assert.ok(legacyStudent.pinHash);
  const legacySignIn = await CM.Service.signInStudent(legacyStudent.studentCode, '4321');
  assert.equal(legacySignIn.id, s.student.id);
  CM.auth.setStudent(null);
});

test('a merge restore writes a safety snapshot and can be rolled back', () => {
  setup();
  makeScenario();
  const payload = CM.Service.exportBackup();

  setup();
  const local = CM.Service.createClass({ name: 'کلاس محلی' });
  const imported = CM.Service.importBackup(payload, { mode: 'merge' });
  assert.equal(imported.added.classes, 2);
  assert.equal(CM.Service.listClasses().length, 3);

  const pre = CM.Service.getPreRestoreInfo();
  assert.ok(pre);
  assert.equal(pre.mode, 'merge');
  assert.equal(pre.counts.classes, 1);

  CM.Service.undoLastRestore();
  const restored = CM.Service.listClasses();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, local.id);
  assert.equal(CM.Service.getPreRestoreInfo(), null);
});

test('a failed merge restore leaves the current data untouched', () => {
  const base = CM.storage.createMemoryAdapter();
  CM.store = CM.createStore(base);
  CM.store.init();
  CM.Service.createClass({ name: 'کلاس فعلی' });
  const payload = CM.Service.exportBackup();

  let fail = false;
  const flaky = {
    kind: 'flaky',
    available: true,
    read: (k) => base.read(k),
    remove: (k) => base.remove(k),
    keys: () => base.keys(),
    write: (k, v) => {
      if (fail && k === 'cmec_state_v1') {
        const err = new Error('quota');
        err.name = 'QuotaExceededError';
        throw err;
      }
      base.write(k, v);
    }
  };
  CM.store = CM.createStore(flaky);
  CM.store.init();
  fail = true;
  assert.throws(
    () => CM.Service.importBackup(payload, { mode: 'merge' }),
    (err) => err.code === 'STORAGE_QUOTA'
  );
  fail = false;
  assert.equal(CM.Service.listClasses().length, 1);
  assert.equal(CM.Service.listStudents().length, 0);
});

test('an external storage change waits while a draft is being edited', () => {
  const adapter = CM.storage.createMemoryAdapter();
  CM.store = CM.createStore(adapter);
  CM.store.init();
  CM.Service.createClass({ name: 'کلاس یک' });

  const external = JSON.parse(adapter.read('cmec_state_v1'));
  external.classes.push({
    id: 'class_external',
    workspaceId: external.activeWorkspaceId,
    name: 'کلاس بیرونی',
    grade: 'ششم',
    classCode: '',
    subject: '',
    note: '',
    createdAt: now(),
    updatedAt: now()
  });
  external.revision = Number(external.revision) + 1;
  adapter.write('cmec_state_v1', JSON.stringify(external));

  CM.shell.clearUnsavedDraft();
  CM.shell.markUnsavedDraft();
  assert.equal(CM.shell.handleExternalChange(), 'deferred');
  assert.equal(CM.store.getState().classes.length, 1, 'the draft is not discarded');
  assert.equal(CM.shell.flushExternalChange(), 'waiting');

  CM.shell.clearUnsavedDraft();
  assert.equal(CM.shell.flushExternalChange(), 'reloaded');
  assert.equal(CM.store.getState().classes.length, 2);
  assert.equal(CM.shell.handleExternalChange(), 'reloaded');
});

test('open dialogs also defer an external storage change', () => {
  CM.shell.clearUnsavedDraft();
  const original = CM.dom.hasOpenModal;
  CM.dom.hasOpenModal = () => true;
  try {
    assert.equal(CM.shell.hasUnsavedDraft(), true);
  } finally {
    CM.dom.hasOpenModal = original;
  }
  assert.equal(CM.shell.hasUnsavedDraft(), false);
});

test('mobile styles give primary controls a 44px touch target', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles', 'app.css'), 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 767px)'), css.indexOf('@media (max-width: 480px)'));
  assert.ok(phone.includes('.btn, .btn-sm { min-height: 44px; }'));
  assert.ok(phone.includes('.icon-btn, .topbar .icon-btn { width: 44px; height: 44px; }'));
  assert.ok(phone.includes('.tabs button { min-height: 44px;'));
});
