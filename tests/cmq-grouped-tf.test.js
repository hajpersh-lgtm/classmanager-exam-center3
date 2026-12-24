'use strict';
/*
 * Grouped true/false (CMQ 3.0): one question, several statements, each with its
 * own answer and mark.
 *
 * These tests pin the paths rebuilt from PR #134: the offline engine projects,
 * stores and grades the statement map, the type reads with its own label, the
 * statement marks must add up to the question's mark, reordering statements
 * never moves an answer, and the two meta options can never make a key
 * ambiguous. They also pin what must NOT happen: the student projection never
 * carries a statement's answer, and a statement the student skipped is simply
 * absent instead of being guessed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, now } = require('./support/harness');

const S = CM.schema;
const Q = CM.CMQ;

function groupedInput(overrides) {
  return Object.assign({
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    type: 'tf',
    subject: 'علوم',
    grade: 'هشتم',
    points: 1.5,
    statements: [
      { text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
      { text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.5 },
      { text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
    ]
  }, overrides || {});
}

function scenario(overrides) {
  setup();
  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });
  const question = CM.Service.saveQuestion(groupedInput(overrides));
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
    examId: exam.id,
    classId: classroom.id,
    type: 'graded',
    startsAt: now(-60000),
    dueAt: null,
    active: true
  });
  return { classroom, student, question, exam: CM.Service.getExam(exam.id), assignment };
}

/** The answer map a student would submit: one boolean per statement id. */
function answerMap(question, values) {
  const map = {};
  question.statements.forEach((statement, index) => {
    if (values[index] === undefined) return;
    map[statement.id] = values[index];
  });
  return { statements: map };
}

// ------------------------------------------------------------------- storage
test('a grouped question keeps its statements, gives each one a stable id and has no single answer', () => {
  setup();
  const saved = CM.Service.saveQuestion(groupedInput());

  assert.equal(saved.type, 'tf');
  assert.equal(saved.statements.length, 3);
  assert.equal(saved.correct, null, 'a grouped question is never one boolean claim');
  const ids = saved.statements.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, 'every statement id is unique');
  ids.forEach((id) => assert.ok(id, 'every statement has an id'));
  assert.deepEqual(saved.statements.map((row) => row.correct), [true, false, true]);
  assert.deepEqual(saved.statements.map((row) => row.points), [0.5, 0.5, 0.5]);
  assert.equal(saved.points, 1.5);
});

test('statement ids survive a reload of the stored question', () => {
  setup();
  const saved = CM.Service.saveQuestion(groupedInput());
  const again = CM.Service.listQuestions({}).find((row) => row.id === saved.id);
  assert.deepEqual(again.statements.map((row) => row.id), saved.statements.map((row) => row.id));
});

test('a grouped question whose statement marks do not add up to its own mark is refused', () => {
  setup();
  assert.throws(
    () => CM.Service.saveQuestion(groupedInput({ points: 2 })),
    /مجموع بارم گزاره/
  );
});

