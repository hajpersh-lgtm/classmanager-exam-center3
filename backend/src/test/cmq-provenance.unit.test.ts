import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerChanged,
  carryCmqProvenance,
  confirmationSigningAvailable,
  mergeCmqProvenance,
  sanitizeCmqProvenance,
  signConfirmation,
  signContentApproval,
  verifyConfirmationSignature,
  verifyContentApprovalSignature,
  verifyRestoredCmqProvenance
} from '../modules/questions/cmq-provenance';
import { config, cmqConfirmationKeyProblem } from '../config';
import { carryContentApproval, cmqContentApproved } from '../modules/questions/cmq-source-verify';

// The confirmation signature needs a server-side key; the suite uses a fixed one.
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-provenance-unit-hmac-key-2026-0123456789';

/**
 * The CMQ provenance block is the only place a client can hand the server a
 * claim about where a question came from. These cases pin down the trust model:
 * an allow-list of keys, bounded values, a server-stamped import moment, and an
 * immutable record once it has been stored.
 */

const HASH = 'a'.repeat(64);

function complete(overrides: Record<string, any> = {}) {
  return {
    packageHash: HASH,
    sourceFile: 'physics-final.pdf',
    questionId: 'q-12',
    originalType: 'single_choice',
    page: 3,
    extraction: { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' },
    provenance: 'explicit',
    confidence: { overall: 0.91, text: 0.94, options: 0.9, answer: 0.88, score: 0.92, image: 0.7 },
    ...overrides
  };
}

test('a complete package record is kept with every source fact', () => {
  const block = sanitizeCmqProvenance(complete(), { importBatchId: 'batch-1', importedAt: '2026-01-02T03:04:05.000Z' });
  assert.ok(block);
  assert.equal(block.version, 1);
  assert.equal(block.packageHash, HASH);
  assert.equal(block.sourceFile, 'physics-final.pdf');
  assert.equal(block.questionId, 'q-12');
  assert.equal(block.originalType, 'single_choice');
  assert.equal(block.page, 3);
  assert.deepEqual(block.extraction, { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' });
  assert.equal(block.provenance, 'explicit');
  assert.equal(block.sourceProvenance, 'explicit');
  assert.equal(block.confirmation, null, 'an import confirms nothing by itself');
  assert.deepEqual(block.confidence, {
    overall: 0.91,
    text: 0.94,
    options: 0.9,
    answer: 0.88,
    score: 0.92,
    image: 0.7
  });
  assert.equal(block.importedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(block.importBatchId, 'batch-1');
});

test('a package that stated no confidence keeps its absence instead of a default', () => {
  const block = sanitizeCmqProvenance(complete({ confidence: undefined, provenance: 'unknown' }));
  assert.ok(block, 'the question identity alone is worth keeping');
  assert.equal(block.confidence, null, 'missing confidence is stored as null, never as 1');
  assert.equal(block.provenance, 'unknown', 'an unknown answer stays unknown');
});

test('an unrecognized provenance claim is recorded as unknown, not trusted', () => {
  const block = sanitizeCmqProvenance(complete({ provenance: 'certainly-correct' }));
  assert.ok(block);
  assert.equal(block.provenance, 'unknown');
});

test('confidence values are clamped into the unit interval and non-numbers are dropped', () => {
  const block = sanitizeCmqProvenance(complete({ confidence: { overall: 1.9, text: -0.4, answer: 'nonsense' } }));
  assert.ok(block && block.confidence);
  assert.equal(block.confidence.overall, 1);
  assert.equal(block.confidence.text, 0);
  assert.equal(block.confidence.answer, null);
  assert.equal(block.confidence.options, null);
});

test('a missing overall confidence is the minimum of what the package did state', () => {
  const block = sanitizeCmqProvenance(complete({ confidence: { text: 0.9, answer: 0.55, score: 0.8 } }));
  assert.ok(block && block.confidence);
  assert.equal(block.confidence.overall, 0.55, 'a derived overall can never inflate a weak field');
});

test('an oversized block is refused rather than truncated into a half-truth', () => {
  const block = sanitizeCmqProvenance(complete({ sourceFile: 'x'.repeat(5000) }));
  assert.equal(block, null);
});

test('a legacy package or a manual question carries no block at all', () => {
  assert.equal(sanitizeCmqProvenance(undefined), null);
  assert.equal(sanitizeCmqProvenance(null), null);
  assert.equal(sanitizeCmqProvenance({}), null, 'an empty object invents nothing');
  assert.equal(sanitizeCmqProvenance({ provenance: 'unknown' }), null, 'a bare unknown state is not a provenance record');
  assert.equal(sanitizeCmqProvenance('explicit'), null);
  assert.equal(sanitizeCmqProvenance([1, 2, 3]), null);
});

test('the server stamps the import moment and batch, ignoring client values', () => {
  const block = sanitizeCmqProvenance(
    complete({ importedAt: '1999-01-01T00:00:00.000Z', importBatchId: 'client-batch' }),
    { importBatchId: 'server-batch', importedAt: '2026-05-06T07:08:09.000Z' }
  );
  assert.ok(block);
  assert.equal(block.importedAt, '2026-05-06T07:08:09.000Z', 'a package cannot back-date its import');
  assert.equal(block.importBatchId, 'server-batch', 'the batch id is minted by the server');
});

test('client-supplied identity and unknown keys are never stored', () => {
  const block: any = sanitizeCmqProvenance(
    complete({ importedBy: 'user-123', workspaceId: 'ws-other', createdBy: 'someone', verified: true })
  );
  assert.ok(block);
  assert.equal(block.importedBy, undefined);
  assert.equal(block.workspaceId, undefined);
  assert.equal(block.createdBy, undefined);
  assert.equal(block.verified, undefined);
  assert.deepEqual(
    Object.keys(block).sort(),
    [
      'confidence',
      'confirmation',
      'extraction',
      'importBatchId',
      'importedAt',
      'originalType',
      'packageHash',
      'packageId',
      'page',
      'provenance',
      'questionId',
      // The server's own grounding verdict: the file hash and page text it
      // matched, stamped by the server, never by the client.
      'sourceEvidence',
      'sourceFile',
      'sourceProvenance',
      'version'
    ].sort()
  );
});

test('a package hash that is not a sha-256 digest is dropped', () => {
  assert.equal(sanitizeCmqProvenance(complete({ packageHash: 'not-a-hash' }))!.packageHash, null);
  assert.equal(sanitizeCmqProvenance(complete({ packageHash: 'B'.repeat(64) }))!.packageHash, 'b'.repeat(64));
});

test('a page number outside the allowed range is dropped', () => {
  assert.equal(sanitizeCmqProvenance(complete({ page: 0 }))!.page, null);
  assert.equal(sanitizeCmqProvenance(complete({ page: -3 }))!.page, null);
  assert.equal(sanitizeCmqProvenance(complete({ page: 2.5 }))!.page, null);
  assert.equal(sanitizeCmqProvenance(complete({ page: 10_000_000 }))!.page, null);
  assert.equal(sanitizeCmqProvenance(complete({ page: '4' }))!.page, 4);
});

test('editing a question can not rewrite the stored source facts', () => {
  const stored = sanitizeCmqProvenance(complete(), { importBatchId: 'batch-1', importedAt: '2026-01-02T03:04:05.000Z' })!;
  const merged = mergeCmqProvenance(stored, complete({
    packageHash: 'f'.repeat(64),
    sourceFile: 'other.pdf',
    questionId: 'q-99',
    page: 40,
    confidence: { overall: 0.2 },
    importedAt: '2030-01-01T00:00:00.000Z'
  }))!;
  assert.equal(merged.packageHash, HASH, 'the package identity survives an edit');
  assert.equal(merged.sourceFile, 'physics-final.pdf');
  assert.equal(merged.questionId, 'q-12');
  assert.equal(merged.page, 3);
  assert.equal(merged.confidence!.overall, 0.91, 'confidence is a measurement, not an editable field');
  assert.equal(merged.importedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(merged.importBatchId, 'batch-1');
});

test('a teacher who rewrites the answer promotes the answer provenance, and it stays confirmed', () => {
  const stored = sanitizeCmqProvenance(complete({ provenance: 'inferred' }), { importBatchId: 'b' })!;
  const confirmed = mergeCmqProvenance(stored, undefined, {
    answerChanged: true,
    confirmedBy: 'user-teacher-1',
    importedAt: '2026-02-03T04:05:06.000Z',
    questionRowId: 'row-1'
  })!;
  assert.equal(confirmed.provenance, 'teacher_confirmed');
  assert.equal(confirmed.confirmation!.by, 'user-teacher-1');
  assert.equal(confirmed.confirmation!.at, '2026-02-03T04:05:06.000Z');
  assert.equal(confirmed.confirmation!.method, 'answer_change');
  assert.match(confirmed.confirmation!.signature!, /^[a-f0-9]{64}$/, 'the server signs the confirmation for this row');
  assert.equal(confirmed.sourceProvenance, 'inferred', 'the package claim is still readable');
  const downgraded = mergeCmqProvenance(confirmed, { provenance: 'explicit' }, { questionRowId: 'row-1' })!;
  assert.equal(downgraded.provenance, 'teacher_confirmed', 'an edit can not walk a confirmed answer back');
  assert.deepEqual(downgraded.confirmation, confirmed.confirmation, 'the confirmation record survives later edits');
});

test('an import that claims a teacher confirmation keeps it as a claim, never as a confirmation', () => {
  const block = sanitizeCmqProvenance(complete({ provenance: 'teacher_confirmed' }), { importBatchId: 'b' })!;
  assert.equal(block.sourceProvenance, 'teacher_confirmed', 'the claim the package made is preserved');
  assert.equal(block.provenance, 'unknown', 'a package can not certify that a teacher reviewed it');
  assert.equal(block.confirmation, null);
  assert.equal(block.sourceFile, 'physics-final.pdf', 'the rest of the source record is untouched');
});

test('a package can not hand the server a confirmation record of its own', () => {
  const block = sanitizeCmqProvenance(
    complete({
      provenance: 'teacher_confirmed',
      confirmation: { by: 'user-someone-else', at: '1999-01-01T00:00:00.000Z', method: 'answer_change' }
    }),
    { importBatchId: 'b' }
  )!;
  assert.equal(block.confirmation, null, 'the actor and the moment are the server’s to write');
  assert.equal(block.provenance, 'unknown');
});

test('a confirmation needs the reviewer, not only a changed answer', () => {
  const stored = sanitizeCmqProvenance(complete({ provenance: 'inferred' }), { importBatchId: 'b' })!;
  const anonymous = mergeCmqProvenance(stored, undefined, { answerChanged: true })!;
  assert.equal(anonymous.provenance, 'inferred', 'an answer change nobody can be named for proves nothing');
  assert.equal(anonymous.confirmation, null);
  const emptyActor = mergeCmqProvenance(stored, undefined, { answerChanged: true, confirmedBy: '   ' })!;
  assert.equal(emptyActor.provenance, 'inferred');
});

test('an edit body can not forge or rewrite the confirmation record', () => {
  const stored = sanitizeCmqProvenance(complete({ provenance: 'inferred' }), { importBatchId: 'b' })!;
  const confirmed = mergeCmqProvenance(stored, undefined, {
    answerChanged: true,
    confirmedBy: 'user-teacher-1',
    importedAt: '2026-02-03T04:05:06.000Z',
    questionRowId: 'row-1'
  })!;
  assert.match(confirmed.confirmation!.signature!, /^[a-f0-9]{64}$/, 'the genuine confirmation is signed');
  const forged = mergeCmqProvenance(
    confirmed,
    {
      provenance: 'teacher_confirmed',
      confirmation: { by: 'user-attacker', at: '2030-01-01T00:00:00.000Z', method: 'answer_change' }
    },
    { answerChanged: true, confirmedBy: 'user-attacker', importedAt: '2030-01-01T00:00:00.000Z', questionRowId: 'row-1' }
  )!;
  assert.deepEqual(forged.confirmation, confirmed.confirmation, 'a confirmed answer keeps its original reviewer and moment');
});

test('a legacy block that only claims a confirmation is read back as a claim', () => {
  // A row stored before the server verified confirmations carries no record.
  const legacy = complete({ provenance: 'teacher_confirmed' });
  const block = sanitizeCmqProvenance(legacy, { preserveTimestamps: true })!;
  assert.equal(block.sourceProvenance, 'teacher_confirmed');
  assert.equal(block.provenance, 'unknown', 'without a record the stored claim is not a verified review');
  assert.equal(block.confirmation, null);
});

test('a client can not confirm an answer by asserting the provenance itself', () => {
  const stored = sanitizeCmqProvenance(complete({ provenance: 'inferred' }), { importBatchId: 'b' })!;
  const forged = mergeCmqProvenance(stored, { provenance: 'teacher_confirmed' })!;
  assert.equal(forged.provenance, 'inferred', 'only a real answer change confirms the answer');
  assert.equal(forged.confidence!.overall, stored.confidence!.overall, 'the measurement is untouched');
  assert.equal(forged.importedAt, stored.importedAt);
});

test('a self-asserted confirmation on a question with no import record is not trusted', () => {
  const adopted = mergeCmqProvenance(undefined, complete({ provenance: 'teacher_confirmed' }))!;
  assert.equal(adopted.provenance, 'unknown', 'nothing was imported, so nothing was reviewed');
  // A review without a row to bind the signature to can not be proven either, so
  // the server records none rather than an unsigned record.
  const unbound = mergeCmqProvenance(undefined, complete({ provenance: 'teacher_confirmed' }), {
    answerChanged: true,
    confirmedBy: 'user-teacher-1'
  })!;
  assert.equal(unbound.provenance, 'unknown', 'an unbound confirmation is not stored');
  assert.equal(unbound.confirmation, null);
  const confirmed = mergeCmqProvenance(undefined, complete({ provenance: 'teacher_confirmed' }), {
    answerChanged: true,
    confirmedBy: 'user-teacher-1',
    questionRowId: 'row-1'
  })!;
  assert.equal(confirmed.provenance, 'teacher_confirmed');
  assert.equal(confirmed.confirmation!.by, 'user-teacher-1');
  assert.match(confirmed.confirmation!.signature!, /^[a-f0-9]{64}$/);
});

test('answerChanged sees the answer only, not the text or the score', () => {
  const base = {
    text: 'الف',
    points: 1,
    correct: 0,
    correctIndexes: [],
    pairs: [],
    numericAnswer: null,
    tolerance: 0,
    acceptedAnswers: []
  };
  assert.equal(answerChanged(base, { ...base, text: 'ب', points: 3 }), false, 'a text or score edit is not an answer review');
  assert.equal(answerChanged(base, { ...base, correct: 1 }), true);
  assert.equal(answerChanged(base, { ...base, acceptedAnswers: ['x'] }), true);
  assert.equal(answerChanged(base, { ...base, tolerance: 0.5 }), true);
  assert.equal(answerChanged(base, { ...base, pairs: [{ left: 'a', right: 'b' }] }), true);
});

test('an edit that sends no provenance block leaves the stored one untouched', () => {
  const stored = sanitizeCmqProvenance(complete(), { importBatchId: 'b' })!;
  const merged = mergeCmqProvenance(stored, undefined)!;
  assert.deepEqual(merged, stored);
});

test('a question without a stored block adopts the block a first import sent', () => {
  const merged = mergeCmqProvenance(undefined, complete({ provenance: 'inferred' }), { importBatchId: 'b' });
  assert.ok(merged);
  assert.equal(merged.provenance, 'inferred');
  assert.equal(merged.importBatchId, 'b');
});

test('a copy keeps the original attribution and its original timestamps', () => {
  const stored = sanitizeCmqProvenance(complete(), { importBatchId: 'batch-1', importedAt: '2026-01-02T03:04:05.000Z' })!;
  const copy = carryCmqProvenance(stored)!;
  assert.deepEqual(copy, stored, 'the copy attributes the content to its original import');
});

test('a confirmation signature binds the reviewer, moment, method and question id', () => {
  const confirmation = { by: 'user-teacher-1', at: '2026-02-03T04:05:06.000Z', method: 'answer_change' };
  const signature = signConfirmation('row-1', confirmation)!;
  assert.match(signature, /^[a-f0-9]{64}$/);
  assert.equal(verifyConfirmationSignature('row-1', { ...confirmation, signature }), true);
  assert.equal(verifyConfirmationSignature('row-1', { ...confirmation, by: 'user-attacker', signature }), false, 'the actor is bound');
  assert.equal(verifyConfirmationSignature('row-1', { ...confirmation, at: '2030-01-01T00:00:00.000Z', signature }), false, 'the moment is bound');
  assert.equal(verifyConfirmationSignature('row-1', { ...confirmation, method: 'text_edit', signature }), false, 'the method is bound');
  assert.equal(verifyConfirmationSignature('row-2', { ...confirmation, signature }), false, 'a signature is bound to one question');
  assert.equal(verifyConfirmationSignature('row-1', { ...confirmation }), false, 'an unsigned record proves nothing');
});

test('a restored confirmation is trusted only when its signature verifies', () => {
  const stored = sanitizeCmqProvenance(complete({ provenance: 'inferred' }), { importBatchId: 'b' })!;
  const confirmed = mergeCmqProvenance(stored, undefined, {
    answerChanged: true,
    confirmedBy: 'user-teacher-1',
    importedAt: '2026-02-03T04:05:06.000Z',
    questionRowId: 'row-1'
  })!;

  const kept = verifyRestoredCmqProvenance(confirmed, 'row-1')!;
  assert.equal(kept.provenance, 'teacher_confirmed', 'a genuine signature survives a restore');
  assert.equal(kept.confirmation!.by, 'user-teacher-1');

  const actorChanged = verifyRestoredCmqProvenance(
    { ...confirmed, confirmation: { ...confirmed.confirmation, by: 'user-attacker' } },
    'row-1'
  )!;
  assert.equal(actorChanged.provenance, 'unknown', 'a changed actor invalidates the proof');
  assert.equal(actorChanged.confirmation, null);
  assert.equal(actorChanged.sourceProvenance, 'inferred', 'the source claim is preserved');

  const moved = verifyRestoredCmqProvenance(confirmed, 'row-2')!;
  assert.equal(moved.provenance, 'unknown', 'a confirmation does not follow a changed question id');
  assert.equal(moved.confirmation, null);
});

test('a forged structurally valid confirmation is dropped and stays unknown on re-read', () => {
  const forged = {
    version: 1,
    questionId: 'q-forged',
    sourceProvenance: 'explicit',
    provenance: 'teacher_confirmed',
    confirmation: { by: 'user-attacker', at: '2030-01-01T00:00:00.000Z', method: 'answer_change' }
  };
  const restored = verifyRestoredCmqProvenance(forged, 'row-x')!;
  assert.equal(restored.provenance, 'unknown', 'a structurally valid record without a signature is not proof');
  assert.equal(restored.confirmation, null);
  assert.equal(restored.sourceProvenance, 'explicit');
  // Re-reading the downgraded block, as the API view does, must not re-promote it.
  const reread = sanitizeCmqProvenance(restored, { preserveTimestamps: true })!;
  assert.equal(reread.provenance, 'unknown');
  assert.equal(reread.confirmation, null);
});

test('a restored unsigned legacy confirmation is downgraded and its claim preserved', () => {
  const legacy = {
    version: 1,
    sourceFile: 'old.pdf',
    questionId: 'q-old',
    sourceProvenance: 'teacher_confirmed',
    provenance: 'teacher_confirmed',
    confirmation: { by: 'user-teacher-1', at: '2026-01-01T00:00:00.000Z', method: 'answer_change' }
  };
  const restored = verifyRestoredCmqProvenance(legacy, 'row-legacy')!;
  assert.equal(restored.provenance, 'unknown');
  assert.equal(restored.confirmation, null);
  assert.equal(restored.sourceProvenance, 'teacher_confirmed');
  assert.equal(restored.sourceFile, 'old.pdf', 'the rest of the source record is intact');
});

// ------------------------------------------------- the content approval signature
//
// M1: a workspace backup is editable JSON, so an approval record with `by`,
// `at`, `verdict` and `contentFingerprint` proved nothing on its own — a forged
// one made a `needs_review` question exam-ready. The approval is now signed over
// the question row and the exact content fingerprint, and a restored block keeps
// it only when that signature verifies.

const APPROVAL = {
  by: 'user-teacher-1',
  at: '2026-02-03T04:05:06.000Z',
  verdict: 'needs_review' as const,
  contentFingerprint: 'b'.repeat(64)
};

/** A stored/backup block carrying a signed content approval for `rowId`. */
function approvedBlock(overrides: Record<string, any> = {}, rowId = 'row-1') {
  const approval = { ...APPROVAL, ...overrides };
  const signature = signContentApproval(rowId, approval);
  return {
    version: 1,
    sourceFile: 'physics-final.pdf',
    questionId: 'q-12',
    sourceProvenance: 'inferred',
    provenance: 'inferred',
    sourceEvidence: {
      verdict: 'needs_review',
      documentId: 'doc-1',
      fileHash: 'c'.repeat(64),
      extractionStatus: 'complete',
      contentFingerprint: approval.contentFingerprint,
      approval: { ...approval, signature },
      pages: 2,
      text: { state: 'matched', page: 1, excerpt: 'متن سؤال' },
      options: [],
      answer: { state: 'matched', page: 1, excerpt: 'پاسخ' },
      explanation: null,
      reasons: [{ code: 'CONTENT_INFERRED_ANSWER', severity: 'warn' }]
    },
    importedAt: '2026-01-02T03:04:05.000Z'
  };
}

test('a content approval signature binds the question row and the exact content', () => {
  const signature = signContentApproval('row-1', APPROVAL)!;
  assert.match(signature, /^[a-f0-9]{64}$/);
  assert.equal(verifyContentApprovalSignature('row-1', { ...APPROVAL, signature }), true);
  assert.equal(verifyContentApprovalSignature('row-2', { ...APPROVAL, signature }), false, 'another row is another approval');
  assert.equal(
    verifyContentApprovalSignature('row-1', { ...APPROVAL, contentFingerprint: 'd'.repeat(64), signature }),
    false,
    'other content is not approved by this signature'
  );
  assert.equal(verifyContentApprovalSignature('row-1', { ...APPROVAL, by: 'user-attacker', signature }), false, 'the reviewer is bound');
  assert.equal(verifyContentApprovalSignature('row-1', { ...APPROVAL, at: '2030-01-01T00:00:00.000Z', signature }), false, 'the moment is bound');
  assert.equal(verifyContentApprovalSignature('row-1', { ...APPROVAL, verdict: 'verified', signature }), false, 'the verdict is bound');
  assert.equal(verifyContentApprovalSignature('row-1', { ...APPROVAL }), false, 'an unsigned approval proves nothing');
  assert.equal(verifyContentApprovalSignature('row-1', { ...APPROVAL, signature: 'f'.repeat(64) }), false, 'a wrong signature proves nothing');
});

test('a signed approval survives a restore to its own row and content', () => {
  const restored = verifyRestoredCmqProvenance(approvedBlock(), 'row-1')!;
  const approval = restored.sourceEvidence!.approval;
  assert.ok(approval, 'the signature proves this approval');
  assert.equal(approval.by, 'user-teacher-1');
  assert.equal(approval.contentFingerprint, APPROVAL.contentFingerprint);
  assert.equal(restored.sourceEvidence!.verdict, 'needs_review', 'the verdict is preserved');
  assert.equal(restored.sourceProvenance, 'inferred');
});

test('a restored approval is dropped when its row, content or signature does not match', () => {
  const otherRow = verifyRestoredCmqProvenance(approvedBlock(), 'row-2')!;
  assert.equal(otherRow.sourceEvidence!.approval, null, 'an approval does not follow a different question id');
  assert.equal(otherRow.sourceEvidence!.verdict, 'needs_review', 'the verdict stays');
  assert.equal(otherRow.sourceEvidence!.contentFingerprint, APPROVAL.contentFingerprint);

  // The evidence names other content than the approval does.
  const otherContent = approvedBlock();
  otherContent.sourceEvidence.contentFingerprint = 'd'.repeat(64);
  const restoredOther = verifyRestoredCmqProvenance(otherContent, 'row-1')!;
  assert.equal(restoredOther.sourceEvidence!.approval, null, 'an approval for other content authorizes nothing');

  // Rewriting the fingerprint on both sides still breaks the signature.
  const rewritten = approvedBlock();
  rewritten.sourceEvidence.contentFingerprint = 'd'.repeat(64);
  rewritten.sourceEvidence.approval.contentFingerprint = 'd'.repeat(64);
  assert.equal(
    verifyRestoredCmqProvenance(rewritten, 'row-1')!.sourceEvidence!.approval,
    null,
    'a rewritten fingerprint invalidates the signature'
  );

  const unsigned = approvedBlock();
  delete (unsigned.sourceEvidence.approval as any).signature;
  const restoredUnsigned = verifyRestoredCmqProvenance(unsigned, 'row-1')!;
  assert.equal(restoredUnsigned.sourceEvidence!.approval, null, 'an unsigned approval is not proof');

  const forgedSignature = approvedBlock();
  (forgedSignature.sourceEvidence.approval as any).signature = 'f'.repeat(64);
  assert.equal(
    verifyRestoredCmqProvenance(forgedSignature, 'row-1')!.sourceEvidence!.approval,
    null,
    'a wrong signature is not proof'
  );

  const changedActor = approvedBlock();
  (changedActor.sourceEvidence.approval as any).by = 'user-attacker';
  assert.equal(
    verifyRestoredCmqProvenance(changedActor, 'row-1')!.sourceEvidence!.approval,
    null,
    'a swapped reviewer invalidates the signature'
  );
});

test('a restored block without an approval stays approvable but not approved', () => {
  const block = approvedBlock();
  delete (block.sourceEvidence as any).approval;
  const restored = verifyRestoredCmqProvenance(block, 'row-1')!;
  assert.equal(restored.sourceEvidence!.approval, null);
  assert.equal(restored.sourceEvidence!.verdict, 'needs_review');
  assert.equal(restored.sourceEvidence!.contentFingerprint, APPROVAL.contentFingerprint);
});

test('a content approval counts only while its signature verifies for this row and content', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const evidence = verifyRestoredCmqProvenance(approvedBlock(), 'row-1')!.sourceEvidence!;
    assert.equal(cmqContentApproved(evidence, 'row-1'), true, 'a genuine signed approval is recognized');
    assert.equal(cmqContentApproved(evidence, 'row-2'), false, 'the same approval is not valid for another row');
    assert.equal(cmqContentApproved(evidence, null), false, 'without a row to bind to it proves nothing');
    assert.equal(
      cmqContentApproved({ ...evidence, contentFingerprint: 'd'.repeat(64) }, 'row-1'),
      false,
      'a changed fingerprint voids the approval'
    );
    assert.equal(
      cmqContentApproved({ ...evidence, approval: { ...evidence.approval, signature: 'f'.repeat(64) } }, 'row-1'),
      false,
      'a wrong signature proves nothing'
    );
    assert.equal(
      cmqContentApproved({ ...evidence, approval: { ...evidence.approval, signature: null } }, 'row-1'),
      false,
      'an unsigned approval proves nothing'
    );
  });
});

test('a copy drops a signed content approval but keeps the evidence it was given for', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const stored = verifyRestoredCmqProvenance(approvedBlock(), 'row-1')!;
    const copy = carryCmqProvenance(stored)!;
    assert.equal(copy.sourceEvidence!.approval, null, 'no signed approval travels to the new row');
    assert.equal(copy.sourceEvidence!.verdict, 'needs_review', 'the verdict stays with the copied content');
    assert.equal(copy.sourceEvidence!.contentFingerprint, APPROVAL.contentFingerprint);
    assert.equal(cmqContentApproved(copy.sourceEvidence, 'row-2'), false, 'the copy is not approved');
  });
});

