import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson } from '../common/canonical-json';
import { approvalContentHash } from '../modules/questions/cmq-import-approval';

test('canonical JSON retains the legacy CMQ serializer byte-for-byte', () => {
  const value = { z: undefined, a: [undefined, { b: 2, a: 1 }], n: null };
  assert.equal(canonicalJson(value), '{"a":[null,{"a":1,"b":2}],"n":null}');
});

test('approval content hash remains compatible with the pre-extraction serializer', () => {
  const draft = {
    type: 'mcq',
    text: 'سؤال آزمایشی',
    options: ['الف', 'ب'],
    correct: 0,
    points: 2,
    explanation: 'پاسخ',
    grade: 'ششم',
    subject: 'ریاضی',
    pairs: [],
    cmq: {
      packageHash: 'a'.repeat(64),
      sourceFile: 'sample.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 2,
      provenance: 'explicit',
      sourceEvidence: {
        verdict: 'verified',
        fileHash: 'b'.repeat(64),
        approval: { signature: 'excluded-from-content-hash' }
      }
    }
  };

  assert.equal(
    approvalContentHash(draft),
    '13055d4850f020b8486fee0028a8f3b13f8284f05b1c5c3156ad3238a20012da'
  );

  // The same draft without the grounding evidence hashes identically: the
  // approval is bound to the reviewed content and its provenance, never to a
  // document that can be deleted, replaced or re-read.
  const { sourceEvidence, ...cmq } = draft.cmq;
  assert.ok(sourceEvidence);
  assert.equal(approvalContentHash({ ...draft, cmq }), approvalContentHash(draft));
});
