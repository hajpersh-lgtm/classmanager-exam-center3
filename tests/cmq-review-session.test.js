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

function reportOf(questions) {
  return {
    ok: true,
    packageHash: 'a'.repeat(64),
    manifest: { source: { fileName: 'riazi.pdf', grade: 'ششم' }, extraction: { provider: 'test', model: 'test' } },
    questions: questions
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
  assert.deepEqual(R.approve(session, 'q-3', 'h3'), { approved: false, reason: 'invalid' });
  assert.deepEqual(R.payloads(session).map((row) => row.draftKey), ['q-1']);

  R.update(session, 'q-1', { type: 'essay' });
  assert.deepEqual(R.approve(session, 'q-1', 'h4'), { approved: false, reason: 'auto_grade_required' });
  assert.deepEqual(R.payloads(session), [], 'an edit cannot bypass the conversion-only import gate');
});

test('review session — conversion mode rejects unknown answer provenance but accepts teacher confirmation', () => {
  setup();
  const unknown = R.create(reportOf([mcq({ provenance: 'unknown' })]), { autoGradeOnly: true });
  assert.deepEqual(R.approve(unknown, 'q-1', 'h-unknown'), { approved: false, reason: 'auto_grade_required' });
  assert.deepEqual(R.payloads(unknown), [], 'an answer with unknown origin never reaches import');

  const unverifiedClaim = R.create(reportOf([mcq({ provenance: 'teacher_confirmed' })]), { autoGradeOnly: true });
  assert.deepEqual(R.approve(unverifiedClaim, 'q-1', 'h-claim'), { approved: false, reason: 'auto_grade_required' },
    'a package cannot claim that a teacher confirmed its answer');

  const confirmed = R.create(reportOf([mcq({ provenance: 'teacher_confirmed', edited: true })]), { autoGradeOnly: true });
  assert.deepEqual(R.approve(confirmed, 'q-1', 'h-confirmed'), { approved: true, reason: null });
  assert.equal(R.payloads(confirmed).length, 1, 'a teacher-confirmed answer is eligible only after a teacher edit');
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
  const result = R.approve(session, 'q-1', 'hash-1');
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'invalid');
  assert.equal(R.summarize(session).importable, 0);

  // Fixing the blocking problem makes it approvable, and only then.
  R.update(session, 'q-1', { options: ['الف', 'ب'], correct: 0 });
  assert.equal(session.items[0].draft.status !== 'invalid', true);
  assert.equal(R.approve(session, 'q-1', 'hash-2').approved, true);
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