test('a stored approval is carried only while its signature verifies for this row', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const stored = verifyRestoredCmqProvenance(approvedBlock(), 'row-1')!;
    const next = { verdict: 'needs_review', contentFingerprint: APPROVAL.contentFingerprint };
    const kept: any = carryContentApproval(stored.sourceEvidence, next, true, 'row-1');
    assert.ok(kept.approval, 'a valid approval for this row is carried');
    const otherRow: any = carryContentApproval(stored.sourceEvidence, next, true, 'row-2');
    assert.equal(otherRow.approval, undefined, 'an approval signed for another row is not carried');
    const noRow: any = carryContentApproval(stored.sourceEvidence, next, true, null);
    assert.equal(noRow.approval, undefined, 'without a row id nothing is carried');
    const changed: any = carryContentApproval(stored.sourceEvidence, { ...next, contentFingerprint: 'd'.repeat(64) }, true, 'row-1');
    assert.equal(changed.approval, undefined, 'changed content drops the approval');
    const forged: any = carryContentApproval(
      { ...stored.sourceEvidence, approval: { ...stored.sourceEvidence!.approval, signature: 'f'.repeat(64) } },
      next,
      true,
      'row-1'
    );
    assert.equal(forged.approval, undefined, 'a forged signature is dropped instead of carried');
  });
});

