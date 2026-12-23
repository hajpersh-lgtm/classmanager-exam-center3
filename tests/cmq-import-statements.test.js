'use strict';
/*
 * Grouped true/false through the offline import path (src/core/import-service.js).
 *
 * A grouped question is reviewed, approved and committed to the bank as one
 * question made of statements. The path this file pins is the one that used to
 * flatten it: the package reader parses the statements, the review draft keeps
 * them while the teacher edits, and the commit writes them into the bank with
 * the same ids, texts, answers, marks and order — so the bank question grades
 * exactly like the draft the teacher approved.
 *
 * What must also hold: a package whose statement list breaks the 3–6 rule is
 * refused by the reader, a draft that breaks it can not be approved and never
 * reaches the bank, and a legacy question with no statements still imports as a
 * single-claim true/false question.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const STATEMENTS = [
  { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', answer: true, score: 5 },
  { id: 's-2', text: 'یخ سنگین‌تر از آب است.', answer: false, score: 10 },
  { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', answer: true, score: 5 }
];

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'olum.pdf', pageCount: 2, subject: 'علوم', grade: 'هشتم', language: 'fa' },
    totalScore: 20,
    questionCount: 1,
    assetCount: 0
  }, overrides || {});
}

function groupedQuestion(statements, overrides) {
  return Object.assign({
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
  }, overrides || {});
}

function packageOf(questions, manifestOverrides, schemaVersion) {
  const version = schemaVersion || '1.1.0';
  const manifestJson = JSON.stringify(manifest(Object.assign({ questionCount: questions.length }, manifestOverrides || {})));
  const questionsJson = JSON.stringify({ format: 'classmanager-cmq', schemaVersion: version, questions: questions });
  return buildZip([entry('manifest.json', manifestJson), entry('questions.json', questionsJson)]);
}

/** A validated grouped package stored as a review batch, the way the UI does it. */
async function reviewBatch(statements) {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([groupedQuestion(statements || STATEMENTS)]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const batch = CM.ImportService.createBatch(result, { fileName: 'grouped.cmq.zip', size: 2048 });
  return { result: result, batch: batch };
}

function storedQuestion(id) {
  const state = CM.store.getState();
  return state.questions.find((question) => question.id === id);
}

function rows(statements) {
  return (statements || []).map((statement) => ({
    id: statement.id,
    text: statement.text,
    correct: statement.correct,
    points: statement.points
  }));
}

// ------------------------------------------------------------- package reader
test('the package reader keeps every statement: id, text, answer, mark and order', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([groupedQuestion(STATEMENTS)]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));

  const draft = result.questions[0];
  assert.equal(draft.type, 'tf');
  assert.equal(draft.correct, null, 'a grouped question is never one boolean claim');
  assert.deepEqual(rows(draft.statements), [
    { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
    { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 10 },
    { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
  ]);
});

test('the package reader refuses a statement list outside the 3–6 rule', async () => {
  setup();
  const two = await CM.CMQ.validatePackage(packageOf([groupedQuestion(STATEMENTS.slice(0, 2), { score: 15 })]));
  assert.equal(two.ok, false);
  assert.ok((two.errors || []).some((row) => row.code === 'STATEMENT_COUNT'), JSON.stringify(two.errors));

  const seven = await CM.CMQ.validatePackage(packageOf([groupedQuestion([
    { id: 's-1', text: 'گزارهٔ یک.', answer: true, score: 2 },
    { id: 's-2', text: 'گزارهٔ دو.', answer: false, score: 2 },
    { id: 's-3', text: 'گزارهٔ سه.', answer: true, score: 2 },
    { id: 's-4', text: 'گزارهٔ چهار.', answer: false, score: 2 },
    { id: 's-5', text: 'گزارهٔ پنج.', answer: true, score: 2 },
    { id: 's-6', text: 'گزارهٔ شش.', answer: false, score: 5 },
    { id: 's-7', text: 'گزارهٔ هفت.', answer: true, score: 5 }
  ])]));
  assert.equal(seven.ok, false);
  assert.ok((seven.errors || []).some((row) => row.code === 'STATEMENT_COUNT'), JSON.stringify(seven.errors));
});

// -------------------------------------------------------------- review draft
test('the review draft keeps the statements and an edit never renames them', async () => {
  const { batch } = await reviewBatch();
  const draft = batch.questions[0];
  assert.deepEqual(rows(draft.statements).map((row) => row.id), ['s-1', 's-2', 's-3']);

  // The teacher rewrites one statement's text and changes another one's answer.
  CM.ImportService.updateDraftQuestion(batch.id, draft.id, {
    statements: [
      { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه سلسیوس می‌جوشد.', correct: true, points: 5 },
      { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: true, points: 10 },
      { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
    ]
  });

  const edited = CM.ImportService.getBatch(batch.id).questions[0];
  assert.deepEqual(rows(edited.statements), [
    { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه سلسیوس می‌جوشد.', correct: true, points: 5 },
    { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: true, points: 10 },
    { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
  ]);
});

// -------------------------------------------------------------------- commit
test('the commit writes the statements into the bank unchanged', async () => {
  const { batch } = await reviewBatch();
  CM.ImportService.setApproval(batch.id, batch.questions[0].id, true);
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.created, 1, JSON.stringify(commit.errors));
  assert.deepEqual(commit.errors, []);

  const created = commit.batch.questions[0];
  assert.ok(created.bankQuestionId, 'the draft keeps the id of the question it created');

  const question = storedQuestion(created.bankQuestionId);
  assert.ok(question, 'the question is in the bank');
  assert.equal(question.type, 'tf');
  assert.equal(question.correct, null);
  assert.equal(question.points, 20);
  assert.deepEqual(rows(question.statements), [
    { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
    { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 10 },
    { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
  ]);
  // The bank question is gradable statement by statement with the marks it was
  // reviewed with: the whole question is worth exactly its own 20 points.
  assert.equal(question.statements.reduce((sum, row) => sum + row.points, 0), question.points);
});

test('an edit made during review reaches the bank, and the other statements stay as they were', async () => {
  const { batch } = await reviewBatch();
  const draft = batch.questions[0];
  CM.ImportService.updateDraftQuestion(batch.id, draft.id, {
    statements: [
      { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
      { id: 's-2', text: 'یخ سبک‌تر از آب است.', correct: true, points: 10 },
      { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
    ]
  });
  CM.ImportService.setApproval(batch.id, draft.id, true);
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.created, 1, JSON.stringify(commit.errors));

  const question = storedQuestion(commit.batch.questions[0].bankQuestionId);
  assert.deepEqual(rows(question.statements), [
    { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
    { id: 's-2', text: 'یخ سبک‌تر از آب است.', correct: true, points: 10 },
    { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 5 }
  ]);
});

test('a draft that breaks the 3–6 rule can not be approved and never reaches the bank', async () => {
  const { batch } = await reviewBatch();
  const draft = batch.questions[0];
  CM.ImportService.updateDraftQuestion(batch.id, draft.id, {
    statements: [
      { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 10 },
      { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 10 }
    ]
  });

  // The rule is the same one the bank applies: the draft is incomplete, and the
  // message names the 3–6 bound rather than a generic refusal.
  const edited = CM.ImportService.getBatch(batch.id).questions[0];
  assert.equal(CM.CMQ.isTeacherApprovable(edited), false);
  assert.match(
    CM.CMQ.missingMandatoryFields(edited).map((row) => row.message).join(' '),
    /۳ تا ۶ گزاره/
  );
  assert.throws(() => CM.ImportService.setApproval(batch.id, draft.id, true), /ناقص/);
  assert.throws(() => CM.ImportService.commitApproved(batch.id), /تأییدشده‌ای/);
  assert.equal(CM.store.getState().questions.length, 0, 'nothing was written into the bank');
});

// ------------------------------------------------------------- legacy import
test('a question without statements still imports as a single-claim true/false', async () => {
  setup();
  const legacy = {
    id: 'q-legacy',
    number: '1',
    type: 'true_false',
    text: 'زمین گرد است.',
    options: [],
    answer: { value: true, provenance: 'explicit' },
    score: 1,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.9, text: 0.9, answer: 0.9, score: 0.9 },
    warnings: []
  };
  // A 1.0.0 package predates the exact-20 rule, so it states no total at all.
  const result = await CM.CMQ.validatePackage(
    packageOf([legacy], { schemaVersion: '1.0.0', totalScore: undefined }, '1.0.0')
  );
  assert.equal(result.ok, true, JSON.stringify(result.errors));

  const batch = CM.ImportService.createBatch(result, { fileName: 'legacy.cmq.zip', size: 1024 });
  const draft = batch.questions[0];
  assert.deepEqual(draft.statements, [], 'a single-claim question carries no statements');
  assert.equal(draft.correct, true);

  CM.ImportService.setApproval(batch.id, draft.id, true);
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.created, 1, JSON.stringify(commit.errors));

  const question = storedQuestion(commit.batch.questions[0].bankQuestionId);
  assert.equal(question.type, 'tf');
  assert.equal(question.correct, true);
  assert.deepEqual(question.statements, []);
});
