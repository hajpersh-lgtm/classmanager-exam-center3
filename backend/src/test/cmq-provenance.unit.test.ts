import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerChanged,
  carryCmqProvenance,
  mergeCmqProvenance,
  sanitizeCmqProvenance,
  signConfirmation,
  verifyConfirmationSignature,
  verifyRestoredCmqProvenance
} from '../modules/questions/cmq-provenance';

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
    importedAt: '2026-02-03T04:05:06.000Z'
  })!;
  const forged = mergeCmqProvenance(
    confirmed,
    {
      provenance: 'teacher_confirmed',
      confirmation: { by: 'user-attacker', at: '2030-01-01T00:00:00.000Z', method: 'answer_change' }
    },
    { answerChanged: true, confirmedBy: 'user-attacker', importedAt: '2030-01-01T00:00:00.000Z' }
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
  const confirmed = mergeCmqProvenance(undefined, complete({ provenance: 'teacher_confirmed' }), {
    answerChanged: true,
    confirmedBy: 'user-teacher-1'
  })!;
  assert.equal(confirmed.provenance, 'teacher_confirmed');
  assert.equal(confirmed.confirmation!.by, 'user-teacher-1');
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
