'use strict';
/*
 * CMQ content grounding: a question is only «مطابق منبع» when its own words are
 * found in the text of the uploaded document. Provenance, a confidence score
 * and a page number inside the page count are claims the extractor wrote, so an
 * invented question can carry all three — these tests pin that none of them
 * verifies anything, that every field is matched against the source text, that
 * the page and excerpt behind a verdict are kept, and that a structurally
 * broken or tampered archive still stops the whole package.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const Q = CM.CMQ;
const R = CM.CMQReview;
const S = CM.cmqSource;

// The text the package carries for the uploaded document. Everything a question
// claims must be found here to be verified.
const SOURCE_PAGES = [
  { page: 1, text: 'فصل دوم: جمع و تفریق. در این فصل جمع عددهای طبیعی را تمرین می‌کنیم.' },
  { page: 2, text: 'حاصل ۲+۲ برابر ۴ است. تمرین ۱: حاصل ۲+۲ چند است؟ گزینه‌ها: ۳، ۴، ۵.' }
];

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: {
      fileName: 'jozve.pdf',
      pageCount: 4,
      subject: 'ریاضی',
      grade: 'ششم',
      language: 'fa',
      pages: SOURCE_PAGES
    },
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
      options: [{ id: 'a', text: 'کانبرا' }, { id: 'b', text: 'سیدنی' }],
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
  assert.equal(content.sourcePages, 2, 'the report states how much source text was available');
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

test('an explicit claim with a valid page and invented facts is never verified', async () => {
  setup();
  const result = await validate(buildPackage([
    grounded({
      id: 'q-010',
      number: '10',
      // Every self-declared marker of trust is present: explicit provenance, a
      // high confidence and a page number inside the page count.
      text: 'پایتخت استرالیا کانبرا است و در سال ۱۹۱۳ بنیان گذاشته شد.',
      options: [{ id: 'a', text: 'کانبرا' }, { id: 'b', text: 'سیدنی' }],
      answer: { value: 'a', provenance: 'explicit' },
      page: 2,
      confidence: { overall: 0.99, text: 0.99, options: 0.99, answer: 0.99, score: 0.99 }
    })
  ]));

  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.notEqual(draft.content.verdict, 'verified', 'provenance and confidence are not evidence');
  assert.equal(draft.content.verdict, 'rejected');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_TEXT_NOT_IN_SOURCE'));
  assert.equal(draft.content.evidence.text.state, 'missing');
  assert.equal(result.stats.content.verified, 0);
  assert.equal(result.stats.content.sourcePages, 2, 'the source text was available and was actually compared');
});

test('an invented option keeps the question out of «verified» even when the text is in the source', async () => {
  setup();
  const result = await validate(buildPackage([
    grounded({
      id: 'q-011',
      number: '11',
      options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }, { id: 'c', text: 'کانبرا' }],
      answer: { value: 'b', provenance: 'explicit' },
      page: 2
    })
  ]));

  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.notEqual(draft.content.verdict, 'verified');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_OPTION_NOT_IN_SOURCE'));
  assert.equal(draft.content.evidence.text.state, 'matched', 'the question text itself was found');
  assert.equal(draft.content.evidence.options[2].state, 'missing', 'the invented option has no evidence');
  assert.equal(draft.content.evidence.options[1].state, 'matched');

  // A review-level miss is the teacher's call, not a silent drop.
  const session = R.create(result);
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
});

test('a package without source text can not verify anything', async () => {
  setup();
  const bytes = buildPackage([grounded(), grounded({ id: 'q-002', number: '2', page: 3 })], {
    source: { fileName: 'jozve.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' }
  });
  const result = await validate(bytes);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((row) => row.code === 'SOURCE_TEXT_MISSING'), 'the missing text is reported');
  result.questions.forEach((draft) => {
    assert.equal(draft.content.verdict, 'needs_review');
    assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_SOURCE_TEXT_MISSING'));
  });
  assert.equal(result.stats.content.verified, 0);
  assert.equal(result.stats.content.sourcePages, 0);
});

test('the page and excerpt behind a verdict are kept as evidence', async () => {
  setup();
  const result = await validate(buildPackage([grounded()]));
  const evidence = result.questions[0].content.evidence;
  assert.equal(evidence.sourcePages, 2);
  assert.equal(evidence.text.state, 'matched');
  assert.equal(evidence.text.page, 2);
  assert.ok(evidence.text.excerpt.length > 0, 'the supporting excerpt is kept');
  const page = SOURCE_PAGES.find((row) => row.page === 2).text;
  assert.ok(
    S.canonical(page).indexOf(S.canonical(evidence.text.excerpt)) >= 0,
    'the excerpt is a real passage of the source page, not a summary'
  );
  assert.match(evidence.text.excerpt, /۲\+۲/, 'the excerpt keeps the document\'s own wording and digits');
  assert.equal(evidence.answer.state, 'matched', 'the correct option carries its own evidence');
  assert.equal(evidence.options.length, 3);
  evidence.options.forEach((row) => assert.equal(row.state, 'matched'));
});

test('a question whose page carries no source text stays in review, never verified', async () => {
  setup();
  const result = await validate(buildPackage([grounded({ page: 3 })]));
  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_PAGE_NOT_IN_SOURCE'));
  // The words were found on another page: the evidence says which one.
  assert.equal(draft.content.evidence.text.page, 2);
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_TEXT_ON_OTHER_PAGE'));
});

test('an explanation the source does not contain is not treated as extracted content', async () => {
  setup();
  const result = await validate(buildPackage([
    grounded({ explanation: 'این پاسخ را از حافظهٔ مدل نوشته‌ام و در فایل نیست.' })
  ]));
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_EXPLANATION_NOT_IN_SOURCE'));
  assert.equal(draft.content.evidence.explanation.state, 'missing');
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
  // The teacher replaces the invented text with the real sentence and the right
  // option: the question is re-grounded against the same source pages.
  R.update(session, 'q-2', { text: 'حاصل ۲+۲ چند است؟', correct: 1 });
  assert.notEqual(session.items[1].draft.content.verdict, 'rejected');
  assert.equal(session.items[1].draft.content.verdict, 'verified');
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
