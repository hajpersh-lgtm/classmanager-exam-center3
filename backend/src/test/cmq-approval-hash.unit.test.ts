import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalContentHash, questionContentFingerprint } from '../modules/questions/cmq-import-approval';

/**
 * The approval hash is what binds a teacher's approval to the exact content they
 * reviewed, and the content fingerprint is what proves an imported question has
 * not been edited before it joins an exam. Both are derived from a fixed field
 * list, so a field that is missing from that list is a field a teacher could
 * change without invalidating anything.
 *
 * These tests pin every content field, with explicit cases for `options` and
 * `explanation`: a swapped distractor or a rewritten explanation must change
 * both values, while a reordered object or an unrelated metadata edit must not.
 */

function draft(overrides: Record<string, any> = {}) {
  return {
    type: 'mcq',
    text: 'حاصل ۲+۲ چند است؟',
    options: ['۳', '۴'],
    correct: 1,
    correctIndexes: [],
    pairs: [],
    numericAnswer: null,
    tolerance: null,
    caseSensitive: false,
    acceptedAnswers: [],
    points: 1,
    scoreState: 'valid',
    explanation: 'جمع دو و دو برابر چهار است.',
    formulas: [],
    grade: 'ششم',
    branch: '',
    field: '',
    subject: 'ریاضی',
    chapter: 'فصل ۱',
    topic: 'جمع',
    difficulty: 'آسان',
    assets: [],
    ...overrides
  };
}

