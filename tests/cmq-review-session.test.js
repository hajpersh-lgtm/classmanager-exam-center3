'use strict';
/*
 * Server-mode CMQ review session (R3): the rules behind the per-question review
 * screen. Validation success is not approval, an edit always withdraws the
 * approval, an invalid draft can never be approved, reordering only changes the
 * final import order, and the importable set is exactly the approved, not
 * excluded, still-valid questions in the teacher's order.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

const R = CM.CMQReview;
const Q = CM.CMQ;

/**
 * A validated package together with the document the server extracted from the
 * uploaded file.
 *
 * Approval no longer depends on that document: a draft still arrives with the
 * package's content verdict, but the verdict is package metadata — only a
 * missing mandatory field or the teacher's own decision blocks an approval, and
 * an edit in review is never compared with that page. The fixture builds one
 * page that contains the questions it is asked about (plus a small shared
 * vocabulary), which is what a real uploaded file would look like.
 */
function reportOf(questions, extraText) {
  const rows = questions || [];
  const pageText = rows
    .map((q) => [q.text || ''].concat(Array.isArray(q.options) ? q.options : []).join(' '))
    .concat(extraText == null ? ['الف ب ج د ۳ ۴ ۵'] : [extraText])
    .join(' ');
  const sourceDescriptor = {
    documentId: 'doc-1',
    fileHash: 'b'.repeat(64),
    extractionStatus: 'complete',
    pageCount: 1,
    pages: [{ page: 1, text: pageText }]
  };
  return {
    ok: true,
    packageHash: 'a'.repeat(64),
    manifest: { source: { fileName: 'riazi.pdf', grade: 'ششم' }, extraction: { provider: 'test', model: 'test' } },
    source: sourceDescriptor,
    questions: rows.map((q) => {
      const draft = Object.assign({ page: 1 }, q);
      // The verdict the validator would report for this document. A test may
      // still override it to model a question the document does not settle.
      const content = Q.evaluateContent(draft, { pageCount: 1, source: sourceDescriptor, claimedHash: null });
      draft.content = (q && q.content) || content;
      return draft;
    })
  };
}

function mcq(overrides) {
  return Object.assign(
    {
      cmqId: 'q-1',
      type: 'mcq',
      text: 'حاصل ۲+۲ چند است؟',
      options: ['۳', '۴', '۵'],
      correct: 1,
      points: 2,
      scoreState: 'pdf',
      subject: 'ریاضی',
      topic: 'جمع',
      difficulty: 'آسان',
      formulas: ['2 + 2 = 4'],
      provenance: 'explicit',
      confidence: { overall: 0.94, text: 0.95, options: 0.93, answer: 0.92, score: 0.9 },
      warnings: [],
      extractorWarnings: []
    },
    overrides || {}
  );
}

test('review session — nothing is approved when the package is only validated', () => {
  setup();
  const session = R.create(reportOf([mcq(), mcq({ cmqId: 'q-2', text: 'سؤال دوم' })]));
  const counts = R.summarize(session);
  assert.equal(counts.total, 2);
  assert.equal(counts.high, 2, 'both questions are technically clean');
  assert.equal(counts.approved, 0, 'technical validity is not teacher approval');
  assert.equal(counts.importable, 0);
  assert.deepEqual(R.importable(session), []);
  assert.deepEqual(R.payloads(session), [], 'a validated package alone transfers nothing');
  assert.equal(session.items[0].draft.grade, 'ششم', 'the manifest grade is the review starting value');
});

test('review session — conversion mode cannot approve or import essay or non-gradable drafts', () => {
  setup();
  const session = R.create(
    reportOf([
      mcq({ cmqId: 'q-auto' }),
      mcq({ cmqId: 'q-essay', type: 'essay', options: [], correct: null }),
      mcq({ cmqId: 'q-bad', type: 'unsupported', options: [], correct: null })
    ]),
    { autoGradeOnly: true }
  );
  assert.equal(session.autoGradeOnly, true);
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  assert.deepEqual(R.approve(session, 'q-2', 'h2'), { approved: false, reason: 'auto_grade_required' });
  // An unsupported type is not a question this app can grade or even store: it
  // is missing the mandatory type field, so the completeness rule refuses it
  // with the field named, before the conversion gate is even reached.
  const unsupported = R.approve(session, 'q-3', 'h3');
  assert.equal(unsupported.approved, false);
  assert.equal(unsupported.reason, 'incomplete');
  assert.deepEqual(unsupported.missing.map((row) => row.field), ['type']);
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);

  R.update(session, 'q-1', { type: 'essay' });
  assert.deepEqual(R.approve(session, 'q-1', 'h4'), { approved: false, reason: 'auto_grade_required' });
  assert.deepEqual(R.payloads(session), [], 'an edit cannot bypass the conversion-only import gate');
});

