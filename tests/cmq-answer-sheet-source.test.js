'use strict';
/*
 * The acceptance fixture of the answer-sheet rules, read as a real package.
 *
 * The prompt tells the model what an answer sheet must look like; this file
 * proves what the importer then does with it. The fixture is the one the
 * teacher stated: the sequence «۵، ۹، ۱۳، ۱۷، …», its source answer sheet
 * («اختلاف هر دو جملهٔ پیاپی ۴ است … ۵ + ۱۱ × ۴ = ۴۹»), and the final answer ۴۹.
 *
 * Three things are pinned here, in the order they matter:
 *  1. the source answer sheet survives as the student reads it — the method,
 *     the steps and the number ۴۹ — and the importer never rewrites the answer;
 *  2. what the student reads is written once: Persian digits, a real ellipsis,
 *     formulas that keep their delimiters and their mathematical order;
 *  3. what cannot be repaired with certainty is reported to the teacher instead
 *     of being shown to the student as raw code.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const SEQUENCE = '۵، ۹، ۱۳، ۱۷، \\ldots';
const SOURCE_SOLUTION = 'اختلاف هر دو جملهٔ پیاپی ۴ است. از جملهٔ اول تا جملهٔ دوازدهم ۱۱ فاصله داریم؛ '
  + 'بنابراین ۱۱ بار ۴ واحد اضافه می‌کنیم: $5 + 11 \\times 4 = 49$ و به عدد ۴۹ می‌رسیم.';
const SOURCE_ATTRIBUTION = 'پاسخ‌نامهٔ صفحهٔ ۳ می‌گوید هر عدد دو برابر شده و با ۱ جمع می‌شود؛ بنابراین ۴۹ درست است.';

function manifest() {
  return {
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: 1,
    assetCount: 0,
    totalScore: 20,
    questionTypes: ['numeric'],
    extraction: { provider: 'test-provider', model: 'test-model', promptVersion: '3.6.0' }
  };
}

function numericQuestion(overrides) {
  return Object.assign({
    id: 'q-001',
    number: '1',
    type: 'numeric',
    originalType: 'numeric',
    text: 'جملهٔ دوازدهم دنبالهٔ زیر چند است؟ ' + SEQUENCE,
    answer: { value: 49, provenance: 'explicit' },
    score: 20,
    subject: 'ریاضی',
    topic: 'دنباله‌ها',
    chapter: 'فصل ۱',
    lesson: 3,
    difficulty: 'medium',
    page: 2,
    confidence: { overall: 0.95, text: 0.97, answer: 0.96, score: 0.9 },
    explanation: SOURCE_SOLUTION,
    warnings: []
  }, overrides || {});
}

function choiceQuestion(overrides) {
  return Object.assign({
    id: 'q-002',
    number: '2',
    type: 'single_choice',
    originalType: 'single_choice',
    text: 'کدام عدد جملهٔ دوازدهم دنباله است؟',
    options: [
      { id: 'a', text: '45' },
      { id: 'b', text: '49' },
      { id: 'c', text: '53' },
      { id: 'd', text: '57' }
    ],
    answer: { value: 'b', provenance: 'explicit' },
    score: 20,
    subject: 'ریاضی',
    topic: 'دنباله‌ها',
    difficulty: 'medium',
    page: 2,
    confidence: { overall: 0.9, text: 0.9, options: 0.9, answer: 0.9, score: 0.9 },
    explanation: '',
    warnings: []
  }, overrides || {});
}

async function read(question) {
  setup();
  const result = await CM.CMQ.validatePackage(buildZip([
    entry('manifest.json', JSON.stringify(manifest())),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: [question] }))
  ]));
  assert.equal(result.ok, true, 'the fixture package must be valid: ' + JSON.stringify(result.errors));
  return result.questions[0];
}

const warningCodes = (draft) => draft.warnings.map((warning) => warning.code);

test('the source answer sheet reaches the student with its method and its number', async () => {
  const draft = await read(numericQuestion());
  // The steps of the source solution are still there, in the same order.
  assert.match(draft.explanation, /اختلاف هر دو جملهٔ پیاپی ۴ است/);
  assert.match(draft.explanation, /از جملهٔ اول تا جملهٔ دوازدهم ۱۱ فاصله داریم/);
  assert.match(draft.explanation, /۱۱ بار ۴ واحد اضافه می‌کنیم/);
  assert.match(draft.explanation, /۴۹/, 'the final answer of the source is unchanged');
  // The calculation is a formula, and its digits are the ones a student reads.
  assert.match(draft.explanation, /\$۵ \+ ۱۱ \\times ۴ = ۴۹\$/, 'the source calculation is a typeset formula with Persian digits');
  // Nothing about the file, the page or the extraction reaches the student.
  assert.doesNotMatch(draft.explanation, /پاسخ‌نامه|صفحه|PDF|فایل|سند|استخراج/);
  assert.equal(CM.CMQ.releaseableExplanation(draft), draft.explanation, 'the sheet is released as written');
});

test('the importer never changes the source answer itself', async () => {
  const draft = await read(numericQuestion());
  assert.equal(draft.numericAnswer, 49, 'the answer stays the real number the source states');
  assert.equal(draft.provenance, 'explicit');
  assert.equal(draft.points, 20);
});

test('a number sequence written with a LaTeX ellipsis reaches the bank as a sequence', async () => {
  const draft = await read(numericQuestion());
  assert.ok(draft.text.includes('۵، ۹، ۱۳، ۱۷، …'), 'the ellipsis is the character a reader expects: ' + draft.text);
  assert.equal(draft.text.includes('\\ldots'), false, 'no LaTeX command is left in the question a student reads');
  assert.deepEqual(
    warningCodes(draft).filter((code) => code.indexOf('MATH_') === 0),
    [],
    'a command with exactly one reading is repaired without asking the teacher'
  );
});

test('a formula that lost its delimiters is repaired and the teacher is told', async () => {
  const draft = await read(numericQuestion({ text: 'حاصل \\frac{1}{2} از دنبالهٔ ' + SEQUENCE + ' را بنویسید.' }));
  assert.ok(draft.text.includes('$\\frac{۱}{۲}$'), 'the fraction is a real formula: ' + draft.text);
  assert.ok(warningCodes(draft).includes('MATH_COMMAND_WRAPPED'), 'the repair is visible in review');
  assert.equal(draft.status, 'review', 'a repaired question still waits for the teacher');
});

test('a command with no certain reading is reported, not shown as code', async () => {
  const draft = await read(numericQuestion({ text: 'عبارت \\left( x \\right) را با دنبالهٔ ' + SEQUENCE + ' بسنجید.' }));
  assert.ok(warningCodes(draft).includes('MATH_COMMAND_OUTSIDE_FORMULA'), 'the teacher is asked to look');
  assert.equal(draft.text.includes('\\left'), true, 'the text is kept exactly as the package stated it');
});

test('a raw command keeps a question from approval even when every field is complete', async () => {
  // The grade travels in the package manifest and is stamped at import, so a
  // draft is complete once it is set: this is the "everything is filled in"
  // state the approval gate has to judge.
  const clean = await read(numericQuestion());
  clean.grade = 'ششم';
  assert.deepEqual(CM.CMQ.missingMandatoryFields(clean), [], 'the fixture states every mandatory field');
  assert.equal(CM.CMQ.isTeacherApprovable(clean), true, 'a clean question is approvable');

  const raw = await read(numericQuestion({ text: 'عبارت \\left( x \\right) را با دنبالهٔ ' + SEQUENCE + ' بسنجید.' }));
  raw.grade = 'ششم';
  const blocking = CM.CMQ.missingMandatoryFields(raw);
  assert.equal(CM.CMQ.isTeacherApprovable(raw), false, 'raw code is a blocking field, not only a warning');
  assert.equal(blocking.length, 1, 'exactly the raw field blocks it: ' + JSON.stringify(blocking));
  assert.equal(blocking[0].field, 'text');
  assert.match(blocking[0].message, /\\left/, 'the blocking message names the command');
  assert.equal(CM.CMQ.isApprovable(raw), false, 'the older name of the gate refuses it too');
});

test('a raw command in the answer sheet blocks approval as well', async () => {
  // `\frac` is repairable and is wrapped into a formula; `\left` has no certain
  // reading, so it stays raw in the sheet and must block the approval.
  const draft = await read(numericQuestion({ explanation: 'عبارت \\left( x \\right) را با پاسخ ۴۹ بسنجید.' }));
  draft.grade = 'ششم';
  const blocking = CM.CMQ.missingMandatoryFields(draft);
  assert.equal(CM.CMQ.isTeacherApprovable(draft), false, 'the sheet is read by the student too');
  assert.equal(blocking.length, 1, JSON.stringify(blocking));
  assert.equal(blocking[0].field, 'explanation');
  assert.equal(blocking[0].label, 'توضیح پاسخ‌نامه');
});

test('a generated answer that contradicts the source sheet is reported, never swapped in', async () => {
  // The source sheet works out ۴۹; the model reported ۷۹. The importer keeps the
  // answer exactly as the package stated it, keeps the source method and its
  // result as written, and holds the question back until a teacher settles which
  // one the source supports — no side is silently overwritten.
  const draft = await read(numericQuestion({
    answer: { value: 79, provenance: 'explicit' },
    explanation: SOURCE_SOLUTION
  }));
  assert.equal(draft.numericAnswer, 79, 'the recorded answer is not rewritten by the importer');
  assert.match(draft.explanation, /۴۹/, 'the source calculation and its result are kept as written');
  assert.ok(warningCodes(draft).includes('ANSWER_SHEET_CONFLICT'), 'the teacher is told the two disagree: ' + warningCodes(draft).join(','));
  const conflict = draft.warnings.find((warning) => warning.code === 'ANSWER_SHEET_CONFLICT');
  assert.match(conflict.message, /۴۹/, 'the message names the sheet’s result');
  assert.match(conflict.message, /۷۹/, 'and the recorded answer');
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), false, 'a self-contradicting question may not be published as it is');
});

test('a source that states only the final answer gains no method of its own', async () => {
  const draft = await read(numericQuestion({ explanation: 'پاسخ نهایی: ۴۹.' }));
  assert.equal(draft.explanation, 'پاسخ نهایی: ۴۹.', 'the importer adds nothing to a source that only states the answer');
  assert.equal(draft.numericAnswer, 49, 'the answer is the one the source states');
  assert.deepEqual(
    warningCodes(draft).filter((code) => code.indexOf('MATH_') === 0 || code === 'ANSWER_SHEET_CONFLICT'),
    [],
    'and nothing is reported, because nothing was invented'
  );
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), true, 'the question is complete without a second method');
});

test('simplifying the language never changes the method, the steps or the result', async () => {
  const simplified = 'اختلاف هر دو جملهٔ پیاپی ۴ است. ۱۱ فاصله داریم، پس ۱۱ بار ۴ اضافه می‌کنیم: $5 + 11 \\times 4 = 49$';
  const draft = await read(numericQuestion({ explanation: simplified }));
  // The importer rewrites no prose: reading the digits back gives exactly the
  // sentence the package wrote, with every step and the result in place.
  const toLatin = (value) => String(value).replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));
  assert.equal(toLatin(draft.explanation), toLatin(simplified), 'only the glyphs of the digits changed');
  assert.match(draft.explanation, /۱۱ بار ۴/);
  assert.equal(draft.numericAnswer, 49);
});

test('a repair in the explanation or a matching pair still reaches the review', async () => {
  // The explanation is normalized after the question's own fields, and a
  // matching pair after that, so a warning collected only from those fields
  // would be dropped on the floor and the teacher would never learn that the
  // importer rewrote the text the student is about to read.
  const draft = await read(numericQuestion({
    type: 'matching',
    originalType: 'matching',
    text: 'هر عبارت را به پاسخش وصل کنید.',
    answer: { value: [['نصف', '\\frac{1}{2}'], ['دو برابر', '2']], provenance: 'explicit' },
    explanation: 'برای نصف کردن، عدد را در \\frac{1}{2} ضرب می‌کنیم.'
  }));
  assert.deepEqual(
    draft.pairs.map((pair) => pair.right),
    ['$\\frac{۱}{۲}$', '۲'],
    'the pair a student reads is a real formula with Persian digits'
  );
  assert.match(draft.explanation, /\$\\frac\{۱\}\{۲\}\$/, 'the explanation is repaired the same way');
  assert.ok(
    warningCodes(draft).includes('MATH_COMMAND_WRAPPED'),
    'the repair is reported, even though it was found after the question text: ' + warningCodes(draft).join(',')
  );
});

// ------------------------------------------------------- standalone formulas
// `q.formulas` is a list of bare LaTeX sources. It is a visible field like any
// other, so it gets the same digit rule, the same review and the same blocking
// gate — and, because the renderer typesets exactly the stored string, a formula
// that would not typeset is reported instead of being completed by guesswork.

test('a standalone formula is written for the student without gaining a delimiter', async () => {
  const draft = await read(numericQuestion({ formulas: ['\\frac{1}{2} + \\sqrt{9} = 2'] }));
  assert.deepEqual(
    draft.formulas,
    ['\\frac{۱}{۲} + \\sqrt{۹} = ۲'],
    'the digits are Persian, the fraction and the root are unchanged'
  );
  assert.equal(draft.formulas[0].indexOf('$'), -1, 'a formula entry stays bare LaTeX');
  assert.deepEqual(
    warningCodes(draft).filter((code) => code.indexOf('MATH_') === 0),
    [],
    'a formula that typesets needs no review'
  );
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), true, 'and nothing blocks the question');
});

test('a standalone formula that would not typeset blocks approval under its own field name', async () => {
  const draft = await read(numericQuestion({ formulas: ['\\left( x + 1'] }));
  draft.grade = 'ششم';
  const blocking = CM.CMQ.missingMandatoryFields(draft);
  assert.equal(CM.CMQ.isTeacherApprovable(draft), false, 'the formula a student would read as code blocks the question');
  assert.equal(blocking.length, 1, JSON.stringify(blocking));
  assert.equal(blocking[0].field, 'formulas');
  assert.equal(blocking[0].label, 'فرمول مستقل');
  assert.match(blocking[0].message, /\\left/, 'the message names the command');
});

test('an incomplete formula is reported instead of being completed by guesswork', async () => {
  const draft = await read(numericQuestion({ formulas: ['\\frac{1}'] }));
  assert.deepEqual(draft.formulas, ['\\frac{۱}'], 'nothing is invented to complete it');
  assert.ok(warningCodes(draft).includes('MATH_FORMULA_INCOMPLETE'), warningCodes(draft).join(','));
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), false);
  assert.equal(CM.CMQ.missingMandatoryFields(draft)[0].label, 'فرمول مستقل');
});

test('a formula entry that carries its own dollar is reported, never stripped', async () => {
  const draft = await read(numericQuestion({ formulas: ['$x = 1$'] }));
  assert.deepEqual(draft.formulas, ['$x = ۱$'], 'the source is kept as written apart from its digits');
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), false, 'a delimiter the renderer would print is not published');
  assert.equal(CM.CMQ.missingMandatoryFields(draft)[0].label, 'فرمول مستقل');
});

// --------------------------------------------------- the sheet against the key
// The comparison only ever happens on a result that is one plain number. A step
// sentence, a fraction, a root or an expression is never read as the answer, so
// no contradiction is invented from a number that is not one.

test('a step sentence is not a final answer, so it never invents a contradiction', async () => {
  const draft = await read(numericQuestion({
    answer: { value: 49, provenance: 'explicit' },
    explanation: 'اختلاف هر دو جملهٔ پیاپی ۴ است؛ در نتیجه ۱۱ بار ۴ واحد اضافه می‌کنیم و به ۴۹ می‌رسیم.'
  }));
  assert.equal(CM.CMQ.statedFinalResult(draft.explanation), null, '«در نتیجه ۱۱ …» is a step, not a result');
  assert.equal(CM.CMQ.answerSheetConflict(draft), null);
  assert.deepEqual(
    warningCodes(draft).filter((code) => code.indexOf('ANSWER_SHEET') === 0),
    [],
    'no false contradiction is reported'
  );
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), true);
});

test('a labelled result that agrees with the key is not a conflict', async () => {
  const draft = await read(numericQuestion({ explanation: 'پاسخ نهایی: ۴۹.' }));
  assert.equal(CM.CMQ.statedFinalResult(draft.explanation).value, 49);
  assert.equal(CM.CMQ.answerSheetConflict(draft), null);
  assert.deepEqual(warningCodes(draft).filter((code) => code.indexOf('ANSWER_SHEET') === 0), []);
});

test('a labelled result that disagrees with the key is reported', async () => {
  const draft = await read(numericQuestion({
    answer: { value: 79, provenance: 'explicit' },
    explanation: 'پاسخ نهایی: ۴۹.'
  }));
  const conflict = CM.CMQ.answerSheetConflict(draft);
  assert.equal(conflict.stated, 49);
  assert.equal(conflict.key, 79);
  assert.ok(warningCodes(draft).includes('ANSWER_SHEET_CONFLICT'));
});

test('the last calculation is read as a whole, not by the number in the middle of it', async () => {
  // The sheet works out ۴۹; its ۱۱ is a step, and reading it as the answer would
  // report a contradiction the source never made.
  const draft = await read(numericQuestion({
    answer: { value: 11, provenance: 'explicit' },
    explanation: SOURCE_SOLUTION
  }));
  assert.equal(CM.CMQ.statedFinalResult(draft.explanation).value, 49);
  assert.ok(warningCodes(draft).includes('ANSWER_SHEET_CONFLICT'), 'the real disagreement is still reported');
});

test('a fraction is not read as its first number, and is flagged for the teacher instead', async () => {
  const draft = await read(numericQuestion({
    answer: { value: 0.5, provenance: 'explicit' },
    explanation: 'پاسخ نهایی: $\\frac{1}{2}$.'
  }));
  assert.equal(CM.CMQ.statedFinalResult(draft.explanation).unclear, true, 'the result is not one plain number');
  const flagged = CM.CMQ.answerSheetConflict(draft);
  assert.equal(flagged.unclear, true, 'no false contradiction is recorded');
  assert.ok(warningCodes(draft).includes('ANSWER_SHEET_RESULT_UNCLEAR'), warningCodes(draft).join(','));
  assert.equal(warningCodes(draft).includes('ANSWER_SHEET_CONFLICT'), false);
  draft.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(draft), true, 'an unreadable result never blocks a question by itself');
});

test('a calculation that ends in a fraction or a root is flagged, not compared', async () => {
  const fraction = await read(numericQuestion({
    answer: { value: 0.5, provenance: 'explicit' },
    explanation: 'دو برابر کردن نصف، یک می‌دهد: $x = \\frac{1}{2} + \\frac{1}{2}$'
  }));
  assert.equal(CM.CMQ.statedFinalResult(fraction.explanation).unclear, true);
  assert.equal(CM.CMQ.answerSheetConflict(fraction).unclear, true);

  const root = await read(numericQuestion({
    answer: { value: 7, provenance: 'explicit' },
    explanation: 'طول ضلع را حساب می‌کنیم: $x = \\sqrt{49}$'
  }));
  assert.equal(CM.CMQ.statedFinalResult(root.explanation).unclear, true, 'a root is not guessed into its radicand');
  assert.equal(CM.CMQ.answerSheetConflict(root).unclear, true);
});

test('an explanation that points at the document is withheld, and the teacher is told why', async () => {
  const draft = await read(numericQuestion({ explanation: SOURCE_ATTRIBUTION }));
  assert.equal(draft.explanation, '', 'the student never reads a page reference');
  assert.equal(draft.qcNote, SOURCE_ATTRIBUTION, 'the note stays with the review');
  assert.equal(draft.explanationSource, 'extraction_note');
  assert.ok(warningCodes(draft).includes('EXPLANATION_SOURCE_NOTE'), 'the review says why the sheet is empty');
  assert.equal(CM.CMQ.releaseableExplanation(draft), '');
});

test('options and statements are written the same way as the question', async () => {
  const draft = await read(choiceQuestion());
  assert.deepEqual(draft.options, ['۴۵', '۴۹', '۵۳', '۵۷'], 'the options carry Persian digits');
  assert.equal(draft.options[draft.correct], '۴۹', 'the key still names the same option');
});

test('a grouped true/false question is written the same way too', async () => {
  const draft = await read(numericQuestion({
    type: 'true_false',
    originalType: 'true_false',
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    answer: { provenance: 'explicit' },
    statements: [
      { id: 's1', text: 'جملهٔ دوازدهم 49 است.', answer: true, score: 7 },
      { id: 's2', text: 'اختلاف دو جملهٔ پیاپی 5 است.', answer: false, score: 7 },
      { id: 's3', text: 'جملهٔ اول 5 است.', answer: true, score: 6 }
    ]
  }));
  assert.deepEqual(draft.statements.map((row) => row.text), [
    'جملهٔ دوازدهم ۴۹ است.',
    'اختلاف دو جملهٔ پیاپی ۵ است.',
    'جملهٔ اول ۵ است.'
  ]);
  assert.deepEqual(draft.statements.map((row) => row.correct), [true, false, true], 'no statement answer changed');
});
