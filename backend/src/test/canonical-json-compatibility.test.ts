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
    'a3287504b856a8693d5f705817fa86fca67faf6943a6a343baac112471be184a'
  );
});