test('the approval signature and the answer confirmation never verify for each other', () => {
  const signature = signContentApproval('row-1', APPROVAL)!;
  const confirmation = { by: APPROVAL.by, at: APPROVAL.at, method: 'answer_change' as const };
  assert.equal(
    verifyConfirmationSignature('row-1', { ...confirmation, signature }),
    false,
    'an approval signature is not an answer confirmation'
  );
  const confirmationSignature = signConfirmation('row-1', confirmation)!;
  assert.equal(
    verifyContentApprovalSignature('row-1', { ...APPROVAL, signature: confirmationSignature }),
    false,
    'an answer confirmation is not a content approval'
  );
});

// ------------------------------------------------ the confirmation signing key
//
// A `teacher_confirmed` record is only worth anything if the server can prove
// it issued one, so the key that signs it is a release-critical dependency.
// These cases pin the whole configuration matrix down: what happens with no
// key, with an empty one, with a dedicated one that is too short, with the
// fallback, and across a rotation and several instances.

const DEDICATED_KEY = 'cmq-confirmation-dedicated-root-secret-2026-abcdefghij';
const ROTATED_KEY = 'cmq-confirmation-rotated-root-secret-2026-klmnopqrstuv';
const FALLBACK_KEY = 'cmq-confirmation-fallback-root-secret-2026-0123456789';
const REVIEW = { by: 'user-teacher-1', at: '2026-02-03T04:05:06.000Z', method: 'answer_change' };

