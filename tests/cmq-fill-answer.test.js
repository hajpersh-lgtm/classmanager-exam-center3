'use strict';
/*
 * CMQ fill-in-the-blank contract: the question is a sentence of the source with
 * one blank in place of the removed part, and the key is exactly that removed
 * part — never the rest of the source sentence.
 *
 * The prompt asks for it (one shared block both modes include); this file pins
 * that the reader measures it too, so a key that carries the continuation of the
 * sentence is never auto-verified and reaches the teacher as `needs_review`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const Q = CM.CMQ;
const prompt = CM.CMQ_PROMPT;

const SOURCE_SENTENCE = 'مسجد شیخ لطف‌الله به فرمان شاه عباس صفوی ساخته شد.';
const CONTINUATION =
  'شاه عباس صفوی تا شیخ لطف‌الله، که عالم بزرگی بود، در آن نماز جماعت برگزار کند و به تربیت و تدریس شاگردان بپردازد.';
const SHORT_ANSWER = 'شاه عباس صفوی';
const BAD_ANSWER = CONTINUATION;
const QUESTION_TEXT = 'مسجد شیخ لطف‌الله به فرمان ______ ساخته شد.';
const PAGES = [{ page: 1, text: SOURCE_SENTENCE + ' ' + CONTINUATION }];
const FILE_HASH = 'b'.repeat(64);

// ------------------------------------------------------------------ prompt

test('the fill rule is stated once and both prompt modes carry it', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.equal((text.match(/## سؤال جای خالی: صورت سؤال و پاسخ دقیق/g) || []).length, 1);
    assert.match(text, /صورت سؤال باید همان جملهٔ ناقص باشد، نه یک پرسش کامل/);
    assert.match(text, /کوتاه‌ترین عبارت کامل و دقیق، بدون ادامهٔ جمله، توضیح، علت، نتیجه، مثال یا اطلاعات مجاور/);
    assert.match(text, /مرز پاسخ را از ساختار جمله پیدا کن/);
    assert.match(text, /آزمون جایگذاری/);
    assert.match(text, /برای هر جای خالی یک سؤال جدا بساز/);
    assert.match(text, /مسجد شیخ لطف‌الله به فرمان ______ ساخته شد/);
  }
});

test('the prompt never lets a source question be forced into a blank', () => {
  const text = prompt.build();
  assert.match(text, /اگر ساختار جمله اجازهٔ ساخت یک جملهٔ ناقص طبیعی و معنادار را نمی‌دهد، آن را به‌زور جای خالی نکن/);
  assert.match(text, /پاسخش در یک خط جدا نوشته شده است/);
});

// ------------------------------------------------------------- the reader

function fillIssues(question, strict) {
  const q = Object.assign({ type: 'fill', points: 1 }, question);
  return Q.structureIssues(q, { strict: strict === undefined ? true : strict })
    .filter((row) => row.code.indexOf('FILL_') === 0)
    .map((row) => row.code);
}

test('an answer that is exactly the removed phrase is accepted', () => {
  assert.deepEqual(fillIssues({ text: QUESTION_TEXT, acceptedAnswers: [SHORT_ANSWER] }), []);
});

test('a multi-word answer is not refused for its word count', () => {
  assert.equal(SHORT_ANSWER.split(' ').length, 3, 'the sample key is a three-word phrase');
  assert.deepEqual(fillIssues({ text: QUESTION_TEXT, acceptedAnswers: [SHORT_ANSWER] }), []);
});

test('a decimal key is one phrase, not a paragraph', () => {
  assert.deepEqual(fillIssues({ text: 'نسبت طلایی تقریباً ______ است.', acceptedAnswers: ['1.5'] }), []);
  assert.deepEqual(fillIssues({ text: 'نسبت طلایی تقریباً ______ است.', acceptedAnswers: ['۱٫۵'] }), []);
});

test('a full question with no blank is refused instead of being forced into fill', () => {
  assert.deepEqual(
    fillIssues({ text: 'مسجد شیخ لطف‌الله به فرمان چه کسی ساخته شد؟', acceptedAnswers: [SHORT_ANSWER] }),
    ['FILL_BLANK_MARKER_MISSING']
  );
});

test('several blanks behind one answer are refused', () => {
  assert.deepEqual(
    fillIssues({ text: 'مسجد ______ به فرمان ______ ساخته شد.', acceptedAnswers: [SHORT_ANSWER] }),
    ['FILL_BLANK_MULTIPLE']
  );
});

test('a paragraph key is refused: the answer is a phrase, not the rest of the sentence', () => {
  assert.deepEqual(
    fillIssues({ text: QUESTION_TEXT, acceptedAnswers: ['شاه عباس صفوی. او مسجد را ساخت.'] }),
    ['FILL_ANSWER_PARAGRAPH']
  );
});

test('the insertion test refuses a key that repeats the words around the blank', () => {
  const rows = Q.structureIssues(
    { type: 'fill', points: 1, text: QUESTION_TEXT, acceptedAnswers: ['شاه عباس صفوی ساخته شد'] },
    { strict: true }
  ).filter((row) => row.code === 'FILL_ANSWER_REPEATS_CONTEXT');
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /جملهٔ کامل‌شده/);
  assert.match(rows[0].message, /دو بار خوانده می‌شود/);
});

test('a legacy 1.0.0 question keeps the rule it was written against', () => {
  assert.deepEqual(
    fillIssues({ text: 'مسجد ______ به فرمان ______ ساخته شد.', acceptedAnswers: ['شاه عباس صفوی. او مسجد را ساخت.'] }, false),
    []
  );
});

test('the other question types carry no fill rule', () => {
  const questions = [
    { type: 'mcq', text: 'حاصل ۲+۲ چند است؟', options: ['۳', '۴', '۵', '۶'], correct: 1 },
    { type: 'multi', text: 'کدام موارد عدد زوج‌اند؟', options: ['۲', '۳', '۴', '۵'], correctIndexes: [0, 2] },
    {
      type: 'tf',
      text: 'گزاره‌ها را داوری کنید.',
      statements: [
        { text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.25 },
        { text: 'خورشید سیاره است.', correct: false, points: 0.25 },
        { text: 'زمین گرد است.', correct: true, points: 0.25 }
      ],
      points: 0.75
    },
    { type: 'matching', text: 'جور کنید.', pairs: [{ left: 'آب', right: 'H2O' }, { left: 'نمک', right: 'NaCl' }] },
    { type: 'numeric', text: 'حاصل ۲×۳ چند است؟', numericAnswer: 6 },
    { type: 'short', text: 'پایتخت ایران کدام شهر است؟', acceptedAnswers: ['تهران'] }
  ];
  questions.forEach((question) => {
    assert.deepEqual(fillIssues(question), [], question.type + ' must not be judged by the fill rule');
  });
});

// --------------------------------------------------- content verdict (source)

function trustedSource(overrides) {
  return Object.assign({
    documentId: 'doc-fill',
    fileHash: FILE_HASH,
    fileName: 'fill.pdf',
    extractionStatus: 'complete',
    pageCount: 1,
    pages: PAGES,
    emptyPages: []
  }, overrides || {});
}

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'fill.pdf', pageCount: 1, subject: 'تاریخ', grade: 'ششم', language: 'fa' },
    questionCount: 1,
    totalScore: 20
  }, overrides || {});
}

function fillQuestion(overrides) {
  return Object.assign({
    id: 'q-fill',
    number: '1',
    type: 'fill_blank',
    text: QUESTION_TEXT,
    answer: { value: SHORT_ANSWER, provenance: 'explicit' },
    score: 20,
    subject: 'تاریخ',
    difficulty: 'easy',
    page: 1,
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.9 },
    warnings: []
  }, overrides || {});
}

function buildPackage(questions) {
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest({ questionCount: questions.length }))),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: questions }))
  ]);
}

async function validate(questions) {
  return Q.validatePackage(buildPackage(questions), { source: trustedSource() });
}

test('a key that carries the continuation of the sentence is never verified', async () => {
  setup();
  const result = await validate([fillQuestion({ answer: { value: BAD_ANSWER, provenance: 'explicit' } })]);
  assert.equal(result.questions.length, 1);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(
    draft.content.reasons.some((row) => row.code === 'CONTENT_FILL_ANSWER_TOO_LONG'),
    'the long key is reported to the teacher'
  );
  assert.notEqual(draft.status, 'high', 'a suspicious key is never auto-accepted');
});

test('the exact removed phrase is verified against the uploaded document', async () => {
  setup();
  const result = await validate([fillQuestion()]);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'verified');
  assert.deepEqual(draft.content.reasons, []);
});

test('a fill key that is not in the document is reported, never verified', async () => {
  setup();
  const result = await validate([fillQuestion({ answer: { value: 'نادرشاه افشار', provenance: 'explicit' } })]);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(
    draft.content.reasons.some((row) => row.code === 'CONTENT_ANSWER_NOT_FOUND_IN_TEXT'),
    'an invented key is not invented content that passes'
  );
});

test('the teacher can still fix the key, and the fixed question verifies', async () => {
  setup();
  const result = await validate([fillQuestion({ answer: { value: BAD_ANSWER, provenance: 'explicit' } })]);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  const fixed = Q.evaluateContent(
    Object.assign({}, draft, { acceptedAnswers: [SHORT_ANSWER] }),
    { source: trustedSource(), pageCount: 1 }
  );
  assert.equal(fixed.verdict, 'verified');
  assert.deepEqual(fixed.reasons, []);
});

test('a two-sentence key is refused by the structural rule as well', async () => {
  setup();
  const result = await validate([
    fillQuestion({ score: 10, answer: { value: 'شاه عباس صفوی. او مسجد را ساخت.', provenance: 'explicit' } }),
    fillQuestion({ id: 'q-fill-2', number: '2', score: 10, answer: { value: SHORT_ANSWER, provenance: 'explicit' } })
  ]);
  const [bad, good] = result.questions;
  assert.equal(bad.content.verdict, 'needs_review');
  assert.equal(bad.status, 'invalid', 'an answer that is a paragraph can not be approved as-is');
  assert.ok(bad.structure.some((row) => row.code === 'FILL_ANSWER_PARAGRAPH'));
  // The bad key is that question's own problem: the package and its other
  // questions stay reviewable instead of being refused as a whole.
  assert.equal(result.ok, true);
  assert.notEqual(good.status, 'invalid');
});
