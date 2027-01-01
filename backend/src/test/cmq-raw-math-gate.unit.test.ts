import test from 'node:test';
import assert from 'node:assert/strict';
import { cmqMandatoryBlocker, withContentApproval } from '../modules/questions/cmq-source-verify';
import { questionContentFingerprint } from '../modules/questions/cmq-import-approval';
import { cmqExamVerdict } from '../modules/exams/exam-question-policy';
import { shared } from '../shared/engine';

// The approval is signed with a server-side key; the suite uses a fixed one.
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-raw-math-gate-hmac-key-2026-0123456789';

/**
 * A question the server may not accept while it still shows raw code.
 *
 * The review screen marks a field the importer could not repair, but the screen
 * is not the gate: a write that skips it — a direct API call, a restored
 * payload, a client that never normalized anything — must still be refused. The
 * one completeness rule every approval, import and publish path calls is
 * `CM.cmq.missingMandatoryFields`, and this file proves it holds a question back
 * for a raw LaTeX command or an unmatched `$`, in the question and in the
 * answer sheet alike.
 *
 * It runs the server's own gate (`cmqMandatoryBlocker`), which is what
 * `exam-question-policy` asks before a question joins or publishes an exam, so a
 * pass here is the publish path's answer, not the browser's.
 */

/** A complete numeric question: every mandatory field is filled. */
function completeDraft(overrides: Record<string, any> = {}) {
  return {
    type: 'numeric',
    text: 'جملهٔ دوازدهم دنبالهٔ زیر چند است؟ ۵، ۹، ۱۳، ۱۷، …',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل ۱',
    topic: 'دنباله‌ها',
    difficulty: 'متوسط',
    points: 20,
    numericAnswer: 49,
    explanation: 'اختلاف هر دو جملهٔ پیاپی ۴ است؛ ۱۱ بار ۴ واحد اضافه می‌کنیم: $۵ + ۱۱ \\times ۴ = ۴۹$',
    ...overrides
  };
}

test('a complete question passes the server gate', () => {
  const draft = completeDraft();
  assert.deepEqual(shared.cmq.missingMandatoryFields(draft), [], 'the fixture states every mandatory field');
  assert.equal(cmqMandatoryBlocker(draft), null);
});

test('a raw command in the question text blocks the server gate', () => {
  const draft = completeDraft({ text: 'عبارت \\left( x \\right) را با دنبالهٔ ۵، ۹، ۱۳، ۱۷، … بسنجید.' });
  const blocker = cmqMandatoryBlocker(draft);
  assert.ok(blocker, 'a question with raw code is not accepted');
  assert.match(String(blocker), /متن سؤال/, 'the refusal names the field the teacher has to fix');
  const blocking = shared.cmq.missingMandatoryFields(draft);
  assert.equal(blocking.length, 1, JSON.stringify(blocking));
  assert.match(String(blocking[0].message), /\\left/, 'and the field message names the command itself');
  assert.equal(shared.cmq.isTeacherApprovable(draft), false, 'and it is not approvable either');
});

test('a raw command in the answer sheet blocks the server gate too', () => {
  // The answer sheet is read by the student exactly like the question, so the
  // server must catch a raw command there even though the client normalizes it.
  const draft = completeDraft({ explanation: 'عبارت \\left( x \\right) را با پاسخ ۴۹ بسنجید.' });
  const blocker = cmqMandatoryBlocker(draft);
  assert.ok(blocker, 'the sheet is part of what a student reads');
  assert.match(String(blocker), /توضیح پاسخ‌نامه/, 'the refusal names the field');
});

test('a repairable command in the sheet is not refused', () => {
  // `\frac` has one certain reading, so the module wraps it into a formula: the
  // student reads a real fraction and nothing is held back.
  const draft = completeDraft({ explanation: 'برای نصف کردن، عدد را در \\frac{1}{2} ضرب می‌کنیم: $۵ + ۱۱ \\times ۴ = ۴۹$' });
  assert.equal(cmqMandatoryBlocker(draft), null);
});

test('an unmatched dollar blocks the server gate', () => {
  const draft = completeDraft({ text: 'حاصل $۱۲ + ۳ را با دنبالهٔ ۵، ۹، ۱۳، ۱۷، … بسنجید.' });
  assert.ok(cmqMandatoryBlocker(draft), 'a stray delimiter would reach the student as raw text');
});

test('an answer sheet that contradicts the key blocks the server gate', () => {
  // The sheet works out 49 while the key stores 79: one of them is wrong, so the
  // question waits for the teacher instead of grading a correct student wrong.
  const draft = completeDraft({ numericAnswer: 79 });
  const blocker = cmqMandatoryBlocker(draft);
  assert.ok(blocker, 'a self-contradicting question is not complete');
  assert.match(String(blocker), /پاسخ/, 'the refusal names the answer');
  assert.equal(shared.cmq.isTeacherApprovable(draft), false);
});

test('a signed approval does not publish a question that still shows raw code', () => {
  // The teacher really approved this content — the approval is signed for this
  // row and this fingerprint — so every check short of completeness passes. What
  // keeps the question out of an exam is the raw command inside it.
  const rowId = '22222222-2222-4222-8222-222222222222';
  const approved = (content: Record<string, any>) => {
    const payload: Record<string, any> = { ...content, cmq: { sourceFile: 'riazi.pdf', provenance: 'explicit' } };
    const evidence = withContentApproval(
      { verdict: 'verified', contentFingerprint: questionContentFingerprint(payload) },
      'teacher-1',
      new Date('2026-01-01T00:00:00.000Z'),
      rowId
    );
    assert.ok(evidence.approval && evidence.approval.signature, 'the server signed the approval');
    payload.cmq.sourceEvidence = evidence;
    return { payload, evidence };
  };

  const clean = approved(completeDraft());
  assert.equal(cmqExamVerdict(clean.payload, clean.evidence, rowId), 'ok', 'the same question without raw code is usable');

  const raw = approved(completeDraft({ text: 'عبارت \\left( x \\right) را با دنبالهٔ ۵، ۹، ۱۳، ۱۷، … بسنجید.' }));
  assert.equal(
    cmqExamVerdict(raw.payload, raw.evidence, rowId),
    'incomplete',
    'a raw command keeps a question out of an exam and out of a publish, whatever its approval says'
  );
});

test('the contradiction is reported, and the recorded answer is never replaced', () => {
  const draft = completeDraft({ numericAnswer: 79 });
  const conflict = shared.cmq.answerSheetConflict(draft);
  assert.ok(conflict, 'the sheet states 49 and the key stores 79');
  assert.equal(conflict.stated, 49);
  assert.equal(conflict.key, 79, 'the key is reported as it is stored');
  assert.equal(draft.numericAnswer, 79, 'nothing rewrote the answer');
});
