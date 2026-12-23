'use strict';
/*
 * CMQ content grounding: a question is only «مطابق منبع» when its own words are
 * found in the text the *server* extracted from the document the teacher
 * uploaded.
 *
 * The trust boundary these tests pin: a CMQ package carries the questions and
 * the page text it claims they came from in the same ZIP, so a fabricated
 * package can fabricate both. Nothing inside the package — provenance, a
 * confidence score, a page number, or `manifest.source.pages` — can verify a
 * question; only the extraction bound to the uploaded file's SHA-256 can. When
 * that extraction is missing, mismatched, incomplete or unreadable, nothing is
 * verified and the question stays for the teacher.
 *
 * Approval itself is a different, deliberately narrower gate: a question is
 * approvable when (a) every mandatory field is present — grade, subject,
 * chapter/topic, difficulty, a supported type, text, a usable score and the
 * type's own answer/options — and (b) the teacher explicitly approves it. No
 * source document, PDF, extracted text or match verdict takes part in that
 * decision any more; the grounding verdict stays on the record, but it no
 * longer blocks approval. What the approval gate still refuses is a question
 * that is not whole.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const Q = CM.CMQ;
const R = CM.CMQReview;
const S = CM.cmqSource;

// The text the *server* extracted from the uploaded PDF. This is the only
// evidence a question can be verified against.
const SERVER_PAGES = [
  { page: 1, text: 'فصل دوم: جمع و تفریق. در این فصل جمع عددهای طبیعی را تمرین می‌کنیم.' },
  { page: 2, text: 'حاصل ۲+۲ برابر ۴ است. تمرین ۱: حاصل ۲+۲ چند است؟ گزینه‌ها: ۳، ۴، ۵.' }
];

// The SHA-256 of the uploaded bytes. Every evidence row names it.
const FILE_HASH = 'a'.repeat(64);

/** The extraction the server reports for the uploaded document. */
function trustedSource(overrides) {
  return Object.assign({
    documentId: 'doc-0001',
    fileHash: FILE_HASH,
    fileName: 'jozve.pdf',
    extractionStatus: 'complete',
    pageCount: 4,
    pages: SERVER_PAGES,
    emptyPages: []
  }, overrides || {});
}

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
      language: 'fa'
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

/**
 * A question that carries every mandatory field the approval gate requires, so
 * nothing about the question itself is missing and only the teacher's own
 * decision is left. The grade is filled in at review time from the manifest,
 * exactly as the review session does.
 */
function complete(overrides) {
  return grounded(Object.assign({ chapter: 'فصل دوم: جمع و تفریق' }, overrides || {}));
}

function buildPackage(questions, manifestOverrides) {
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest(Object.assign({ questionCount: questions.length }, manifestOverrides || {})))),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: questions }))
  ]);
}

async function validate(buffer, source) {
  return Q.validatePackage(buffer, { source: source === undefined ? trustedSource() : source });
}

