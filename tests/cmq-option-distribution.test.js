'use strict';
/*
 * CMQ four-option quality: the correct answer must not sit in the same slot on
 * every question, the stored key must still point at the right option, and a
 * distractor that repeats the stem or another option is flagged for review
 * rather than approved silently.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

function manifest(count) {
  return {
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: count,
    assetCount: 0,
    questionTypes: ['single_choice'],
    extraction: { provider: 'test-provider', model: 'test-model' }
  };
}

// Every fixture states its key on the first option, exactly as the model tends
// to do, so a pass proves the reader moved it.
// Visible text carries Persian digits (see src/core/cmq-visible-text.js), so the
// fixture states its own numbers the way a student reads them.
function choiceQuestion(index, overrides) {
  const n = CM.util.faNum(index + 1);
  return Object.assign({
    id: 'q-' + String(index + 1).padStart(3, '0'),
    number: String(index + 1),
    type: 'single_choice',
    text: 'سؤال شمارهٔ ' + n + ' دربارهٔ مبحث ' + n + ' چیست؟',
    options: [
      { id: 'a', text: 'پاسخ صحیح ' + n },
      { id: 'b', text: 'گزینهٔ انحرافی ' + n + ' الف' },
      { id: 'c', text: 'گزینهٔ انحرافی ' + n + ' ب' },
      { id: 'd', text: 'گزینهٔ انحرافی ' + n + ' ج' }
    ],
    answer: { value: 'a', provenance: 'explicit' },
    score: 1,
    subject: 'ریاضی',
    topic: 'جمع',
    difficulty: 'easy',
    page: 2,
    assets: [],
    confidence: { overall: 0.95, text: 0.97, options: 0.95, answer: 0.96, score: 0.9 },
    warnings: []
  }, overrides || {});
}

function buildPackage(questions) {
  const questionsJson = JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: questions });
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest(questions.length))),
    entry('questions.json', questionsJson)
  ]);
}

async function read(questions) {
  setup();
  const result = await CM.CMQ.validatePackage(buildPackage(questions));
  assert.equal(result.ok, true, 'fixture package must be valid: ' + JSON.stringify(result.errors));
  return result;
}

test('the correct answer is spread across every position, not left on the first', async () => {
  const questions = [];
  for (let i = 0; i < 8; i += 1) questions.push(choiceQuestion(i));
  const result = await read(questions);
  const counts = [0, 0, 0, 0];
  result.questions.forEach((q) => { counts[q.correct] += 1; });
  assert.deepEqual(counts, [2, 2, 2, 2], 'each of the four positions is used equally often');
  // The layout is not simply the question order either.
  const positions = result.questions.map((q) => q.correct).join('');
  assert.notEqual(positions, '01230123', 'the sequence is scrambled, not a visible cycle');
});

test('moving the options keeps the key pointing at the same text', async () => {
  const questions = [];
  for (let i = 0; i < 6; i += 1) questions.push(choiceQuestion(i));
  const result = await read(questions);
  result.questions.forEach((q, i) => {
    const n = CM.util.faNum(i + 1);
    assert.equal(q.options[q.correct], 'پاسخ صحیح ' + n, 'stored key still names the correct option');
    // Every option text survives the move, exactly once.
    const expected = ['پاسخ صحیح ' + n, 'گزینهٔ انحرافی ' + n + ' الف', 'گزینهٔ انحرافی ' + n + ' ب', 'گزینهٔ انحرافی ' + n + ' ج'];
    assert.deepEqual([...q.options].sort(), [...expected].sort());
  });
});

test('reading the same package twice produces the same option layout', async () => {
  const questions = [];
  for (let i = 0; i < 5; i += 1) questions.push(choiceQuestion(i));
  const first = await read(questions);
  const second = await read(questions);
  first.questions.forEach((q, i) => {
    assert.deepEqual(q.options, second.questions[i].options);
    assert.equal(q.correct, second.questions[i].correct);
  });
});

test('a distractor that repeats the stem is flagged for review, not approved', async () => {
  const questions = [
    choiceQuestion(0, {
      text: 'کدام گزینه دربارهٔ تهران درست است؟',
      options: [
        { id: 'a', text: 'پایتخت ایران است' },
        { id: 'b', text: 'تهران' },
        { id: 'c', text: 'بندری در جنوب است' },
        { id: 'd', text: 'شهری در ترکیه است' }
      ]
    }),
    choiceQuestion(1)
  ];
  const result = await read(questions);
  const flagged = result.questions[0];
  const codes = flagged.warnings.map((w) => w.code);
  assert.ok(codes.includes('OPTION_REPEATS_STEM'), 'the stem-repeating distractor is flagged');
  assert.equal(flagged.status, 'review', 'a flagged question waits for the teacher');
});

test('two options where one contains the other are flagged as too similar', async () => {
  const questions = [
    choiceQuestion(0, {
      text: 'پایتخت ایران کدام شهر است؟',
      options: [
        { id: 'a', text: 'پایتخت ایران است' },
        { id: 'b', text: 'پایتخت ایران' },
        { id: 'c', text: 'بندری در جنوب' },
        { id: 'd', text: 'شهری در غرب' }
      ]
    }),
    choiceQuestion(1)
  ];
  const result = await read(questions);
  const codes = result.questions[0].warnings.map((w) => w.code);
  assert.ok(codes.includes('OPTION_TOO_SIMILAR'));
});

test('a clean question carries no option-quality warning', async () => {
  const questions = [choiceQuestion(0), choiceQuestion(1)];
  const result = await read(questions);
  result.questions.forEach((q) => {
    const codes = q.warnings.map((w) => w.code);
    assert.ok(!codes.includes('OPTION_REPEATS_STEM'));
    assert.ok(!codes.includes('OPTION_TOO_SIMILAR'));
  });
});

test('both prompt modes state the position and distractor rules', () => {
  const prompt = CM.CMQ_PROMPT;
  const auto = prompt.build();
  const keep = prompt.build({ autoGradeOnly: false });
  [auto, keep].forEach((text) => {
    assert.ok(text.includes('جایگاه پاسخ صحیح را در گزینه‌ها متنوع و متعادل کن'), 'position rule present');
    assert.ok(text.includes('گزینهٔ انحرافی نباید واژه یا عبارت کلیدی صورت سؤال را تکرار کند'), 'distractor rule present');
  });
});