/** Runs `run` with exactly these environment values, then restores them. */
function withKeys(keys: Record<string, string | undefined>, run: () => void) {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(keys)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The stored block a package with a stated provenance produces. */
function importedBlock(provenance = 'inferred') {
  return sanitizeCmqProvenance(complete({ provenance }), { importBatchId: 'batch-1' })!;
}

test('with no signing key at all, a review issues no trusted confirmation', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: undefined, NATIONAL_CODE_HMAC_KEY: undefined, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(confirmationSigningAvailable(), false);
    assert.match(String(cmqConfirmationKeyProblem()), /no cmq confirmation signing key/i);
    const merged = mergeCmqProvenance(importedBlock('explicit'), undefined, {
      answerChanged: true,
      confirmedBy: REVIEW.by,
      questionRowId: 'row-1'
    })!;
    assert.equal(merged.provenance, 'explicit', 'the answer state is left exactly as it was');
    assert.equal(merged.confirmation, null, 'no unsigned confirmation record is invented');
    assert.equal(merged.sourceProvenance, 'explicit');
    assert.equal(merged.packageHash, HASH, 'every source fact is untouched');
  });
});

test('an empty dedicated key falls back to the national-code key and still signs', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: '   ', NATIONAL_CODE_HMAC_KEY: FALLBACK_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(config.cmqConfirmationKeySource, 'fallback');
    assert.equal(confirmationSigningAvailable(), true);
    assert.equal(cmqConfirmationKeyProblem(), null);
    const signature = signConfirmation('row-1', REVIEW)!;
    assert.match(signature, /^[a-f0-9]{64}$/, 'a full HMAC-SHA256 digest');
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature }), true);
  });
});

