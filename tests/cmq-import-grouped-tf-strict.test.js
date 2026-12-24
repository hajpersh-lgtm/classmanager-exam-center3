'use strict';
/*
 * The grouped true/false rules of the CMQ 3.0 contract, measured on a package
 * rather than trusted from the prompt.
 *
 * The prompt is the single source of the rules, but a prompt can only ask. These
 * tests pin the import path: a package that declares schema 1.1.0 can not bring
 * in a single-statement true/false, a question-level answer.value, a statement
 * answer that is not a real boolean, or a statement list outside 3–6 — and it
 * can not bring in a grouped question whose answer origin it never stated.
 *
 * The last case is the one that must never regress: a package written before
 * the contract (schema 1.0.0) and a legacy single-claim true/false question keep
 * importing exactly as they did, so old data stays readable and no migration is
 * needed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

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

function question(overrides) {
  return Object.assign({
    id: 'q-1',
    number: '1',
    type: 'true_false',
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    options: [],
    answer: { provenance: 'explicit' },
    score: 20,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.95 },
    warnings: []
  }, overrides || {});
}

/** Three statements whose marks add up to the question's own 20. */
const THREE = [
  { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', answer: true, score: 6 },
  { id: 's-2', text: 'یخ سنگین‌تر از آب است.', answer: false, score: 7 },
  { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', answer: true, score: 7 }
];

function packageOf(questions, manifestOverrides) {
  const manifestJson = JSON.stringify(manifest(Object.assign({ questionCount: questions.length }, manifestOverrides || {})));
  const questionsJson = JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: questions });
  return buildZip([entry('manifest.json', manifestJson), entry('questions.json', questionsJson)]);
}

function codes(result) {
  return (result.errors || []).map((row) => row.code);
}

// ------------------------------------------------------- the accepted shapes
test('a grouped true/false question with explicit provenance imports', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([question({ statements: THREE })]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const draft = result.questions[0];
  assert.equal(draft.type, 'tf');
  assert.equal(draft.correct, null, 'a grouped question is never one boolean claim');
  assert.equal(draft.statements.length, 3);
  assert.equal(draft.provenance, 'explicit');
  assert.deepEqual(draft.structure, [], 'no structural error on the accepted shape');
  // The grade comes from the manifest when the batch is stored, so the only
  // field still missing on the draft itself is the one the package supplies.
  const missing = CM.CMQ.missingMandatoryFields(draft).map((row) => row.field);
  assert.deepEqual(missing, ['grade'], JSON.stringify(CM.CMQ.missingMandatoryFields(draft)));
});

test('a grouped true/false question with inferred provenance imports', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([
    question({ answer: { provenance: 'inferred' }, statements: THREE })
  ]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.questions[0].provenance, 'inferred');
  assert.deepEqual(result.questions[0].structure, []);
});

// ---------------------------------------------------------- refused answers
test('a grouped question that states no answer provenance can not be approved', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([question({ answer: {}, statements: THREE })]));
  const draft = result.questions[0];
  assert.equal(draft.status, 'invalid', 'an answer with no stated origin is never silently accepted');
  assert.ok((draft.warnings || []).some((row) => row.code === 'STATEMENT_PROVENANCE_REQUIRED'), JSON.stringify(draft.warnings));
  assert.equal(CM.CMQ.isTeacherApprovable(draft), false);
});

test('a grouped question that carries answer.value at the question level is refused', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([
    question({ answer: { value: true, provenance: 'explicit' }, statements: THREE })
  ]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('STATEMENT_ANSWER_AT_QUESTION_LEVEL'), JSON.stringify(result.errors));
});