test('the approval hash covers every reviewed content field', () => {
  const base = draft();
  const baseHash = approvalContentHash(base);
  const baseFingerprint = questionContentFingerprint(base);
  assert.match(baseHash, /^[a-f0-9]{64}$/);
  assert.match(baseFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(approvalContentHash(draft()), baseHash, 'the same content always hashes the same');
  assert.equal(questionContentFingerprint(draft()), baseFingerprint);

  // The same content, written with the keys in another order, is the same content.
  const reordered: Record<string, any> = {};
  for (const key of Object.keys(base).reverse()) reordered[key] = (base as any)[key];
  assert.equal(approvalContentHash(reordered), baseHash, 'key order never changes the hash');

  const changed: Array<[string, any]> = [
    ['type', 'multi'],
    ['text', 'حاصل ۳+۳ چند است؟'],
    ['correct', 0],
    ['correctIndexes', [1]],
    ['numericAnswer', 4],
    ['tolerance', 0.5],
    ['caseSensitive', true],
    ['acceptedAnswers', ['چهار']],
    ['points', 2],
    ['scoreState', 'missing'],
    ['formulas', ['\\frac{1}{2}']],
    ['mediaUrl', 'https://example.invalid/replaced-image.png'],
    ['grade', 'پنجم'],
    ['branch', 'ریاضی'],
    ['field', 'تجربی'],
    ['subject', 'علوم'],
    ['chapter', 'فصل ۲'],
    ['topic', 'تفریق'],
    ['difficulty', 'سخت']
  ];
  for (const [field, value] of changed) {
    assert.notEqual(approvalContentHash(draft({ [field]: value })), baseHash, `${field} is part of the approval hash`);
    assert.notEqual(
      questionContentFingerprint(draft({ [field]: value })),
      baseFingerprint,
      `${field} is part of the content fingerprint`
    );
  }
});

test('options and explanation are part of both the approval hash and the fingerprint', () => {
  const base = draft();
  const baseHash = approvalContentHash(base);
  const baseFingerprint = questionContentFingerprint(base);

  // A swapped distractor: same count, same answer index, different option text.
  const swapped = draft({ options: ['۴', '۳'] });
  assert.notEqual(approvalContentHash(swapped), baseHash, 'a rewritten option invalidates the approval');
  assert.notEqual(questionContentFingerprint(swapped), baseFingerprint, 'and the verified content fingerprint');

  // An added distractor.
  const added = draft({ options: ['۳', '۴', '۵'] });
  assert.notEqual(approvalContentHash(added), baseHash);
  assert.notEqual(questionContentFingerprint(added), baseFingerprint);

  // A rewritten explanation — the field the review flagged as untested.
  const explained = draft({ explanation: 'جمع دو و دو برابر پنج است.' });
  assert.notEqual(approvalContentHash(explained), baseHash, 'a rewritten explanation invalidates the approval');
  assert.notEqual(questionContentFingerprint(explained), baseFingerprint, 'and the verified content fingerprint');

  // Removing it is a change too.
  const removed = draft({ explanation: '' });
  assert.notEqual(approvalContentHash(removed), baseHash);
  assert.notEqual(questionContentFingerprint(removed), baseFingerprint);
});

test('a grouped true/false statement is part of the approval hash and the fingerprint', () => {
  const statements = [
    { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
    { id: 's-2', text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 0.5 }
  ];
  const grouped = draft({ type: 'tf', correct: null, options: [], statements });
  const groupedHash = approvalContentHash(grouped);
  const groupedFingerprint = questionContentFingerprint(grouped);

  // The reviewed order is content too: the teacher approved the list as shown.
  const reordered = draft({ type: 'tf', correct: null, options: [], statements: [statements[1], statements[0]] });
  assert.notEqual(approvalContentHash(reordered), groupedHash, 'reordering the statements invalidates the approval');

  const textChanged = draft({
    type: 'tf',
    correct: null,
    options: [],
    statements: [Object.assign({}, statements[0], { text: 'آب در ۵۰ درجه می‌جوشد.' }), statements[1]]
  });
  assert.notEqual(approvalContentHash(textChanged), groupedHash, 'a rewritten statement invalidates the approval');
  assert.notEqual(questionContentFingerprint(textChanged), groupedFingerprint);

  const answerFlipped = draft({
    type: 'tf',
    correct: null,
    options: [],
    statements: [Object.assign({}, statements[0], { correct: false }), statements[1]]
  });
  assert.notEqual(approvalContentHash(answerFlipped), groupedHash, 'a flipped statement answer invalidates the approval');
  assert.notEqual(questionContentFingerprint(answerFlipped), groupedFingerprint);

  const rescored = draft({
    type: 'tf',
    correct: null,
    options: [],
    statements: [Object.assign({}, statements[0], { points: 0.25 }), statements[1]]
  });
  assert.notEqual(approvalContentHash(rescored), groupedHash, 'a changed statement mark invalidates the approval');
  assert.notEqual(questionContentFingerprint(rescored), groupedFingerprint);
});

test('a question with no statements keeps the hash it was approved with', () => {
  // Every approval and confirmation stored before grouped true/false existed
  // must still verify: an empty statement list adds no key to either value.
  const base = draft();
  assert.equal(approvalContentHash(draft({ statements: [] })), approvalContentHash(base));
  assert.equal(questionContentFingerprint(draft({ statements: [] })), questionContentFingerprint(base));
});

test('the grounding evidence never decides whether an approval still holds', () => {
  // The evidence is derived from a source document — its id, its hash, the
  // verdict and the excerpts. A teacher's approval is a decision about the
  // content and the package provenance, so losing, replacing or re-reading the
  // file must not change the hash the approval is bound to.
  const cmq = (extra: Record<string, any>) => ({ questionId: 'q-1', provenance: 'explicit', ...extra });
  const grounded = draft({
    cmq: cmq({ sourceEvidence: { documentId: 'd-1', fileHash: 'b'.repeat(64), verdict: 'verified' } })
  });
  const ungrounded = draft({ cmq: cmq({}) });
  const reuploaded = draft({
    cmq: cmq({ sourceEvidence: { documentId: 'd-2', fileHash: 'c'.repeat(64), verdict: 'rejected' } })
  });
  assert.equal(approvalContentHash(ungrounded), approvalContentHash(grounded), 'a deleted document does not void the approval');
  assert.equal(approvalContentHash(reuploaded), approvalContentHash(grounded), 'a re-uploaded document does not either');
  assert.notEqual(
    approvalContentHash(draft({ cmq: { questionId: 'q-2', provenance: 'explicit' } })),
    approvalContentHash(ungrounded),
    'while the package provenance the approval vouches for still binds it'
  );
});

test('an image is hashed by its bytes and provenance does not touch the fingerprint', () => {
  const withImage = draft({
    assets: [{ path: 'assets/q-1.png', mime: 'image/png', size: 10, dataUrl: 'data:image/png;base64,AAAA' }]
  });
  const otherBytes = draft({
    assets: [{ path: 'assets/q-1.png', mime: 'image/png', size: 10, dataUrl: 'data:image/png;base64,BBBB' }]
  });
  assert.notEqual(approvalContentHash(withImage), approvalContentHash(otherBytes), 'replaced bytes change the hash');
  assert.notEqual(questionContentFingerprint(withImage), questionContentFingerprint(otherBytes));

  // Provenance is a source fact, not reviewed content: it changes the approval
  // hash (a package swap must invalidate an approval) but never the fingerprint
  // of the content itself.
  const explicit = draft({ cmq: { sourceProvenance: 'explicit', provenance: 'explicit', page: 1 } });
  const inferred = draft({ cmq: { sourceProvenance: 'inferred', provenance: 'inferred', page: 1 } });
  assert.notEqual(approvalContentHash(explicit), approvalContentHash(inferred), 'the source claim is bound to the approval');
  assert.equal(
    questionContentFingerprint(explicit),
    questionContentFingerprint(inferred),
    'the content fingerprint describes the content, not where it came from'
  );
});