test('review session — conversion mode rejects unknown answer provenance but accepts teacher confirmation', () => {
  setup();
  const unknown = R.create(reportOf([mcq({ provenance: 'unknown' })]), { autoGradeOnly: true });
  // The content is in the file, so the approval itself would be allowed; it is
  // the conversion-only session that refuses an unsourced answer.
  assert.deepEqual(R.approve(unknown, 'q-1', 'h-unknown'), { approved: false, reason: 'auto_grade_required' });
  assert.deepEqual(R.payloads(unknown), [], 'an answer with unknown origin never reaches import');

  // Outside conversion mode the teacher's own explicit approval is what settles
  // an answer the extractor only inferred: the content was found in the file,
  // and the reason stays on the record for the review screen.
  const ordinary = R.create(reportOf([mcq({ provenance: 'inferred' })]));
  assert.deepEqual(R.approve(ordinary, 'q-1', 'h-inferred'), { approved: true, reason: null });
  assert.equal(R.payloads(ordinary).length, 1, 'a grounded question with an inferred answer is importable');

  const unverifiedClaim = R.create(reportOf([mcq({ provenance: 'teacher_confirmed' })]), { autoGradeOnly: true });
  assert.deepEqual(R.approve(unverifiedClaim, 'q-1', 'h-claim'), { approved: false, reason: 'auto_grade_required' },
    'a package cannot claim that a teacher confirmed its answer');

  // A rewritten key is a claim until the teacher confirms the key itself: the
  // server records that as a signed answer confirmation, and the session only
  // knows it happened once the confirmation route answered.
  const edited = R.create(reportOf([mcq({ provenance: 'teacher_confirmed', edited: true })]), { autoGradeOnly: true });
  assert.deepEqual(R.approve(edited, 'q-1', 'h-edited'), { approved: false, reason: 'auto_grade_required' },
    'an edit alone does not confirm the answer');

  const confirmed = R.create(
    reportOf([mcq({ provenance: 'teacher_confirmed', edited: true, answerConfirmed: true })]),
    { autoGradeOnly: true }
  );
  assert.deepEqual(R.approve(confirmed, 'q-1', 'h-confirmed'), { approved: true, reason: null });
  assert.equal(R.payloads(confirmed).length, 1, 'a teacher-confirmed answer is eligible once it is confirmed');

  // Confirming the key is its own action, and a later edit clears it: the
  // confirmation belonged to the key that existed then.
  assert.equal(confirmed.items[0].draft.answerConfirmed, true);
  R.update(confirmed, 'q-1', { correct: 0 });
  assert.equal(confirmed.items[0].draft.answerConfirmed, false, 'an edit withdraws the answer confirmation');
  assert.deepEqual(R.approve(confirmed, 'q-1', 'h-after-edit'), { approved: false, reason: 'auto_grade_required' });
  R.confirmAnswer(confirmed, 'q-1');
  assert.deepEqual(R.approve(confirmed, 'q-1', 'h-reconfirmed'), { approved: true, reason: null });
});

test('review session — an explicit approval makes exactly that question importable', () => {
  setup();
  const session = R.create(reportOf([mcq(), mcq({ cmqId: 'q-2', text: 'سؤال دوم' })]));
  const result = R.approve(session, 'q-1', 'hash-1');
  assert.deepEqual(result, { approved: true, reason: null });
  const counts = R.summarize(session);
  assert.equal(counts.approved, 1);
  assert.equal(counts.importable, 1);
  const payloads = R.payloads(session);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].draftKey, 'q-1');
  assert.equal(payloads[0].question.text, 'حاصل ۲+۲ چند است؟');
  assert.equal(payloads[0].question.correct, 1);
  assert.deepEqual(payloads[0].question.formulas, ['2 + 2 = 4'], 'formulas travel with the approved question');
  assert.equal(payloads[0].question.grade, 'ششم');
});

test('review session — editing a question withdraws its approval', () => {
  setup();
  const session = R.create(reportOf([mcq()]));
  R.approve(session, 'q-1', 'hash-1');
  assert.equal(R.summarize(session).importable, 1);

  const item = R.update(session, 'q-1', { text: 'متن اصلاح‌شده' });
  assert.equal(item.draft.text, 'متن اصلاح‌شده');
  assert.equal(item.approved, false, 'the approval belonged to the previous content');
  assert.equal(item.approvalHash, null);
  assert.equal(R.summarize(session).importable, 0, 'an edited question needs a new review and approval');
  assert.deepEqual(R.payloads(session), []);
});