test('one out-of-source question is rejected alone and the rest stay importable', async () => {
  setup();
  const result = await validate(buildPackage([
    complete(),
    complete({
      id: 'q-002',
      number: '2',
      text: 'پایتخت استرالیا کدام شهر است؟',
      options: [{ id: 'a', text: 'کانبرا' }, { id: 'b', text: 'سیدنی' }],
      answer: { value: 'a', provenance: 'unknown' },
      score: null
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
  assert.equal(content.sourceFileHash, FILE_HASH, 'the report names the file the evidence came from');
  assert.equal(content.rejectedQuestions.length, 1);
  assert.equal(content.rejectedQuestions[0].number, '2', 'the report names the rejected question number');
  assert.match(content.rejectedQuestions[0].reasons.join(' '), /منبع|مستند/, 'the report states the reason');

  // Review: the refusal is per-question and names the field it is about. The
  // second question has no usable score, so it is not whole and the teacher
  // can not approve it — while the complete first question is approved and
  // imported, and nothing is removed silently.
  const session = R.create(result);
  assert.equal(R.summarize(session).incomplete, 1);
  assert.equal(R.summarize(session).complete, 1);
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  const refused = R.approve(session, 'q-2', 'h2');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['points']);
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);
  assert.equal(R.summarize(session).importable, 1);
});

test('a fabricated question and its fabricated source.pages are never verified', async () => {
  setup();
  // The attack this whole design exists for: the package invents a question and
  // brings its own «evidence» page for it in the same ZIP. Both are consistent
  // with each other and with nothing else.
  const invented = 'پایتخت استرالیا کانبرا است و در سال ۱۹۱۳ بنیان گذاشته شد.';
  const result = await validate(buildPackage([
    grounded({
      id: 'q-010',
      number: '10',
      text: invented,
      options: [{ id: 'a', text: 'کانبرا' }, { id: 'b', text: 'سیدنی' }],
      answer: { value: 'a', provenance: 'explicit' },
      page: 2,
      confidence: { overall: 0.99, text: 0.99, options: 0.99, answer: 0.99, score: 0.99 }
    })
  ], {
    source: {
      fileName: 'jozve.pdf',
      pageCount: 4,
      subject: 'ریاضی',
      grade: 'ششم',
      pages: [{ page: 2, text: invented }]
    }
  }));

  assert.equal(result.ok, true);
  // The package's own page text is ignored, and the warning says so.
  assert.ok(result.warnings.some((row) => row.code === 'SOURCE_TEXT_IGNORED'));
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'rejected', 'self-consistent evidence inside the ZIP proves nothing');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_TEXT_NOT_IN_SOURCE'));
  assert.equal(draft.content.evidence.text.state, 'missing');
  assert.equal(draft.content.evidence.fileHash, FILE_HASH, 'the evidence names the uploaded file, not the package');
  assert.equal(result.stats.content.verified, 0);
  assert.equal(result.stats.content.sourcePages, 2, 'the real extraction was available and was compared');
});

test('an invented option keeps the question out of «verified» even when the text is in the source', async () => {
  setup();
  const result = await validate(buildPackage([
    complete({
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
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_OPTION_NOT_IN_SOURCE'));
  assert.equal(draft.content.evidence.text.state, 'matched', 'the question text itself was found');
  assert.equal(draft.content.evidence.options[2].state, 'missing', 'the invented option has no evidence');
  assert.equal(draft.content.evidence.options[1].state, 'matched');

  // The grounding doubt stays on the record, but it no longer gates approval:
  // a complete question is the teacher's decision, so it is approved and
  // imported even though one option was not found in the document.
  const session = R.create(result);
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);

  // What the server still refuses is a question that is not whole: an option
  // question with a single option has no usable distractor, so it can not be
  // approved, with or without a source document.
  const thin = await validate(buildPackage([
    complete({
      id: 'q-012',
      number: '12',
      options: [{ id: 'a', text: '۴' }],
      answer: { value: 'a', provenance: 'explicit' }
    })
  ]));
  const thinSession = R.create(thin);
  const refused = R.approve(thinSession, 'q-1', 'h1');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['options']);
  assert.deepEqual(R.payloads(thinSession), [], 'nothing is imported from an incomplete question');
});

test('without a server-side extraction nothing is verified, even when the package carries page text', async () => {
  setup();
  const bytes = buildPackage([grounded(), grounded({ id: 'q-002', number: '2', page: 3 })], {
    source: {
      fileName: 'jozve.pdf',
      pageCount: 4,
      subject: 'ریاضی',
      grade: 'ششم',
      language: 'fa',
      pages: SERVER_PAGES
    }
  });
  const result = await validate(bytes, null);
  assert.equal(result.ok, true);
  result.questions.forEach((draft) => {
    assert.equal(draft.content.verdict, 'needs_review');
    assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_SOURCE_UNVERIFIED'));
  });
  assert.equal(result.stats.content.verified, 0);
  assert.equal(result.stats.content.sourcePages, 0);
});

test('the page and excerpt behind a verdict are kept, bound to the uploaded file', async () => {
  setup();
  const result = await validate(buildPackage([grounded()]));
  const evidence = result.questions[0].content.evidence;
  assert.equal(evidence.sourcePages, 2);
  assert.equal(evidence.documentId, 'doc-0001');
  assert.equal(evidence.fileHash, FILE_HASH, 'every verdict names the hash of the uploaded bytes');
  assert.equal(evidence.extractionStatus, 'complete');
  assert.equal(evidence.text.state, 'matched');
  assert.equal(evidence.text.page, 2);
  assert.ok(evidence.text.excerpt.length > 0, 'the supporting excerpt is kept');
  const page = SERVER_PAGES.find((row) => row.page === 2).text;
  assert.ok(
    S.canonical(page).indexOf(S.canonical(evidence.text.excerpt)) >= 0,
    'the excerpt is a real passage of the extracted page, not a summary'
  );
  assert.match(evidence.text.excerpt, /۲\+۲/, 'the excerpt keeps the document\'s own wording and digits');
  assert.equal(evidence.answer.state, 'matched', 'the correct option carries its own evidence');
  assert.equal(evidence.options.length, 3);
  evidence.options.forEach((row) => assert.equal(row.state, 'matched'));
});

test('a source-file hash mismatch keeps every question in review', async () => {
  setup();
  // The package says it was built from a different file than the one uploaded.
  const result = await validate(
    buildPackage([grounded()], {
      source: { fileName: 'jozve.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', sha256: 'b'.repeat(64) }
    }),
    trustedSource()
  );
  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_SOURCE_HASH_MISMATCH'));
  assert.equal(result.stats.content.verified, 0);
});

test('a matching claimed hash still verifies, so the check is not a blanket refusal', async () => {
  setup();
  const result = await validate(
    buildPackage([grounded()], {
      source: { fileName: 'jozve.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', sha256: FILE_HASH }
    }),
    trustedSource()
  );
  assert.equal(result.questions[0].content.verdict, 'verified');
});

test('a document without a hash grounds nothing', async () => {
  setup();
  const result = await validate(buildPackage([grounded()]), trustedSource({ fileHash: null }));
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_SOURCE_HASH_MISSING'));
});

test('an incomplete extraction never verifies a question, and names the pages it could not read', async () => {
  setup();
  const result = await validate(
    buildPackage([grounded()]),
    trustedSource({ extractionStatus: 'partial', emptyPages: [3, 4] })
  );
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  const reason = draft.content.reasons.find((row) => row.code === 'CONTENT_SOURCE_EXTRACTION_INCOMPLETE');
  assert.ok(reason, 'the incomplete extraction is reported');
  assert.match(reason.message, /۳/, 'the unreadable pages are named');
  assert.equal(result.stats.content.verified, 0);
});

test('a scanned image-only document grounds nothing', async () => {
  setup();
  const result = await validate(
    buildPackage([grounded()]),
    trustedSource({ extractionStatus: 'none', pages: [], emptyPages: [1, 2, 3, 4] })
  );
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_SOURCE_EXTRACTION_INCOMPLETE'));
});

test('an unreadable document type grounds nothing', async () => {
  setup();
  const result = await validate(
    buildPackage([grounded()]),
    trustedSource({ extractionStatus: 'unsupported', pages: [], pageCount: 0 })
  );
  assert.equal(result.questions[0].content.verdict, 'needs_review');
});

test('altered page text breaks the match: only the real extraction counts', async () => {
  setup();
  // The same question, checked against an extraction whose page 2 no longer
  // contains it — a document edited after the package was made.
  const altered = [
    { page: 1, text: SERVER_PAGES[0].text },
    { page: 2, text: 'در این صفحه دربارهٔ آب و هوا و گیاهان صحبت شده است.' }
  ];
  const result = await validate(buildPackage([grounded()]), trustedSource({ pages: altered }));
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'rejected');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_TEXT_NOT_IN_SOURCE'));
  assert.equal(result.stats.content.verified, 0);
});

test('a question whose page carries no extracted text stays in review, never verified', async () => {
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

test('a claimed page outside the document is a false claim and rejects that question only', async () => {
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
    complete(),
    complete({ id: 'q-002', number: '2', text: 'سؤال بی‌منبع', answer: { value: null, provenance: 'unknown' } })
  ]));
  const session = R.create(result);
  assert.equal(session.items[1].draft.content.verdict, 'rejected');
  // Without an answer the question is not whole: the refusal names the field
  // itself, it does not blame the document.
  const refused = R.approve(session, 'q-2', 'h2');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['answer']);
  // The teacher replaces the invented text with the real sentence and the right
  // option. The edit is not compared with any document: the approval rests on the
  // teacher's decision about a complete question, so the rejection is cleared for
  // that question only and nothing is re-read to prove it.
  R.update(session, 'q-2', { text: 'حاصل ۲+۲ چند است؟', correct: 1 });
  assert.notEqual(session.items[1].draft.content.verdict, 'rejected');
  assert.notEqual(session.items[1].draft.content.verdict, 'verified', 'no document is re-read on an edit');
  assert.equal(session.items[0].draft.content.verdict, 'verified', 'the other question is untouched');
  assert.equal(R.approve(session, 'q-2', 'h2').approved, true);
});

test('an edit can not borrow the package page text when the session has no extraction', async () => {
  setup();
  const result = await validate(buildPackage([grounded({ text: 'سؤال بی‌منبع' })]), null);
  const session = R.create(result);
  assert.equal(session.items[0].draft.content.verdict, 'needs_review');
  R.update(session, 'q-1', { text: 'حاصل ۲+۲ چند است؟' });
  assert.equal(session.items[0].draft.content.verdict, 'needs_review', 'still nothing to ground against');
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

// ---------------------------------------------------------------- page doubts
//
// A page number is the extractor's own reading of the file. When the question's
// words *are* in the uploaded document but on a different page than the package
// recorded, nothing about the content is missing — only the attribution is
// wrong — so that doubt is the teacher's to settle. Content that is nowhere in
// the document is a different fact entirely, and no approval can settle it.

test('a question the file contains on another page is the extractor’s uncertainty, not missing content', async () => {
  setup();
  // The question really sits on page 2 of the extracted document; the package
  // recorded page 1.
  const result = await validate(buildPackage([complete({ page: 1 })]));
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  const codes = draft.content.reasons.map((row) => row.code);
  assert.deepEqual(codes, ['CONTENT_TEXT_ON_OTHER_PAGE'], 'the page is the only doubt');
  assert.equal(draft.content.evidence.text.page, 2, 'the evidence keeps the page the text was really found on');
  assert.match(String(draft.content.evidence.text.excerpt || ''), /۲\+۲|حاصل/, 'and the excerpt behind it');

  // The page attribution is the extractor's own uncertainty, so nothing about
  // the question itself is missing: the teacher's explicit approval settles it,
  // and the reasons stay on the record so the decision is visible afterwards.
  const session = R.create(result);
  assert.equal(Q.isTeacherApprovable(session.items[0].draft), true, 'the question itself is complete');
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  assert.equal(R.summarize(session).importable, 1);
  assert.deepEqual(
    session.items[0].draft.content.reasons.map((row) => row.code),
    ['CONTENT_TEXT_ON_OTHER_PAGE'],
    'the doubt is still shown after the approval'
  );
});

test('a complete question out of the document is approvable; an incomplete one is not', async () => {
  setup();
  const result = await validate(buildPackage([
    // The question's words are nowhere in the uploaded document: the grounding
    // report says so, and keeps saying so on the record.
    complete({ text: 'پایتخت استرالیا کانبرا است و در سال ۱۹۱۳ بنیان گذاشته شد.' }),
    // A page the document does not have is a false claim about the source, not a
    // page doubt.
    complete({ id: 'q-002', number: '2', page: 9, score: null })
  ]));
  const [invented, outOfRange] = result.questions;
  assert.equal(invented.content.verdict, 'rejected');
  assert.ok(invented.content.reasons.some((row) => row.code === 'CONTENT_TEXT_NOT_IN_SOURCE'));
  assert.equal(Q.canApproveContent(invented.content), false, 'the grounding verdict refuses both');
  assert.equal(outOfRange.content.verdict, 'rejected');
  assert.equal(Q.canApproveContent(outOfRange.content), false, 'a page beyond the file is refused too');

  // Approval is no longer the document's decision: a complete question is
  // approvable even when nothing in it was found in the source. What still
  // blocks an approval is a missing mandatory field — the second question has
  // no usable score, so the teacher can not approve it.
  const session = R.create(result);
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true, 'approval is the teacher\'s own decision');
  const refused = R.approve(session, 'q-2', 'h2');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['points']);
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);
  assert.equal(R.summarize(session).importable, 1);
});

test('a question whose page the extractor could not record stays approvable', async () => {
  setup();
  const result = await validate(buildPackage([complete({ page: null })]));
  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'needs_review');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_NO_LOCATION'));
  assert.equal(Q.canApproveContent(draft.content), true, 'the verdict carries nothing the teacher can not settle');
  const session = R.create(result);
  assert.equal(Q.isTeacherApprovable(session.items[0].draft), true, 'the question itself is complete');
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  assert.equal(R.summarize(session).importable, 1);
});

