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

/**
 * One complete draft per visible field, so the matrix below can put the same raw
 * text into each of them and read the gate's answer.
 *
 * The fields are the ones a student actually reads: the question, its options,
 * its grouped statements, both sides of a matching pair, the accepted answers,
 * the answer sheet, and the standalone formulas a question carries.
 */
const VISIBLE_FIELDS: Array<{ label: string; draft: (value: string) => Record<string, any> }> = [
  { label: 'متن سؤال', draft: (value) => completeDraft({ text: value }) },
  {
    label: 'گزینهٔ ۲',
    draft: (value) => ({
      type: 'mcq',
      text: 'کدام گزینه درست است؟',
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل ۱',
      difficulty: 'متوسط',
      points: 2,
      options: ['یک', value, 'سه', 'چهار'],
      correct: 0
    })
  },
  {
    label: 'گزارهٔ ۱',
    draft: (value) => ({
      type: 'tf',
      text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل ۱',
      difficulty: 'متوسط',
      points: 3,
      statements: [
        { id: 's1', text: value, correct: true, points: 1, answerStated: true },
        { id: 's2', text: 'گزارهٔ دوم', correct: false, points: 1, answerStated: true },
        { id: 's3', text: 'گزارهٔ سوم', correct: true, points: 1, answerStated: true }
      ]
    })
  },
  {
    label: 'جفت تطبیقی ۱',
    draft: (value) => ({
      type: 'matching',
      text: 'موارد ستون اول را با گزینهٔ مناسب در ستون دوم جور کنید.',
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل ۱',
      difficulty: 'متوسط',
      points: 2,
      pairs: [
        { id: 'p1', left: value, right: 'الف' },
        { id: 'p2', left: 'ب', right: 'ج' }
      ]
    })
  },
  {
    label: 'پاسخ پذیرفته‌شدهٔ ۱',
    draft: (value) => ({
      type: 'short',
      text: 'پاسخ کوتاه این پرسش را بنویسید.',
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل ۱',
      difficulty: 'متوسط',
      points: 2,
      acceptedAnswers: [value]
    })
  },
  { label: 'توضیح پاسخ‌نامه', draft: (value) => completeDraft({ explanation: value }) },
  { label: 'فرمول مستقل', draft: (value) => completeDraft({ formulas: [value] }) }
];

// A command with no certain reading, and a `$` left without its pair: the two
// shapes the importer can not repair.
const RAW_COMMAND = '\\left( x + 1';
const UNPAIRED_DOLLAR = 'حاصل $۱۲ + ۳ را بنویسید.';

/** The same content with the server's own signed approval for this row. */
function signedApproval(content: Record<string, any>, rowId: string) {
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
}

test('every visible field is held back for raw code, and the refusal names the field', () => {
  for (const field of VISIBLE_FIELDS) {
    for (const raw of [RAW_COMMAND, UNPAIRED_DOLLAR]) {
      const draft = field.draft(raw);
      const labels = shared.cmq.missingMandatoryFields(draft).map((row: any) => row.label);
      assert.ok(
        labels.indexOf(field.label) >= 0,
        `${field.label} must be a blocking field for «${raw}»: ${JSON.stringify(labels)}`
      );
      assert.ok(
        String(cmqMandatoryBlocker(draft)).indexOf(field.label) >= 0,
        `${field.label} must be named in the server refusal`
      );
      assert.equal(shared.cmq.isTeacherApprovable(draft), false, `${field.label} is not approvable`);
    }
  }
});

test('a signed approval never publishes a question whose visible field still shows raw code', () => {
  const rowId = '44444444-4444-4444-8444-444444444444';
  for (const field of VISIBLE_FIELDS) {
    const raw = signedApproval(field.draft(RAW_COMMAND), rowId);
    assert.equal(
      cmqExamVerdict(raw.payload, raw.evidence, rowId),
      'incomplete',
      `${field.label} with raw code must not reach an exam or a publish, whatever its approval says`
    );
  }
});

/**
 * A command the render engine does not know.
 *
 * Nothing in the shape of this string says it is wrong — the braces balance, the
 * argument is there — so a check of our own can only miss it. The bundled KaTeX
 * refuses it, and the page would print the source instead of a formula, which is
 * why the gate asks the engine itself.
 */
const UNSUPPORTED_COMMAND = '\\unknowncommand{۲}';

