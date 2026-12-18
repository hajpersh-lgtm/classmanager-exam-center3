'use strict';
/*
 * Seed data contract.
 *
 * The seeder used to send `correctIndex`, which the question schema ignores, so
 * every seeded answer key silently became option A. These tests validate the
 * seeder's own payload builders against the application's real schema
 * (`src/core/schema.js`) instead of trusting a copy of the contract, and they
 * pin the shape the API routes expect (mcq, `correct`, one password per
 * student, per-run exam titles). No network, no database.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// The shared harness loads the plain-script core modules (util, scoring, …)
// that schema.js builds on, in their real order.
const { CM } = require('./support/harness');
const schema = CM.schema;
const fixturesUrl = pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'fixtures.js')).href;

globalThis.fetch = () => {
  throw new Error('network access is not allowed in load-harness tests');
};

let fixtures = null;
before(async () => {
  fixtures = await import(fixturesUrl);
});

// ------------------------------------------------------------- questions

test('every seeded question validates against the real question schema', () => {
  for (let index = 0; index < 10; index += 1) {
    const payload = fixtures.questionDraft(index);
    const draft = schema.normalizeQuestionDraft(payload);
    assert.equal(draft.type, 'mcq');
    assert.equal(draft.options.length, 4);
    assert.equal(draft.correct, payload.correct, `question ${index} lost its answer key`);
    assert.deepEqual(schema.validateQuestionDraft(draft), [], `question ${index} is invalid`);
  }
});

test('the payload carries `correct`, never the retired `correctIndex`', () => {
  const payload = fixtures.questionDraft(2);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'correct'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'correctIndex'), false);
  assert.equal(typeof payload.correct, 'number');
});

test('the retired field really is what used to flatten the answer key', () => {
  // Regression pin: this is the old payload shape. The schema drops the key and
  // stores option A, which is exactly the defect the seeder no longer ships.
  const legacy = {
    type: 'multiple_choice',
    text: 'legacy row',
    options: ['1', '2', '3', '4'],
    correctIndex: 3,
    points: 1
  };
  const draft = schema.normalizeQuestionDraft(legacy);
  assert.equal(draft.type, 'mcq');
  assert.equal(draft.correct, 0);
});

test('answer keys spread across every option position', () => {
  const seen = new Set();
  for (let index = 0; index < 8; index += 1) seen.add(fixtures.questionDraft(index).correct);
  assert.deepEqual([...seen].sort(), [0, 1, 2, 3]);
});

test('question texts are unique so a rerun finds its own rows', () => {
  const texts = new Set();
  for (let index = 0; index < 60; index += 1) texts.add(fixtures.questionDraft(index).text);
  assert.equal(texts.size, 60);
});

// -------------------------------------------------------------- students

/** Independent checksum oracle for an Iranian national code. */
function nationalCodeIsValid(code) {
  if (!/^\d{10}$/.test(code)) return false;
  const check = Number(code[9]);
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(code[i]) * (10 - i);
  const remainder = sum % 11;
  const expected = remainder < 2 ? remainder : 11 - remainder;
  return check === expected;
}

test('every seeded student has a valid, unique national code and one password', () => {
  const rows = fixtures.studentRows(200, 'Student123!');
  assert.equal(rows.length, 200);
  const codes = new Set();
  const names = new Set();
  for (const row of rows) {
    assert.equal(nationalCodeIsValid(row.nationalCode), true, row.nationalCode);
    assert.equal(row.password, 'Student123!');
    codes.add(row.nationalCode);
    names.add(row.fullName);
  }
  assert.equal(codes.size, 200);
  assert.equal(names.size, 200);
});

test('the import batches never exceed the endpoint limit', () => {
  const rows = fixtures.studentRows(1200, 'Student123!');
  const batches = fixtures.chunk(rows, 500);
  assert.deepEqual(batches.map((batch) => batch.length), [500, 500, 200]);
  assert.equal(fixtures.MAX_STUDENTS >= 1200, true);
});

// ------------------------------------------------------- exams and levels

test('each level and run gets its own exam title', () => {
  const titles = new Set();
  for (const level of [50, 100, 200]) {
    for (const run of ['run-a', 'run-b']) titles.add(fixtures.examTitle(level, run));
  }
  assert.equal(titles.size, 6);
  assert.match(fixtures.examTitle(50, 'run-a'), /^R12 Load Test Exam 50 \[run-a\]$/);
});

test('LEVELS parses a list and refuses junk instead of guessing', () => {
  assert.deepEqual(fixtures.parseLevels(''), [50, 100, 200]);
  assert.deepEqual(fixtures.parseLevels('25, 50 ,50'), [25, 50]);
  for (const bad of ['0', '-5', 'abc', '50,x']) {
    assert.throws(() => fixtures.parseLevels(bad), /LEVELS/, bad);
  }
});