test('a package-level failure stays separate from per-question content verdicts', async () => {
  setup();
  const result = await validate(buildPackage([grounded()], {
    integrity: { algorithm: 'sha256', questionsSha256: 'f'.repeat(64) }
  }));
  // The archive is refused as a whole (its own integrity check failed), and that
  // failure is never rewritten as a content verdict about an individual
  // question: the question itself is not blamed for a broken archive.
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((row) => row.code === 'INTEGRITY_MISMATCH'));
  assert.equal(result.stats.content.total, 1);
  assert.equal(result.stats.content.rejected, 0);
  assert.equal(result.questions[0].content.verdict, 'verified');
});

/**
 * A grouped true/false question states several claims at once. Its instruction
 * line proves nothing about them, so each statement is grounded on its own and
 * the answer evidence is the statements' evidence — never the instruction.
 */
function grouped(overrides) {
  return complete(Object.assign({
    id: 'q-020',
    number: '20',
    type: 'true_false',
    text: 'تمرین ۱: حاصل ۲+۲ چند است؟',
    options: [],
    answer: { value: null, provenance: 'explicit' },
    score: 1,
    page: 2,
    statements: [
      { id: 's-1', text: 'حاصل ۲+۲ برابر ۴ است.', answer: true, score: 0.5 },
      { id: 's-2', text: 'پایتخت استرالیا کانبرا است.', answer: false, score: 0.5 }
    ]
  }, overrides || {}));
}

