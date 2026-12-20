'use strict';
/*
 * CMQ content grounding: every question is matched against the uploaded source
 * on its own. One out-of-source question is rejected and reported by number and
 * reason while the rest of the package stays importable — and a broken or
 * tampered archive still stops the whole package before any of that.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const Q = CM.CMQ;
const R = CM.CMQReview;

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'jozve.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: 2
  }, overrides || {});
}

function grounded(overrides) {
  return Object.assign({
    id: 'q-001',
    number: '1',
    type: 'single_choice',
    text: 'حاصل ۲+۲ چند است؟',
    options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }, { id: 'c', text: '۵' }],
    answer: { value: 'b', provenance: 'explicit' },
    score: 1,
    subject: 'ریاضی',
    difficulty: 'easy',
    page: 2,
    confidence: { overall: 0.95, text: 0.95, options: 0.95, answer: 0.95, score: 0.9 },
    warnings: []
  }, overrides || {});
}

function buildPackage(questions, manifestOverrides) {
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest(Object.assign({ questionCount: questions.length }, manifestOverrides || {})))),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: questions }))
  ]);
}

async function validate(buffer) {
  return Q.validatePackage(buffer);
}

test('one out-of-source question is rejected alone and the rest stay importable', async () => {
  setup();
  const result = await validate(buildPackage([
    grounded(),
    grounded({
      id: 'q-002',
      number: '2',
      text: 'پایتخت استرالیا کدام شهر است؟',
      answer: { value: 'a', provenance: 'unknown' }
    })
  ]));

  // The package itself is structurally valid: content is a per-question verdict.
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.questions.length, 2);

  const [first, second] = result.questions;
  assert.equal(first.content.verdict, 'verified');
  assert.equal(second.content.verdict, 'rejected');
  assert.ok(second.content.reasons.some((row) => row.code === 'CONTENT_UNSOURCED_ANSWER'));

  const content = result.stats.content;
  assert.equal(content.total, 2);
  assert.equal(content.verified, 1);
  assert.equal(content.rejected, 1);
  assert.equal(content.rejectedQuestions.length, 1);
  assert.equal(content.rejectedQuestions[0].number, '2', 'the report names the rejected question number');
  assert.match(content.rejectedQuestions[0].reasons.join(' '), /منبع|مستند/, 'the report states the reason');

  // Review: the valid question can be approved and imported, the rejected one
  // can not — and nothing is removed silently.
  const session = R.create(result);
  assert.equal(R.summarize(session).rejected, 1);
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  assert.deepEqual(R.approve(session, 'q-2', 'h2'), { approved: false, reason: 'content_rejected' });
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);
  assert.equal(R.summarize(session).importable, 1);
});

test('a claimed page outside the source is a false claim and rejects that question only', async () => {
  setup();
  const result = await validate(buildPackage([
    grounded(),
    grounded({ id: 'q-002', number: '2', text: 'سؤال صفحهٔ ناموجود', page: 9 })
  ]));
  assert.equal(result.ok, true);
  const rejected = result.questions[1];
  assert.equal(rejected.content.verdict, 'rejected');
  assert.ok(rejected.content.reasons.some((row) => row.code === 'CONTENT_PAGE_OUT_OF_RANGE'));
  assert.equal(result.stats.content.rejectedQuestions[0].number, '2');
  assert.equal(result.questions[0].content.verdict, 'verified');
});

test('a question without a recorded location needs the teacher, it is not silently dropped', async () => {
  setup();
  const result = await validate(buildPackage([grounded({ page: null })]));
  assert.equal(result.ok, true);
  assert.equal(result.questions[0].content.verdict, 'needs_review');
  assert.ok(result.questions[0].content.reasons.some((row) => row.code === 'CONTENT_NO_LOCATION'));
  assert.equal(result.stats.content.needsReview, 1);
  assert.equal(result.stats.content.rejected, 0);
});

test('an inferred answer stays reviewable but never counts as verified', async () => {
  setup();
  const result = await validate(buildPackage([grounded({ answer: { value: 'b', provenance: 'inferred' } })]));
  assert.equal(result.questions[0].content.verdict, 'needs_review');
  assert.ok(result.questions[0].content.reasons.some((row) => row.code === 'CONTENT_INFERRED_ANSWER'));
  assert.equal(result.stats.content.verified, 0);
});

test('fixing the answer in review clears the rejection for that question only', async () => {
  setup();
  const result = await validate(buildPackage([
    grounded(),
    grounded({ id: 'q-002', number: '2', text: 'سؤال بی‌منبع', answer: { value: 'a', provenance: 'unknown' } })
  ]));
  const session = R.create(result);
  assert.equal(session.items[1].draft.content.verdict, 'rejected');
  R.update(session, 'q-2', { text: 'متن اصلاح‌شده', correct: 0 });
  assert.notEqual(session.items[1].draft.content.verdict, 'rejected');
  assert.equal(session.items[0].draft.content.verdict, 'verified', 'the other question is untouched');
  assert.equal(R.approve(session, 'q-2', 'h2').approved, true);
});

test('a corrupted archive is still rejected as a whole', async () => {
  setup();
  const bytes = buildPackage([grounded(), grounded({ id: 'q-002', number: '2' })]);
  // Flip one structural byte inside the stored questions.json payload: the
  // archive still opens, but its JSON no longer parses.
  const corrupted = Buffer.from(bytes);
  const marker = corrupted.indexOf(Buffer.from('"questions"'));
  const at = corrupted.indexOf(0x5b, marker); // the '[' that opens the array
  assert.ok(marker > 0 && at > marker, 'the fixture carries a questions array');
  corrupted[at] = 0x5d; // '[' -> ']'
  const result = await validate(corrupted);
  assert.equal(result.ok, false, 'a broken package never reaches review');
  assert.ok(result.errors.some((row) => row.code === 'QUESTIONS_INVALID'));
  assert.equal(result.questions.length, 0);
});

test('a tampered package fails its manifest integrity check as a whole', async () => {
  setup();
  const bytes = buildPackage([grounded()], {
    integrity: { algorithm: 'sha256', questionsSha256: 'f'.repeat(64) }
  });
  const result = await validate(bytes);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((row) => row.code === 'INTEGRITY_MISMATCH'));
  assert.throws(() => CM.ImportService.createBatch(result, { fileName: 'x.cmq.zip' }), /معتبر نیست/);
});

test('a ZIP that is not a ZIP at all is refused before any question is read', async () => {
  setup();
  const result = await validate(Buffer.from('این یک فایل زیپ نیست'));
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
  assert.equal(result.questions.length, 0);
});