test('a dedicated key that is set but too short disables signing instead of borrowing another secret', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: 'too-short', NATIONAL_CODE_HMAC_KEY: FALLBACK_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(config.cmqConfirmationKey, null, 'the fallback is deliberately not used');
    assert.match(String(cmqConfirmationKeyProblem()), /shorter than 32/);
    assert.equal(signConfirmation('row-1', REVIEW), null);
    const merged = mergeCmqProvenance(importedBlock(), undefined, {
      answerChanged: true,
      confirmedBy: REVIEW.by,
      questionRowId: 'row-1'
    })!;
    assert.equal(merged.provenance, 'inferred', 'a real review is not recorded as an unprovable confirmation');
    assert.equal(merged.confirmation, null);
  });
});

test('a dedicated key signs independently of the fallback key', () => {
  let fallbackSignature = '';
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: undefined, NATIONAL_CODE_HMAC_KEY: FALLBACK_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    fallbackSignature = signConfirmation('row-1', REVIEW)!;
  });
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, NATIONAL_CODE_HMAC_KEY: FALLBACK_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(config.cmqConfirmationKeySource, 'dedicated');
    const signature = signConfirmation('row-1', REVIEW)!;
    assert.notEqual(signature, fallbackSignature, 'the dedicated key is not the fallback key');
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature }), true);
    assert.equal(
      verifyConfirmationSignature('row-1', { ...REVIEW, signature: fallbackSignature }),
      false,
      'a signature made with another root does not verify here'
    );
  });
});