test('review session — an invalid question can not be approved', () => {
  setup();
  const session = R.create(reportOf([mcq({ options: ['تنها یک گزینه'], correct: 0 })]));
  assert.equal(session.items[0].draft.status, 'invalid');
  // What blocks the approval is the missing mandatory field, and the refusal
  // names that field for the review screen.
  const result = R.approve(session, 'q-1', 'hash-1');
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'incomplete');
  assert.deepEqual(result.missing.map((row) => row.field), ['options']);
  assert.equal(R.summarize(session).importable, 0);

  // Fixing the blocking problem with options the document really contains makes
  // it approvable, and only then.
  R.update(session, 'q-1', { options: ['۳', '۴'], correct: 0 });
  assert.equal(session.items[0].draft.status !== 'invalid', true);
  assert.notEqual(session.items[0].draft.content.verdict, 'verified', 'no document is re-read when the teacher fixes a question');
  assert.equal(R.approve(session, 'q-1', 'hash-2').approved, true);

  // A complete draft that is invalid for another reason — an error warning on
  // the question itself — is refused as invalid, not as incomplete.
  const broken = R.create(reportOf([mcq({ warnings: [{ severity: 'error', message: 'ساختار سؤال خراب است.' }] })]));
  assert.equal(broken.items[0].draft.status, 'invalid');
  const invalid = R.approve(broken, 'q-1', 'hash-3');
  assert.equal(invalid.approved, false);
  assert.equal(invalid.reason, 'invalid');
  assert.equal(R.summarize(broken).importable, 0);
});

test('review session — a question missing a mandatory field can not be approved', () => {
  setup();
  const session = R.create(
    reportOf([
      mcq({ cmqId: 'q-1', text: 'کامل' }),
      mcq({ cmqId: 'q-2', text: 'بی‌بارم', points: 0 }),
      mcq({ cmqId: 'q-3', text: 'بی‌مبحث', topic: '' }),
      mcq({ cmqId: 'q-4', text: 'بی‌پاسخ', correct: 9 })
    ])
  );
  // No source document is involved in an approval: what blocks it is a missing
  // mandatory field, and the refusal names exactly that field.
  const refused = R.approve(session, 'q-2', 'h2');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['points']);
  assert.deepEqual(R.approve(session, 'q-3', 'h3').missing.map((row) => row.field), ['chapter']);
  assert.deepEqual(R.approve(session, 'q-4', 'h4').missing.map((row) => row.field), ['answer']);

  const counts = R.summarize(session);
  assert.equal(counts.incomplete, 3, 'the three unfinished questions stay unapproved');
  assert.equal(counts.approved, 0);
  assert.equal(counts.importable, 0);

  // Content verdicts no longer decide anything: a complete question is the
  // teacher's to approve, even one the extractor could not settle against the
  // document. The verdict stays on the draft as package metadata only.
  const unsettled = R.create(
    reportOf([
      mcq({
        cmqId: 'q-1',
        content: {
          verdict: 'needs_review',
          reasons: [{ code: 'CONTENT_OPTION_NOT_IN_SOURCE', message: 'گزینه در منبع پیدا نشد.', severity: 'warn' }]
        }
      }),
      mcq({ cmqId: 'q-2', content: { verdict: 'rejected', reasons: [] } })
    ])
  );
  assert.deepEqual(R.approve(unsettled, 'q-1', 'h1'), { approved: true, reason: null });
  assert.deepEqual(R.approve(unsettled, 'q-2', 'h2'), { approved: true, reason: null });
  assert.deepEqual(
    R.payloads(unsettled).map((row) => row.draftKey),
    ['q-1', 'q-2'],
    'the teacher, not the document, decides what is importable'
  );
});

test('review session — excluding a question withdraws approval and removes it from the import', () => {
  setup();
  const session = R.create(reportOf([mcq(), mcq({ cmqId: 'q-2', text: 'سؤال دوم' })]));
  R.approve(session, 'q-1', 'hash-1');
  R.approve(session, 'q-2', 'hash-2');
  R.exclude(session, 'q-2', true);
  const counts = R.summarize(session);
  assert.equal(counts.excluded, 1);
  assert.equal(counts.approved, 1);
  assert.equal(counts.importable, 1);
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);
  // An excluded question can not be approved either.
  assert.deepEqual(R.approve(session, 'q-2', 'hash-3'), { approved: false, reason: 'excluded' });

  R.exclude(session, 'q-2', false);
  assert.equal(R.approve(session, 'q-2', 'hash-4').approved, true, 'restoring it allows a fresh approval');
});

