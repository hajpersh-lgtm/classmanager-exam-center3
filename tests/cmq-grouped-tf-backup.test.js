'use strict';
/*
 * Grouped true/false through backup and restore.
 *
 * A grouped question is not only its prompt: its statements, their answers and
 * their marks are the question. A backup therefore has to carry them — the bank
 * question, the exam snapshot, the student's answer and the per-statement marks
 * a released result and the teacher's adjustment are read from. These tests
 * pin that a restore changes none of it, and that an unfinished CMQ review keeps
 * its grouped drafts too.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, now } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const S = CM.schema;

const STATEMENTS = [
  { text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
  { text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.5 },
  { text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
];

function groupedQuestion() {
  return {
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    type: 'tf',
    subject: 'علوم',
    grade: 'هشتم',
    points: 1.5,
    statements: STATEMENTS
  };
}

/** A published exam with one grouped question, one student and a graded sheet. */
function gradedScenario() {
  setup();
  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });
  const question = CM.Service.saveQuestion(groupedQuestion());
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
  const map = {};
  map[asked.statements[0].id] = true;
  map[asked.statements[1].id] = true;
  CM.Service.saveAttemptAnswer(started.attempt.id, asked.id, { statements: map }, student.id, now());
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });
  // The teacher gives the wrong statement half its mark: a grouped question is
  // adjusted statement by statement, so this adjustment must survive a restore.
  const scores = {};
  scores[0] = { statements: {} };
  scores[0].statements[asked.statements[1].id] = 0.5;
  CM.Service.gradeSubmission(submitted.submission.id, { scores: scores });
  return { classroom, student, question, exam, submitted };
}

function backupJson() {
  return JSON.parse(JSON.stringify(CM.Service.exportBackup()));
}

function rows(statements) {
  return (statements || []).map((statement) => ({
    id: statement.id,
    text: statement.text,
    correct: statement.correct,
    points: statement.points
  }));
}

// -------------------------------------------------------- bank + grading data
test('a backup restores a grouped question, its statements and a graded breakdown', () => {
  const { student, question, submitted } = gradedScenario();
  const beforeSubmission = CM.Service.getSubmission(submitted.submission.id);
  const beforeDetail = CM.Service.getStudentSubmissionDetail(submitted.submission.id, student.id);
  assert.equal(beforeDetail.earned, 1, 'the adjusted statement earns its half mark');

  const file = backupJson();
  setup();
  CM.Service.importBackup(file);

  const restored = CM.Service.listQuestions().find((row) => row.id === question.id);
  assert.ok(restored, 'the grouped question came back');
  assert.equal(restored.type, 'tf');
  assert.equal(restored.correct, null, 'a grouped question is never one boolean claim');
  assert.deepEqual(rows(restored.statements), rows(question.statements), 'statements, answers and marks are unchanged');
  assert.equal(restored.statements.reduce((sum, statement) => sum + statement.points, 0), restored.points);

  const afterSubmission = CM.Service.getSubmission(submitted.submission.id);
  assert.deepEqual(
    afterSubmission.answers[0].statements,
    beforeSubmission.answers[0].statements,
    'the per-statement grading rows survive the restore'
  );
  assert.equal(afterSubmission.earned, beforeSubmission.earned);

  const afterDetail = CM.Service.getStudentSubmissionDetail(submitted.submission.id, student.id);
  assert.equal(afterDetail.earned, 1);
  assert.deepEqual(afterDetail.answers[0].statements, beforeDetail.answers[0].statements, 'the released breakdown is identical');
  afterDetail.answers[0].statements.forEach((statement) => {
    assert.equal('correct' in statement, false, 'a restored breakdown still carries no answer key');
  });
});