test('a statement without an answer or with a duplicate text is refused', () => {
  setup();
  assert.throws(() => CM.Service.saveQuestion(groupedInput({
    statements: [
      { text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
      { text: 'یخ سنگین‌تر از آب است.', points: 0.5 },
      { text: 'زمین گرد است.', correct: true, points: 0.5 }
    ],
    points: 1.5
  })), /پاسخ گزاره/);

  assert.throws(() => CM.Service.saveQuestion(groupedInput({
    statements: [
      { text: 'یخ سنگین‌تر از آب است.', correct: true, points: 0.5 },
      { text: 'یخ  سنگین‌تر از آب است. ', correct: false, points: 0.5 },
      { text: 'زمین گرد است.', correct: true, points: 0.5 }
    ],
    points: 1.5
  })), /تکراری/);
});

// ---------------------------------------------------------------- projection
test('the student projection carries the statements and never their answers', () => {
  const { exam } = scenario();
  const studentExam = CM.Service.toStudentExam(exam);
  const question = studentExam.questions[0];

  assert.equal(question.type, 'tf');
  assert.deepEqual(question.options, [], 'a grouped question has no true/false pair of its own');
  assert.equal(question.statements.length, 3);
  question.statements.forEach((row, index) => {
    assert.ok(row.id, 'the statement id travels so the answer can name it');
    assert.equal(row.order, index, 'the display order travels');
    assert.ok(row.text);
    assert.equal(row.points, 0.5);
    assert.equal('correct' in row, false, 'a statement answer is never delivered');
  });
  assert.equal('correct' in question, false);
});

test('a plain true/false question keeps its two options and no statements', () => {
  setup();
  const plain = CM.Service.saveQuestion({
    text: 'آب در دمای ۱۰۰ درجه می‌جوشد.',
    type: 'tf',
    subject: 'علوم',
    grade: 'هشتم',
    correct: true
  });
  const exam = CM.Service.saveExam({
    title: 'آزمون ساده',
    subject: 'علوم',
    grade: 'هشتم',
    type: 'graded',
    duration: 30,
    status: 'draft',
    questions: [S.snapshotFromBankQuestion(plain, 1)]
  });
  const question = CM.Service.toStudentExam(CM.Service.getExam(exam.id)).questions[0];
  assert.deepEqual(question.options, ['درست', 'نادرست']);
  assert.equal('statements' in question, false);
});

// -------------------------------------------------------------- answer + mark
test('an answer is bound to the statement id, so reordering statements keeps it', () => {
  const { question } = scenario();
  const answer = answerMap(question, [true, false, true]);
  const before = CM.grading.gradeAnswer(question, answer, {});
  assert.equal(before.earned, 1.5);
  assert.equal(before.isCorrect, true);

  // The teacher reorders the statements: the answer map still names the same
  // statements, so the mark can not move to another statement.
  const reordered = Object.assign({}, question, { statements: question.statements.slice().reverse() });
  const after = CM.grading.gradeAnswer(reordered, answer, {});
  assert.equal(after.earned, before.earned);
  assert.equal(after.isCorrect, true);
});

test('a partially answered grouped question earns only the statements it got right', () => {
  const { question } = scenario();
  const partial = CM.grading.gradeAnswer(question, answerMap(question, [true, true]), {});
  assert.equal(partial.earned, 0.5, 'one of three statements is right');
  assert.equal(partial.isCorrect, false);
  assert.deepEqual(partial.statements.map((row) => row.isCorrect), [true, false, false]);

  const skipped = CM.grading.gradeAnswer(question, answerMap(question, []), {});
  assert.equal(skipped.earned, 0);
  assert.equal(skipped.isCorrect, false);

  const allWrong = CM.grading.gradeAnswer(question, answerMap(question, [false, true, false]), {});
  assert.equal(allWrong.earned, 0);
});

test('the stored answer keeps only known statement ids and never a skipped statement', () => {
  const { student, assignment, question } = scenario();
  const started = CM.Service.startAttempt(assignment.id, student.id, now());
  const attempt = started.attempt;
  // The attempt carries the student's own projection of the question, which is
  // what the runner answers; its id is the one the server accepts.
  const asked = attempt.examSnapshot.questions[0];
  assert.equal(asked.statements.length, question.statements.length);
  const submitted = answerMap(asked, [true, false]);
  submitted.statements.unknown_statement = true;
  submitted.statements[asked.statements[2].id] = 'بله';

  CM.Service.saveAttemptAnswer(attempt.id, asked.id, submitted, student.id, now());
  const saved = CM.Service.getAttempt(attempt.id, student.id, now());
  const stored = saved.attempt.answers[asked.id];
  const map = stored && stored.statements ? stored.statements : stored;

  assert.deepEqual(Object.keys(map).sort(), [asked.statements[0].id, asked.statements[1].id].sort());
  assert.equal(map[asked.statements[0].id], true);
  assert.equal(map[asked.statements[1].id], false);
  assert.equal(map.unknown_statement, undefined, 'an id outside the question is dropped');
});

// --------------------------------------------------------------------- label
test('a grouped question is labelled «درست و نادرست (چندعبارتی)»', () => {
  const { question } = scenario();
  assert.equal(S.typeLabel(question), 'درست و نادرست (چندعبارتی)');
  assert.equal(S.typeLabel({ type: 'tf', statements: [] }), 'درست و نادرست');
  assert.equal(S.typeLabel({ type: 'tf' }), 'درست و نادرست');
  assert.equal(S.typeLabel({ type: 'tf', correct: true }), 'درست و نادرست');
  assert.equal(S.typeLabel({ type: 'mcq' }), 'چهارگزینه‌ای (تک‌پاسخ)');
  assert.equal(S.typeLabel({ type: 'unknown' }), '');
});

// ---------------------------------------------------------------- meta options
test('«همه موارد» and «هیچ‌کدام» can be used but never both in one question', () => {
  const base = { type: 'mcq', points: 1, correct: 0, text: 'کدام موارد درست است؟' };
  const both = Q.structureIssues(Object.assign({}, base, {
    options: ['الف', 'همه موارد', 'هیچ‌کدام', 'ب']
  }), { strict: true });
  assert.ok(both.some((row) => row.code === 'OPTION_META_CONFLICT'), 'both meta options in one question are refused');

  const one = Q.structureIssues(Object.assign({}, base, {
    options: ['الف', 'ب', 'ج', 'همه موارد']
  }), { strict: true });
  assert.equal(one.some((row) => row.code === 'OPTION_META_CONFLICT'), false);
  assert.equal(one.some((row) => row.code === 'MULTI_META_ANSWER'), false);
});

test('a meta option is never a correct answer of a multiple-answer question', () => {
  const issues = Q.structureIssues({
    type: 'multi',
    points: 1,
    text: 'کدام موارد درست است؟',
    options: ['الف', 'ب', 'ج', 'همه موارد'],
    correctIndexes: [0, 3]
  }, { strict: true });
  assert.ok(issues.some((row) => row.code === 'MULTI_META_ANSWER'));
});

// -------------------------------------------------------------------- results
test('a released result breaks a grouped question down statement by statement', () => {
  const { student, assignment, question } = scenario();
  const started = CM.Service.startAttempt(assignment.id, student.id, now());
  const asked = started.attempt.examSnapshot.questions[0];
  // One statement right, one wrong, one left blank: the breakdown has to name
  // all three, because the question's mark alone does not say where it went.
  CM.Service.saveAttemptAnswer(started.attempt.id, asked.id, answerMap(asked, [true, true]), student.id, now());
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });

  const detail = CM.Service.getStudentSubmissionDetail(submitted.submission.id, student.id);
  assert.equal(detail.locked, false);
  const row = detail.answers[0];
  assert.equal(row.earned, 0.5);
  assert.equal(row.points, 1.5);
  assert.deepEqual(row.statements.map((statement) => statement.text), question.statements.map((statement) => statement.text));
  assert.deepEqual(row.statements.map((statement) => statement.answer), [true, true, null]);
  assert.deepEqual(row.statements.map((statement) => statement.isCorrect), [true, false, false]);
  assert.deepEqual(row.statements.map((statement) => statement.earned), [0.5, 0, 0]);
  assert.equal(row.statements.reduce((sum, statement) => sum + statement.earned, 0), row.earned);
  row.statements.forEach((statement) => {
    assert.equal('correct' in statement, false, 'the breakdown never carries the answer key as a field');
  });
});