test('review session — reordering keeps approvals and sets the final import order', () => {
  setup();
  const session = R.create(
    reportOf([
      mcq({ cmqId: 'q-1', text: 'اول' }),
      mcq({ cmqId: 'q-2', text: 'دوم' }),
      mcq({ cmqId: 'q-3', text: 'سوم' })
    ])
  );
  R.approve(session, 'q-1', 'h1');
  R.approve(session, 'q-2', 'h2');
  R.approve(session, 'q-3', 'h3');

  assert.deepEqual(R.move(session, 'q-3', -1), { moved: true, order: 1 });
  assert.deepEqual(R.move(session, 'q-3', -1), { moved: true, order: 0 });
  assert.equal(R.move(session, 'q-3', -1).moved, false, 'the first item can not move up');
  assert.equal(R.summarize(session).approved, 3, 'reordering never approves or revokes anything');
  assert.deepEqual(
    R.payloads(session).map((row) => row.question.text),
    ['سوم', 'اول', 'دوم'],
    'the import order is the teacher order'
  );
});

test('review session — the import contains only approved, valid, not-excluded questions', () => {
  setup();
  const session = R.create(
    reportOf([
      mcq({ cmqId: 'q-1', text: 'تأییدشده' }),
      mcq({ cmqId: 'q-2', text: 'تأییدنشده' }),
      mcq({ cmqId: 'q-3', text: 'ناقص', options: ['یک'], correct: 0 }),
      mcq({ cmqId: 'q-4', text: 'کنارگذاشته' })
    ])
  );
  R.approve(session, 'q-1', 'h1');
  R.approve(session, 'q-4', 'h4');
  R.exclude(session, 'q-4', true);

  const payloads = R.payloads(session);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].draftKey, 'q-1');

  R.markImported(session, ['q-1']);
  assert.equal(R.summarize(session).imported, 1);
  assert.equal(R.summarize(session).importable, 0, 'an imported question is not sent twice');
});

test('review session — a teacher-corrected grade is the grade that is imported', () => {
  setup();
  const session = R.create(reportOf([mcq()]));
  R.update(session, 'q-1', { grade: 'هفتم' });
  R.approve(session, 'q-1', 'h1');
  assert.equal(R.payloads(session)[0].question.grade, 'هفتم');
});

test('review session — changing a score the package stated is the teacher’s edit and drops the approval', () => {
  setup();
  const session = R.create(reportOf([mcq()]));
  assert.equal(session.items[0].draft.scoreState, 'pdf', 'the package stated this score');
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);

  const item = R.update(session, 'q-1', { points: 3 });
  assert.equal(item.draft.points, 3);
  assert.equal(item.draft.scoreState, 'teacher', 'the package no longer owns the score');
  assert.equal(item.approved, false, 'the approval belonged to the previous content');
  assert.equal(R.approve(session, 'q-1', 'h2').approved, true, 'the corrected question can be approved again');
});

test('review session — the server’s approval list and content hash are the authority', () => {
  setup();
  const session = R.create(reportOf([mcq({ text: 'سؤال یک' }), mcq({ text: 'سؤال دو' })]));
  R.approve(session, 'q-1', 'local-hash');
  assert.equal(session.items[0].approved, true);

  // The server still holds the first approval — with its own hash — and has no
  // row for the second question, so the local session is corrected to exactly
  // that after the save.
  const result = R.reconcile(session, [{ draftKey: 'q-1', contentHash: 'server-hash' }]);
  assert.deepEqual(result.changed, ['q-1'], 'only the row whose hash moved is reported');
  assert.equal(session.items[0].approved, true, 'the approval the server holds is kept');
  assert.equal(session.items[0].approvalHash, 'server-hash', 'the hash is the server’s, not the local one');
  assert.equal(session.items[1].approved, false, 'a draft with no server row is not approved');
  assert.deepEqual(R.importable(session).map((item) => item.key), ['q-1'], 'only the server-approved draft is importable');
});

test('review session — a local approval the server does not hold is dropped', () => {
  setup();
  const session = R.create(reportOf([mcq({ text: 'سؤال یک' })]));
  R.approve(session, 'q-1', 'local-hash');
  const result = R.reconcile(session, []);
  assert.deepEqual(result.changed, ['q-1'], 'the dropped approval is reported');
  assert.equal(session.items[0].approved, false, 'an approval the server never stored cannot survive');
  assert.equal(session.items[0].approvalHash, null);
  assert.equal(R.importable(session).length, 0, 'nothing is imported on a local-only approval');
});

test('review session — reconcile never approves an excluded or an imported draft', () => {
  setup();
  const session = R.create(reportOf([mcq({ text: 'سؤال یک' }), mcq({ text: 'سؤال دو' })]));
  R.exclude(session, 'q-1', true);
  R.markImported(session, ['q-2']);
  R.reconcile(session, [
    { draftKey: 'q-1', contentHash: 'h1' },
    { draftKey: 'q-2', contentHash: 'h2' }
  ]);
  assert.equal(session.items[0].approved, false, 'an excluded draft stays out of the import');
  assert.equal(session.items[1].approved, false, 'an imported draft is not approved again');
  assert.equal(R.importable(session).length, 0);
});
