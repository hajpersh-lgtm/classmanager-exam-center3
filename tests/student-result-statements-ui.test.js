'use strict';
/*
 * The offline student result screen for a grouped true/false question.
 *
 * This is a UI test, not a service test: it grades a real grouped attempt and
 * then renders CM.views.student.openResultDetail — the modal a student opens
 * from their results list. A grouped question is marked statement by statement,
 * so the screen has to name each statement with the answer the student gave,
 * whether it was right and the mark it earned; the question's own total is then
 * readable from its parts instead of appearing as an unexplained number.
 *
 * What must not appear: the answer key as a field of the breakdown. The student
 * sees their own answer and a verdict, never a `correct` flag they could read
 * before answering.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The DOM shim first: it installs document/Node and loads util, jalali, schema
// and the DOM helpers. The harness then loads the rest of the core modules.
const shim = require('./support/content-admin-shim');
const { CM, setup, now } = require('./support/harness');
// `CM.views` is created by the shell the app boots with; the module registry is
// the only piece of it this screen needs.
CM.views = CM.views || {};
require(path.join(__dirname, '..', 'src', 'ui', 'student.js'));

const { findAll } = shim;
const S = CM.schema;

const STATEMENTS = [
  { text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
  { text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.5 },
  { text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
];

/** A published exam with one grouped question, answered once and submitted. */
function gradedAttempt() {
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
    title: 'آزمون درست و نادرست چندعبارتی',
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
  // The first statement right, the second wrong, the third left blank.
  const map = {};
  map[asked.statements[0].id] = true;
  map[asked.statements[1].id] = true;
  CM.Service.saveAttemptAnswer(started.attempt.id, asked.id, { statements: map }, student.id, now());
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });
  return { student, submitted };
}

function textOf(node) {
  return String((node && (node.textContent || node._text)) || '');
}

function renderDetail(student, submissionId) {
  document.body.children.length = 0;
  CM.views.student.openResultDetail(submissionId, student);
  const overlays = findAll(document.body, (node) => node.classList.contains('modal-overlay'));
  assert.equal(overlays.length, 1, 'the result modal opened');
  return overlays[0];
}

test('the result screen names every statement with its own answer, verdict and mark', () => {
  const { student, submitted } = gradedAttempt();
  const modal = renderDetail(student, submitted.submission.id);

  const rows = findAll(modal, (node) => node.classList.contains('result-statement'));
  assert.equal(rows.length, 3, 'one row per statement');
  const texts = rows.map(textOf);
  assert.match(texts[0], /آب در فشار معمولی/);
  assert.match(texts[1], /یخ سنگین‌تر از آب است/);
  assert.match(texts[2], /زمین به دور خورشید می‌گردد/);

  assert.match(texts[0], /پاسخ شما: درست/, 'the first statement was answered true');
  assert.match(texts[0], /وضعیت: درست/, 'and it was right');
  assert.match(texts[0], /نمره: ۰٫۵ از ۰٫۵/);

  assert.match(texts[1], /پاسخ شما: درست/, 'the second statement was answered true');
  assert.match(texts[1], /وضعیت: نادرست/, 'and it was wrong');
  assert.match(texts[1], /نمره: ۰ از ۰٫۵/);

  assert.match(texts[2], /پاسخ شما: بدون پاسخ/, 'the third statement was skipped');
  assert.match(texts[2], /نمره: ۰ از ۰٫۵/);
});

test('the result screen never renders the answer key as a field of the breakdown', () => {
  const { student, submitted } = gradedAttempt();
  const detail = CM.Service.getStudentSubmissionDetail(submitted.submission.id, student.id);
  detail.answers[0].statements.forEach((statement) => {
    assert.deepEqual(
      Object.keys(statement).sort(),
      ['answer', 'earned', 'id', 'isCorrect', 'points', 'text'],
      'a statement row carries no `correct` flag'
    );
  });
});

test('a plain true/false result renders no statement rows', () => {
  setup();
  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });
  const plain = CM.Service.saveQuestion({
    text: 'زمین مسطح است.', type: 'tf', subject: 'علوم', grade: 'هشتم', points: 1, correct: false
  });
  const exam = CM.Service.saveExam({
    title: 'آزمون ساده', subject: 'علوم', grade: 'هشتم', type: 'graded', duration: 20, status: 'draft',
    questions: [S.snapshotFromBankQuestion(plain, plain.points)]
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const assignment = CM.Service.createAssignment({
    examId: exam.id, classId: classroom.id, type: 'graded', startsAt: now(-60000), dueAt: null, active: true
  });
  const started = CM.Service.startAttempt(assignment.id, student.id, now());
  const asked = started.attempt.examSnapshot.questions[0];
  CM.Service.saveAttemptAnswer(started.attempt.id, asked.id, false, student.id, now());
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });

  const modal = renderDetail(student, submitted.submission.id);
  assert.equal(findAll(modal, (node) => node.classList.contains('result-statement')).length, 0);
});