test('a rotation keeps older signatures verifiable through the previous key', () => {
  let before = '';
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    before = signConfirmation('row-1', REVIEW)!;
  });
  // Rotated with the old root dropped: the historical signature is unprovable.
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: ROTATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature: before }), false);
  });
  // Rotated with the old root listed: history still verifies, new records use
  // the current key.
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: ROTATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: DEDICATED_KEY }, () => {
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature: before }), true);
    const after = signConfirmation('row-1', REVIEW)!;
    assert.notEqual(after, before, 'new confirmations are signed with the current key');
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature: after }), true);
  });
});

test('instances sharing one key accept each other, instances with different keys do not', () => {
  let instanceA = '';
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    instanceA = signConfirmation('row-1', REVIEW)!;
  });
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(signConfirmation('row-1', REVIEW), instanceA, 'the same key and input give the same signature');
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature: instanceA }), true);
  });
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: ROTATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(verifyConfirmationSignature('row-1', { ...REVIEW, signature: instanceA }), false);
  });
});

test('a stored confirmation signed under another key is dropped on the next edit', () => {
  let confirmed: ReturnType<typeof mergeCmqProvenance> = null;
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    confirmed = mergeCmqProvenance(importedBlock(), undefined, {
      answerChanged: true,
      confirmedBy: REVIEW.by,
      importedAt: REVIEW.at,
      questionRowId: 'row-1'
    });
  });
  assert.equal(confirmed!.provenance, 'teacher_confirmed');
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const kept = mergeCmqProvenance(confirmed, undefined, { questionRowId: 'row-1' })!;
    assert.equal(kept.provenance, 'teacher_confirmed', 'the right key keeps it confirmed');
    assert.equal(kept.confirmation!.at, REVIEW.at, 'and never renews the moment');
  });
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: ROTATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const dropped = mergeCmqProvenance(confirmed, undefined, { questionRowId: 'row-1' })!;
    assert.equal(dropped.provenance, 'unknown', 'an unprovable confirmation is not carried forward');
    assert.equal(dropped.confirmation, null);
    assert.equal(dropped.sourceProvenance, 'inferred', 'the source claim survives');
  });
});