test('every statement of a grouped true/false question is grounded on its own', async () => {
  setup();
  const result = await validate(buildPackage([grouped()]));
  assert.equal(result.ok, true);

  const draft = result.questions[0];
  const evidence = draft.content.evidence;
  assert.equal(evidence.statements.length, 2, 'one evidence row per statement');
  assert.deepEqual(evidence.statements.map((row) => row.state), ['matched', 'missing']);
  assert.equal(evidence.statements[1].text, 'پایتخت استرالیا کانبرا است.');
  assert.ok(draft.content.reasons.some((row) => row.code === 'CONTENT_STATEMENT_NOT_IN_SOURCE'));
  assert.equal(draft.content.verdict, 'rejected', 'an invented statement is not extracted content');
  assert.equal(evidence.answer.state, 'missing', 'the answer evidence is the first statement that did not match');
  assert.equal(Q.canApproveContent(draft.content), false);
});

test('a grouped question whose statements are all in the source is verified', async () => {
  setup();
  const result = await validate(buildPackage([grouped({
    text: 'فصل دوم: جمع و تفریق.',
    page: 1,
    statements: [
      { id: 's-1', text: 'فصل دوم: جمع و تفریق.', answer: true, score: 0.5 },
      { id: 's-2', text: 'در این فصل جمع عددهای طبیعی را تمرین می‌کنیم.', answer: true, score: 0.5 }
    ]
  })]));

  const draft = result.questions[0];
  assert.equal(draft.content.verdict, 'verified');
  assert.deepEqual(draft.content.evidence.statements.map((row) => row.state), ['matched', 'matched']);
  assert.equal(draft.content.evidence.answer.state, 'matched');
  assert.equal(
    draft.content.reasons.some((row) => String(row.code).indexOf('CONTENT_STATEMENT') === 0),
    false,
    'a grounded statement raises no statement reason'
  );
});