test('a statement answer that is not a real boolean is refused', async () => {
  setup();
  const statements = THREE.map((row, index) => (index === 1 ? Object.assign({}, row, { answer: 'false' }) : row));
  const result = await CM.CMQ.validatePackage(packageOf([question({ statements: statements })]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('STATEMENT_ANSWER_NOT_BOOLEAN'), JSON.stringify(result.errors));
});

// --------------------------------------------------------- the 3–6 statement bound
test('two statements are refused, three are accepted', async () => {
  setup();
  const two = await CM.CMQ.validatePackage(packageOf([
    question({ score: 20, statements: [
      { id: 's-1', text: 'گزارهٔ یک.', answer: true, score: 10 },
      { id: 's-2', text: 'گزارهٔ دو.', answer: false, score: 10 }
    ] })
  ]));
  assert.equal(two.ok, false);
  assert.ok(codes(two).includes('STATEMENT_COUNT'), JSON.stringify(two.errors));

  const three = await CM.CMQ.validatePackage(packageOf([question({ statements: THREE })]));
  assert.equal(three.ok, true, JSON.stringify(three.errors));
});

test('six statements are accepted and seven are refused', async () => {
  setup();
  const six = [0, 1, 2, 3, 4, 5].map((index) => ({
    id: 's-' + (index + 1),
    text: 'گزارهٔ شمارهٔ ' + (index + 1),
    answer: index % 2 === 0,
    score: index === 5 ? 7.5 : 2.5
  }));
  const ok = await CM.CMQ.validatePackage(packageOf([question({ statements: six })]));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.questions[0].statements.length, 6);

  const seven = six.concat([{ id: 's-7', text: 'گزارهٔ هفت.', answer: false, score: 0.25 }])
    .map((row, index) => (index === 0 ? Object.assign({}, row, { score: 5 }) : row));
  const refused = await CM.CMQ.validatePackage(packageOf([
    question({ score: 20, statements: seven })
  ]));
  assert.equal(refused.ok, false);
  assert.ok(codes(refused).includes('STATEMENT_COUNT'), JSON.stringify(refused.errors));
});

test('the statement marks must add up to the question mark', async () => {
  setup();
  const statements = THREE.map((row, index) => (index === 0 ? Object.assign({}, row, { score: 5 }) : row));
  const result = await CM.CMQ.validatePackage(packageOf([question({ statements: statements })]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('STATEMENT_SCORE_TOTAL'), JSON.stringify(result.errors));
});

test('a statement mark that is not a quarter is refused', async () => {
  setup();
  const statements = [
    { id: 's-1', text: 'گزارهٔ یک.', answer: true, score: 6.1 },
    { id: 's-2', text: 'گزارهٔ دو.', answer: false, score: 6.9 },
    { id: 's-3', text: 'گزارهٔ سه.', answer: true, score: 7 }
  ];
  const result = await CM.CMQ.validatePackage(packageOf([question({ statements: statements })]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('STATEMENT_SCORE_INVALID'), JSON.stringify(result.errors));
});

// -------------------------------------------------- single-statement true/false
test('a single-statement true/false question is refused under the 3.0 contract', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(packageOf([
    question({ answer: { value: true, provenance: 'explicit' }, statements: undefined })
  ]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('STATEMENT_GROUP_REQUIRED'), JSON.stringify(result.errors));
});

// ------------------------------------------------------------- old data stays
test('a package written before the contract keeps its legacy shapes', async () => {
  setup();
  const legacyQuestion = {
    id: 'q-legacy',
    number: '1',
    type: 'true_false',
    text: 'زمین گرد است.',
    options: [],
    answer: { value: true, provenance: 'explicit' },
    score: 20,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.9 }
  };
  const manifestJson = JSON.stringify(manifest({
    schemaVersion: '1.0.0',
    questionCount: 1
  }));
  const questionsJson = JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: [legacyQuestion] });
  const result = await CM.CMQ.validatePackage(buildZip([
    entry('manifest.json', manifestJson),
    entry('questions.json', questionsJson)
  ]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const draft = result.questions[0];
  assert.equal(draft.correct, true, 'the legacy single claim is still read as it was written');
  assert.equal(draft.statements.length, 0);
  assert.equal(draft.status !== 'invalid', true);
});

test('a legacy grouped package keeps its string statement answers', async () => {
  setup();
  const statements = THREE.map((row) => Object.assign({}, row, { answer: row.answer ? 'true' : 'false' }));
  const manifestJson = JSON.stringify(manifest({ schemaVersion: '1.0.0', questionCount: 1 }));
  const questionsJson = JSON.stringify({
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    questions: [question({ statements: statements })]
  });
  const result = await CM.CMQ.validatePackage(buildZip([
    entry('manifest.json', manifestJson),
    entry('questions.json', questionsJson)
  ]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.questions[0].statements.map((row) => row.correct), [true, false, true]);
});