test('a copy keeps the attribution but never inherits a confirmation', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const confirmed = mergeCmqProvenance(importedBlock(), undefined, {
      answerChanged: true,
      confirmedBy: REVIEW.by,
      questionRowId: 'row-1'
    })!;
    assert.equal(confirmed.provenance, 'teacher_confirmed');
    const copy = carryCmqProvenance(confirmed)!;
    assert.equal(copy.provenance, 'unknown', 'a copy is a new row and was never reviewed');
    assert.equal(copy.confirmation, null);
    assert.equal(copy.sourceProvenance, confirmed.sourceProvenance, 'the claim still travels');
    assert.equal(copy.packageHash, HASH);
    assert.equal(copy.importedAt, confirmed.importedAt, 'the original import moment is kept');
  });
});

test('a stored confirmation never carries the signing key', () => {
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    const confirmed = mergeCmqProvenance(importedBlock(), undefined, {
      answerChanged: true,
      confirmedBy: REVIEW.by,
      questionRowId: 'row-1'
    })!;
    const encoded = JSON.stringify(confirmed);
    assert.equal(encoded.includes(DEDICATED_KEY), false, 'the root secret is never stored');
    assert.equal(encoded.includes(config.cmqConfirmationKey!.toString('hex')), false, 'nor the derived key');
    assert.match(confirmed.confirmation!.signature!, /^[a-f0-9]{64}$/);
  });
});

test('the key fingerprint identifies the loaded key without disclosing it', () => {
  let dedicated = '';
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    dedicated = String(config.cmqConfirmationKeyFingerprint);
    assert.match(dedicated, /^[a-f0-9]{12}$/);
    assert.equal(dedicated.includes(DEDICATED_KEY.slice(0, 8)), false);
    assert.equal(config.cmqConfirmationKey!.toString('hex').startsWith(dedicated), false);
  });
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: ROTATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.notEqual(config.cmqConfirmationKeyFingerprint, dedicated, 'a different key has a different fingerprint');
  });
  withKeys({ CMQ_CONFIRMATION_HMAC_KEY: DEDICATED_KEY, CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS: undefined }, () => {
    assert.equal(config.cmqConfirmationKeyFingerprint, dedicated, 'the same key always has the same fingerprint');
  });
});