test('a plain true/false result carries no statement breakdown', () => {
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

  const detail = CM.Service.getStudentSubmissionDetail(submitted.submission.id, student.id);
  assert.deepEqual(detail.answers[0].statements, [], 'a single-claim question has nothing to break down');
  assert.equal(detail.answers[0].earned, 1);
});

// ---------------------------------------------------------------- duplicates
test('two grouped questions with the same prompt but different statements are not duplicates', () => {
  setup();
  const saved = CM.Service.saveQuestion(groupedInput());
  const draft = S.normalizeQuestionDraft(groupedInput());

  const same = CM.Service.findDuplicateQuestion(draft);
  assert.ok(same, 'the same prompt with the same statements is a duplicate');
  assert.equal(same.id, saved.id);

  const otherStatements = S.normalizeQuestionDraft(groupedInput({
    statements: [
      { text: 'نور خورشید به زمین می‌رسد.', correct: true, points: 0.5 },
      { text: 'ماه خودش نور تولید می‌کند.', correct: false, points: 0.5 },
      { text: 'زمین یک قمر دارد.', correct: true, points: 0.5 }
    ]
  }));
  assert.ok(!CM.Service.findDuplicateQuestion(otherStatements), 'a different statement list is a different question');

  const singleClaim = S.normalizeQuestionDraft({
    text: groupedInput().text, type: 'tf', subject: 'علوم', grade: 'هشتم', points: 1, correct: true
  });
  assert.ok(!CM.Service.findDuplicateQuestion(singleClaim), 'a single claim is not the grouped question');
});