test('a command the render engine does not support blocks the gate, in every visible field', () => {
  for (const field of VISIBLE_FIELDS) {
    // A standalone formula is bare LaTeX; every other field is a sentence, so
    // the same command sits inside an inline formula there.
    const raw = field.label === 'فرمول مستقل' ? UNSUPPORTED_COMMAND : 'عبارت $' + UNSUPPORTED_COMMAND + '$ را بنویسید.';
    const draft = field.draft(raw);
    const blocking = shared.cmq.missingMandatoryFields(draft);
    const labels = blocking.map((row: any) => row.label);
    assert.ok(labels.indexOf(field.label) >= 0, `${field.label} must be a blocking field: ${JSON.stringify(labels)}`);
    assert.ok(
      blocking.some((row: any) => /موتور نمایش/.test(String(row.message))),
      `${field.label} is refused because the engine cannot render it`
    );
    assert.ok(
      String(cmqMandatoryBlocker(draft)).indexOf(field.label) >= 0,
      `${field.label} must be named in the server refusal`
    );
    assert.equal(shared.cmq.isTeacherApprovable(draft), false, `${field.label} is not approvable`);
  }
});

test('a formula the render engine can typeset is never refused by the server gate', () => {
  const draft = completeDraft({
    text: 'حاصل $\\frac{۱}{۲} + \\sqrt{۹} + ۲^{۳}$ چند است؟',
    explanation: 'ابتدا $\\left( ۱ + ۲ \\right)$ و سپس $\\hspace{2mm} x$ را جای‌گذاری می‌کنیم و حاصل $\\frac{۱}{۲}$ است.',
    formulas: ['\\begin{cases} x=۱ \\\\ y=۲ \\end{cases}']
  });
  assert.deepEqual(shared.cmq.missingMandatoryFields(draft), [], 'a valid fraction, root, power, environment and length all pass');
  assert.equal(cmqMandatoryBlocker(draft), null);
});

test('a signed approval never publishes a question whose formula the engine cannot render', () => {
  const rowId = '55555555-5555-4555-8555-555555555555';
  const raw = signedApproval(completeDraft({ text: 'عبارت $' + UNSUPPORTED_COMMAND + '$ را بنویسید.' }), rowId);
  assert.equal(
    cmqExamVerdict(raw.payload, raw.evidence, rowId),
    'incomplete',
    'an unsupported command keeps a question out of an exam and out of a publish, whatever its approval says'
  );
});

test('a standalone formula is read as a formula, not as a sentence', () => {
  // A valid formula is bare LaTeX with no delimiter: it must not be refused, and
  // no `$` may be invented for it.
  const valid = completeDraft({ formulas: ['\\frac{1}{2} + \\sqrt{9} = 2'] });
  assert.deepEqual(shared.cmq.missingMandatoryFields(valid), [], 'a valid formula blocks nothing');
  assert.equal(cmqMandatoryBlocker(valid), null);

  const incomplete = completeDraft({ formulas: ['\\frac{1}'] });
  const blocking = shared.cmq.missingMandatoryFields(incomplete);
  assert.equal(blocking.length, 1, JSON.stringify(blocking));
  assert.equal(blocking[0].label, 'فرمول مستقل', 'the formula field is named for the teacher');
  assert.match(String(blocking[0].message), /\\frac/, 'and the message names the command');
});

test('the contradiction is reported, and the recorded answer is never replaced', () => {
  const draft = completeDraft({ numericAnswer: 79 });
  const conflict = shared.cmq.answerSheetConflict(draft);
  assert.ok(conflict, 'the sheet states 49 and the key stores 79');
  assert.equal(conflict.stated, 49);
  assert.equal(conflict.key, 79, 'the key is reported as it is stored');
  assert.equal(draft.numericAnswer, 79, 'nothing rewrote the answer');
});

test('a step sentence is not a final answer, so the server gate invents no contradiction', () => {
  // «در نتیجه ۱۱ بار …» is a step of the method: its ۱۱ is not the answer, and
  // reading it as one used to block a question whose sheet states ۴۹.
  const draft = completeDraft({
    explanation: 'اختلاف هر دو جملهٔ پیاپی ۴ است؛ در نتیجه ۱۱ بار ۴ واحد اضافه می‌کنیم و به ۴۹ می‌رسیم.'
  });
  assert.equal(shared.cmq.statedFinalResult(draft.explanation), null);
  assert.equal(shared.cmq.answerSheetConflict(draft), null);
  assert.equal(cmqMandatoryBlocker(draft), null, 'the publish path accepts it');
});

test('a fractional result is flagged for the teacher instead of becoming a contradiction', () => {
  const draft = completeDraft({ numericAnswer: 0.5, explanation: 'پاسخ نهایی: $\\frac{1}{2}$.' });
  const conflict = shared.cmq.answerSheetConflict(draft);
  assert.equal(conflict.unclear, true, 'the first number of a fraction is never read as the answer');
  assert.equal(cmqMandatoryBlocker(draft), null, 'an unreadable result never blocks the publish path by itself');
});
