'use strict';
/*
 * The statement policy of a grouped true/false question (CMQ 3.0), pinned as
 * one rule every surface reads:
 *
 *  - three to six statements, the same bound in the bank, the CMQ package
 *    reader and the prompt, because all of them read STATEMENT_LIMITS;
 *  - a statement's mark is a quarter, and the statement marks add up to the
 *    question's own mark — re-spread over the exam's mark when the exam states
 *    a different one, so the offline grader and the server score the same
 *    numbers;
 *  - statement ids are stable, so a stored answer and a grading snapshot keep
 *    pointing at the same statement;
 *  - a fully correct grouped answer earns exactly the question's mark.
 *
 * This is the regression file for the rule rebuilt from PR #134: it fails if a
 * surface drifts to its own copy of the numbers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const S = CM.schema;

// ------------------------------------------------------------- the one rule
test('the statement bound is stated once: three to six', () => {
  assert.deepEqual(S.STATEMENT_LIMITS, { min: 3, max: 6 });
});

function rowsOf(count, pointsEach) {
  return Array.from({ length: count }, (_, index) => ({
    text: 'گزارهٔ شمارهٔ ' + (index + 1),
    correct: index % 2 === 0,
    points: pointsEach
  }));
}

test('the bank refuses two and seven statements and accepts three and six', () => {
  const three = rowsOf(3, 0.5);
  const six = rowsOf(6, 0.5);
  assert.deepEqual(S.statementIssues(three, 1.5), []);
  assert.deepEqual(S.statementIssues(six, 3), []);

  const two = S.statementIssues(rowsOf(2, 0.5), 1).join(' ');
  assert.match(two, /۳ تا ۶ گزاره/);
  assert.match(two, /۲ گزاره دارد/);

  const seven = S.statementIssues(rowsOf(7, 0.5), 3.5).join(' ');
  assert.match(seven, /۳ تا ۶ گزاره/);
  assert.match(seven, /۷ گزاره دارد/);
});

// The package reader must refuse exactly the shapes the bank refuses, because
// a package the bank cannot store is not importable.
function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'olum.pdf', pageCount: 2, subject: 'علوم', grade: 'هشتم', language: 'fa' },
    totalScore: 20,
    assetCount: 0
  }, overrides || {});
}

function groupedPackage(statements) {
  const question = {
    id: 'q-1',
    number: '1',
    type: 'true_false',
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    options: [],
    answer: { value: null, provenance: 'explicit' },
    score: 20,
    statements: statements,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.95 },
    warnings: []
  };
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest({ questionCount: 1 }))),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: [question] }))
  ]);
}

function statementRows(count, pointsEach) {
  return Array.from({ length: count }, (_, index) => ({
    id: 's-' + (index + 1),
    text: 'گزارهٔ بستهٔ شمارهٔ ' + (index + 1),
    answer: index % 2 === 0,
    score: pointsEach
  }));
}

test('the package reader refuses two and seven statements with the same bound', async () => {
  const three = await CM.CMQ.validatePackage(groupedPackage([
    ...statementRows(2, 5),
    { id: 's-3', text: 'گزارهٔ سوم.', answer: true, score: 10 }
  ]));
  assert.equal(three.ok, true, JSON.stringify(three.errors));

  const six = await CM.CMQ.validatePackage(groupedPackage([
    ...statementRows(5, 3),
    { id: 's-6', text: 'گزارهٔ ششم.', answer: false, score: 5 }
  ]));
  assert.equal(six.ok, true, JSON.stringify(six.errors));

  const two = await CM.CMQ.validatePackage(groupedPackage(statementRows(2, 10)));
  assert.equal(two.ok, false);
  assert.ok((two.errors || []).some((row) => row.code === 'STATEMENT_COUNT'), JSON.stringify(two.errors));
  assert.ok((two.errors || []).some((row) => /۳ تا ۶ گزاره/.test(row.message)), JSON.stringify(two.errors));

  // Seven statements whose marks still add up to 20, so the count is the only
  // thing wrong with the package.
  const seven = await CM.CMQ.validatePackage(groupedPackage([
    ...statementRows(6, 3),
    { id: 's-7', text: 'گزارهٔ هفتم.', answer: false, score: 2 }
  ]));
  assert.equal(seven.ok, false);
  assert.ok((seven.errors || []).some((row) => row.code === 'STATEMENT_COUNT'), JSON.stringify(seven.errors));
});

// -------------------------------------------------------------- re-spreading
test('the exam mark wins and the statements are re-spread over it, in quarters', () => {
  const bankRows = [
    { id: 's-1', text: 'الف', correct: true, points: 1 },
    { id: 's-2', text: 'ب', correct: false, points: 0.5 },
    { id: 's-3', text: 'ج', correct: true, points: 0.5 }
  ];
  const scaled = S.rescaleStatements(bankRows, 4);

  assert.equal(scaled.reduce((sum, row) => sum + row.points, 0), 4, 'the statements add up to the exam mark');
  assert.deepEqual(scaled.map((row) => row.id), ['s-1', 's-2', 's-3'], 'a statement is never renamed');
  assert.deepEqual(scaled.map((row) => row.points), [2, 1, 1], 'the teacher’s proportion survives');
  scaled.forEach((row) => assert.ok(CM.scoring.isQuarter(row.points), 'every mark is a quarter'));
  assert.deepEqual(bankRows.map((row) => row.points), [1, 0.5, 0.5], 'the bank list itself is not mutated');
});

test('a list that already adds up is left exactly as the teacher wrote it', () => {
  const rows = [
    { id: 's-1', text: 'الف', correct: true, points: 0.75 },
    { id: 's-2', text: 'ب', correct: false, points: 0.25 },
    { id: 's-3', text: 'ج', correct: true, points: 0.5 }
  ];
  const kept = S.rescaleStatements(rows, 1.5);
  assert.deepEqual(kept.map((row) => row.points), [0.75, 0.25, 0.5]);
});

test('a mark too small to give every statement a quarter is left for validation', () => {
  const rows = rowsOf(3, 0.25);
  const unchanged = S.rescaleStatements(rows, 0.5);
  assert.deepEqual(unchanged.map((row) => row.points), [0.25, 0.25, 0.25]);
  // The bank then refuses it with a message instead of inventing a mark.
  assert.match(S.statementIssues(unchanged, 0.5).join(' '), /مجموع بارم گزاره/);
});

// ------------------------------------------------------------- stable identity
test('normalizing a stored statement list keeps every id and answer', () => {
  const once = S.normalizeStatements([
    { text: 'الف', correct: true, points: 0.5 },
    { text: 'ب', correct: false, points: 0.5 },
    { text: 'ج', correct: true, points: 0.5 }
  ], { points: 1.5 });
  const twice = S.normalizeStatements(once, { points: 1.5 });

  assert.deepEqual(twice.map((row) => row.id), once.map((row) => row.id));
  assert.deepEqual(twice.map((row) => row.correct), [true, false, true]);
  assert.deepEqual(twice.map((row) => row.points), [0.5, 0.5, 0.5]);
});

// ------------------------------------------------------------ grading parity
test('a fully correct grouped answer earns the exam’s mark, not the bank’s', () => {
  setup();
  const question = CM.Service.saveQuestion({
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    type: 'tf',
    subject: 'علوم',
    grade: 'هشتم',
    points: 1.5,
    statements: [
      { text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
      { text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.5 },
      { text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
    ]
  });
  // The exam states its own mark for the same question; the snapshot must
  // carry statements that add up to it.
  const snapshot = S.snapshotFromBankQuestion(question, 2);
  assert.equal(snapshot.points, 2);
  assert.equal(snapshot.statements.reduce((sum, row) => sum + row.points, 0), 2);

  const answers = { statements: {} };
  snapshot.statements.forEach((row) => {
    answers.statements[row.id] = row.correct;
  });
  const graded = CM.grading.gradeAnswer(snapshot, answers, {});
  assert.equal(graded.auto, true);
  assert.equal(graded.isCorrect, true);
  assert.equal(graded.earned, 2, 'the offline engine earns the exam mark, matching the server');

  // One wrong statement costs exactly that statement's mark.
  const first = snapshot.statements[0];
  answers.statements[first.id] = !first.correct;
  const partial = CM.grading.gradeAnswer(snapshot, answers, {});
  assert.equal(partial.earned, CM.scoring.roundToQuarter(2 - first.points));
});
