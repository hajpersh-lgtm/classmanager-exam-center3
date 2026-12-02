'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario } = require('./support/harness');

test('display text strips control characters and caps length', () => {
  const cleaned = CM.util.safeText('a\u0000b\u0007c\u001fd', 100);
  assert.equal(cleaned, 'abcd');
  assert.equal(CM.util.safeText('x'.repeat(50), 10).length, 10);
  assert.equal(CM.util.safeText('<img src=x onerror=alert(1)>', 100), '<img src=x onerror=alert(1)>');
});

test('answer values are sanitized by type before storage', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const outOfRange = CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 99, s.student.id);
  assert.equal(outOfRange.value, '');
  const saved = CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  assert.equal(saved.value, 1);
  const essay = CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, '<script>alert(1)</script>', s.student.id);
  assert.equal(essay.value, '<script>alert(1)</script>');
  assert.equal(typeof essay.value, 'string');
});

test('student PINs are hashed with a salt and never stored in plain text', async () => {
  setup();
  const s = makeScenario();
  await CM.Service.applyStudentPin(s.student.id, '4321');
  const stored = CM.store.getState().students.find((x) => x.id === s.student.id);
  assert.ok(stored.pinHash);
  assert.ok(stored.pinSalt);
  assert.notEqual(stored.pinHash, '4321');
  assert.equal(stored.pin, undefined);
  assert.equal(stored.pendingPin, undefined);

  await assert.rejects(() => CM.Service.signInStudent(s.student.studentCode, '0000'), /درست نیست/);
  const signed = await CM.Service.signInStudent(s.student.studentCode, '4321');
  assert.equal(signed.id, s.student.id);
  assert.equal(CM.auth.getStudentId(), s.student.id);
  CM.auth.setStudent(null);
});

test('a signed-in student cannot read another student’s submission', () => {
  setup();
  const s = makeScenario({ assignmentType: 'practice', examType: 'practice' });
  const first = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(first.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.submitAttempt(first.attempt.id, { studentId: s.student.id });
  const submissionId = CM.store.getState().submissions[0].id;

  CM.auth.setStudent(s.outsider.id);
  assert.throws(() => CM.Service.getStudentSubmissionDetail(submissionId, s.student.id), /مجاز نیست/);
  assert.throws(() => CM.Service.studentAssignments(s.student.id), /مجاز نیست/);
  CM.auth.setStudent(null);
});

test('CSV student import handles headers, quotes and duplicates', () => {
  setup();
  const classroom = CM.Service.createClass({ name: 'ششم ب' });
  const csv = '\uFEFFکد دانش‌آموزی,نام,نام خانوادگی\nS-100,"زهرا","محمدی"\nS-101,رضا,کریمی\nS-101,تکراری,کریمی\n';
  const rows = CM.Service.parseStudentsCsv(csv);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].firstName, 'زهرا');
  assert.equal(rows[0].lastName, 'محمدی');
  assert.equal(rows[0].studentCode, 'S-100');

  const result = CM.Service.importStudents(rows, { classId: classroom.id });
  assert.equal(result.added, 2);
  assert.equal(result.skipped, 1);
  assert.equal(CM.Service.listStudents({ classId: classroom.id }).length, 2);
});

test('class and student deletion never destroys examination history', () => {
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  assert.throws(() => CM.Service.deleteStudent(s.student.id), /سابقه/);
  assert.throws(() => CM.Service.deleteClass(s.classroom.id), /دانش‌آموز|تخصیص/);
  assert.equal(CM.Service.buildReport({}).rows.length, 1);
});

test('deleting a bank question does not change existing exams', () => {
  setup();
  const s = makeScenario();
  CM.Service.deleteQuestion(s.mcq.id);
  const exam = CM.Service.getExam(s.exam.id);
  assert.equal(exam.questions[0].text, 'حاصل ۲+۲ چند است؟');
  assert.equal(CM.Service.listQuestions({}).length, 1);
});

test('exams with assignments cannot be deleted, and exams with submissions archive instead', () => {
  setup();
  const s = makeScenario();
  assert.throws(() => CM.Service.deleteExam(s.exam.id), /تخصیص/);
  CM.Service.deleteAssignment(s.assignment.id);
  assert.throws(() => CM.Service.startAttempt(s.assignment.id, s.student.id), /در دسترس/);

  const startedFresh = (() => {
    const assignment = CM.Service.createAssignment({
      examId: s.exam.id,
      classId: s.classroom.id,
      type: 'practice',
      startsAt: new Date().toISOString()
    });
    return CM.Service.startAttempt(assignment.id, s.student.id);
  })();
  CM.Service.saveAttemptAnswer(startedFresh.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.submitAttempt(startedFresh.attempt.id, { studentId: s.student.id });
  CM.Service.deleteAssignment(CM.Service.listAssignments({})[0].id);
  const result = CM.Service.deleteExam(s.exam.id);
  assert.equal(result.archived, true);
  assert.equal(CM.Service.buildReport({}).rows.length, 1);
});

test('oversized or malformed imported text is bounded', () => {
  setup();
  const classroom = CM.Service.createClass({ name: 'کلاس' });
  const longName = 'ن'.repeat(500);
  const student = CM.Service.createStudent({ firstName: longName, classIds: [classroom.id] });
  assert.ok(student.firstName.length <= CM.schema.LIMITS.maxName);
  const exam = CM.Service.saveExam({
    title: 'ت'.repeat(500),
    subject: 'ریاضی',
    grade: 'ششم',
    status: 'draft',
    questions: [CM.schema.snapshotFromBankQuestion(CM.Service.saveQuestion({
      text: 'س'.repeat(9000),
      type: 'essay',
      subject: 'ریاضی'
    }), 1)]
  });
  assert.ok(exam.title.length <= CM.schema.LIMITS.maxTitle);
  assert.ok(exam.questions[0].text.length <= CM.schema.LIMITS.maxQuestionText);
});

test('grading settings affect matching only where explicitly configured', () => {
  setup();
  const q = { type: 'short', points: 1, acceptedAnswers: ['كتاب'] };
  assert.equal(CM.grading.gradeAnswer(q, 'کتاب', {}).earned, 1);
  CM.Service.saveGradingSettings({ persian: false });
  assert.equal(CM.grading.gradeAnswer(q, 'کتاب', CM.Service.getWorkspace().settings.grading).earned, 0);
});