test('a grouped question can still be adjusted statement by statement after a restore', () => {
  const { submitted } = gradedScenario();
  const before = CM.Service.getSubmission(submitted.submission.id).answers[0].statements[1].id;
  const file = backupJson();
  setup();
  CM.Service.importBackup(file);

  const scores = {};
  scores[0] = { statements: {} };
  scores[0].statements[before] = 0.25;
  const adjusted = CM.Service.gradeSubmission(submitted.submission.id, { scores: scores });
  assert.equal(adjusted.answers[0].statements[1].teacherScore, 0.25, 'the statement id still names the same statement');
  assert.equal(adjusted.answers[0].statements[1].earned, 0.25);
  assert.equal(adjusted.answers[0].earned, 0.75, 'the question is the sum of its statements');

  assert.throws(
    () => CM.Service.gradeSubmission(submitted.submission.id, { scores: { 0: 1 } }),
    /گزاره‌به‌گزاره/,
    'one number for the whole question is still refused after a restore'
  );
});

test('a legacy single-claim true/false question restores with its boolean key', () => {
  setup();
  const plain = CM.Service.saveQuestion({
    text: 'زمین مسطح است.', type: 'tf', subject: 'علوم', grade: 'هشتم', points: 1, correct: false
  });
  const file = backupJson();
  setup();
  CM.Service.importBackup(file);

  const restored = CM.Service.listQuestions().find((row) => row.id === plain.id);
  assert.equal(restored.correct, false);
  assert.deepEqual(restored.statements, [], 'a single-claim question gains no statements');
});

// ------------------------------------------------------- unfinished CMQ review
test('a restored CMQ review keeps the statements of a grouped draft', async () => {
  setup();
  const questions = [{
    id: 'q-1',
    number: '1',
    type: 'true_false',
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    options: [],
    answer: { value: null, provenance: 'explicit' },
    score: 20,
    statements: [
      { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', answer: true, score: 5 },
      { id: 's-2', text: 'یخ سنگین‌تر از آب است.', answer: false, score: 10 },
      { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', answer: true, score: 5 }
    ],
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.95 },
    warnings: []
  }];
  const manifest = {
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'olum.pdf', pageCount: 2, subject: 'علوم', grade: 'هشتم', language: 'fa' },
    totalScore: 20,
    questionCount: 1,
    assetCount: 0
  };
  const zip = buildZip([
    entry('manifest.json', JSON.stringify(manifest)),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: questions }))
  ]);
  const result = await CM.CMQ.validatePackage(zip);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const batch = CM.ImportService.createBatch(result, { fileName: 'grouped.cmq.zip', size: 2048 });
  assert.equal(batch.questions[0].statements.length, 3);
  const file = backupJson();

  setup();
  CM.Service.importBackup(file);
  const restored = CM.store.getState().imports.find((row) => row.id === batch.id);
  assert.ok(restored, 'the review batch came back');
  const draft = restored.questions[0];
  assert.equal(draft.type, 'tf');
  assert.equal(draft.correct, null, 'a restored grouped draft is not read as one boolean claim');
  assert.deepEqual(rows(draft.statements), [
    { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
    { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 10 },
    { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
  ]);
});

test('a restore keeps an unfinished grouped answer statement by statement', () => {
  setup();
  const classroom = CM.Service.createClass({ name: 'هشتم ب', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'سارا', lastName: 'احمدی', classIds: [classroom.id] });
  const question = CM.Service.saveQuestion(groupedQuestion());
  const exam = CM.Service.saveExam({
    title: 'آزمون نیمه‌کاره',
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
  map[asked.statements[1].id] = false;
  CM.Service.saveAttemptAnswer(started.attempt.id, asked.id, { statements: map }, student.id, now());

  const file = backupJson();
  setup();
  CM.Service.importBackup(file);

  const attempt = CM.store.getState().attempts.find((row) => row.id === started.attempt.id);
  assert.ok(attempt, 'the unfinished attempt came back');
  // A boolean is an answer, not a pair id: reading it as an id would restore
  // every statement as «no answer» and the resumed sheet would look empty.
  assert.deepEqual(attempt.answers[asked.id], map, 'each statement answer comes back as the boolean it was');
  assert.equal(attempt.answers[asked.id][asked.statements[1].id], false, 'the «نادرست» answer stays a false, not the string');
});
