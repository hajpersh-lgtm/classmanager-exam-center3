'use strict';
/*
 * The offline exam report for a grouped true/false question.
 *
 * A single accuracy number for a question made of several statements tells the
 * teacher nothing about which statement cost the marks. The report therefore
 * carries one row per statement — its text, its mark, how many students
 * answered it and how many got it right — and the question's own total stays
 * readable from those parts. The report is teacher-facing, but the student's
 * answer key is not part of what it needs, so it is not carried there either.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, now } = require('./support/harness');

const S = CM.schema;

const STATEMENTS = [
  { text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
  { text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.5 },
  { text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
];

/** A published grouped exam answered once: one statement right, one wrong, one skipped. */
function gradedGroupedExam() {
  setup();
  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });
  const question = CM.Service.saveQuestion({
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    type: 'tf',
    subject: 'علوم',
    grade: 'هشتم',
    points: 1.5,
    statements: STATEMENTS
  });
  const exam = CM.Service.saveExam({
    title: 'آزمون گزارش چندعبارتی',
    subject: 'علوم',
    grade: 'هشتم',
    type: 'graded',
    duration: 30,
    status: 'draft',
    questions: [S.snapshotFromBankQuestion(question, question.points)]
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const assignment = CM.Service.createAssignment({
    examId: exam.id, classId: classroom.id, type: 'graded', startsAt: now(-60000), dueAt: null, active: true
  });
  const started = CM.Service.startAttempt(assignment.id, student.id, now());
  const asked = started.attempt.examSnapshot.questions[0];
  const map = {};
  map[asked.statements[0].id] = true;
  map[asked.statements[1].id] = true;
  CM.Service.saveAttemptAnswer(started.attempt.id, asked.id, { statements: map }, student.id, now());
  CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });
  return { exam: exam, asked: asked };
}

test('the exam report carries one row per statement with its own rate and mark', () => {
  const { exam } = gradedGroupedExam();
  const report = CM.Service.buildReport({ examId: exam.id });
  const row = report.questionStats[0];
  assert.equal(row.statements.length, 3, 'one row per statement');
  assert.deepEqual(
    row.statements.map((statement) => statement.text),
    STATEMENTS.map((statement) => statement.text),
    'each row names its own statement'
  );
  assert.equal(
    row.statements.reduce((sum, statement) => sum + statement.points, 0),
    row.points,
    'the statement marks add up to the question mark'
  );
  assert.equal(row.statements[0].correctRate, 100, 'the statement the class got right reads 100%');
  assert.equal(row.statements[1].correctRate, 0, 'the statement the class got wrong reads 0%');
  assert.equal(row.statements[2].answered, 0, 'a skipped statement was not answered');
  assert.equal(row.statements[2].correctRate, null, 'a statement nobody answered has no rate, not 0%');
  assert.equal(row.statements[0].averageEarned, 0.5);
  assert.equal(row.statements[1].averageEarned, 0);
  assert.equal(
    JSON.stringify(row.statements).includes('"correct"'),
    false,
    'the report carries the answer rate, never the answer key'
  );
});
