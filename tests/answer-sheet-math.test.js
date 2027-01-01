'use strict';
/*
 * The answer sheet a student reads.
 *
 * A question's `explanation` is the answer sheet: the text a student opens
 * after the exam to learn the method. It is written in Persian and carries
 * formulas, so it must reach the student the way the question does — typeset,
 * with the Persian prose right-to-left and every formula left-to-right — and
 * never with its `$` delimiters, where the bidi algorithm is free to move the
 * numbers, the operators and the `=` around the words.
 *
 * These tests drive the real result screen and the real bank detail, so a
 * surface that goes back to plain text fails here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { CM, setup, now } = require('./support/harness');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
globalThis.katex = require(path.join(root, 'src', 'vendor', 'katex', 'katex.min.js'));
require(path.join(root, 'src', 'core', 'math.js'));
require(path.join(root, 'src', 'core', 'math-text.js'));
CM.views = {};
CM.uiState = {};
require(path.join(root, 'src', 'ui', 'student.js'));

// The example the answer-sheet rule is written around: Persian prose, one
// standalone calculation, then the sentence that ends the answer.
const ANSWER_SHEET = 'برای پیدا کردن عدد بعدی، عدد ۳۹ را دو برابر می‌کنیم و سپس ۱ واحد به آن اضافه می‌کنیم:\n'
  + '$$39 \\times 2 + 1 = 79$$\n'
  + 'پس عدد بعدی ۷۹ است.';
// A fraction, a power, brackets, a negative number and several operators in one
// line: the shapes the bidi algorithm used to reorder.
const HARD_FORMULA = '$$\\left(-\\frac{3}{4}\\right)^{2} + 5 \\times 2 - 1$$';

function sheetScenario(options) {
  const opts = options || {};
  const classroom = CM.Service.createClass({ name: 'ششم الف', grade: 'ششم' });
  const student = CM.Service.createStudent({ firstName: 'علی', lastName: 'رضایی', classIds: [classroom.id] });
  const question = CM.Service.saveQuestion({
    text: opts.questionText || 'عدد بعدی دنباله چند است؟',
    type: 'numeric',
    numericAnswer: 79,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    explanation: opts.explanation === undefined ? ANSWER_SHEET : opts.explanation
  });
  const exam = CM.Service.saveExam({
    title: 'آزمون پاسخ‌نامه',
    subject: 'ریاضی',
    grade: 'ششم',
    type: 'practice',
    duration: 30,
    status: 'draft',
    questions: [CM.schema.snapshotFromBankQuestion(question, 2)]
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const assignment = CM.Service.createAssignment({
    examId: exam.id,
    classId: classroom.id,
    type: 'practice',
    startsAt: now(-60000),
    active: true
  });
  const stored = CM.Service.getExam(exam.id);
  const started = CM.Service.startAttempt(assignment.id, student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, stored.questions[0].id, 79, student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });
  return { student: student, submission: submitted.submission };
}

function openSheet(explanation, questionText) {
  setup();
  const scenario = sheetScenario({ explanation: explanation, questionText: questionText });
  globalThis.document.body.textContent = '';
  CM.auth.setStudent(scenario.student.id);
  CM.views.student.openResultDetail(scenario.submission.id, scenario.student);
  return globalThis.document.body;
}

function holders(body, className) {
  return shim.findAll(body, (node) => node.classList && node.classList.contains(className));
}

test('the answer sheet typesets its formula instead of printing the delimiters', () => {
  const body = openSheet();
  assert.equal(body.textContent.includes('$$'), false, 'no raw $$ reaches the student');

  const formulas = holders(body, 'math-formula');
  assert.equal(formulas.length, 1, 'the standalone calculation is one formula block');
  assert.match(formulas[0].innerHTML, /katex/, 'the formula is typeset');
  // The typeset markup keeps the expression's own order — the reader sees
  // 39 × 2 + 1 = 79, never a reordered `79 = 1 + 2 × 39`.
  const drawn = formulas[0].innerHTML.replace(/<[^>]+>/g, '');
  assert.equal(drawn, '39×2+1=79', 'the calculation reads left to right');
});

test('the Persian prose around the formula stays right-to-left', () => {
  const body = openSheet();
  const sheet = holders(body, 'math-text').find((node) => node.textContent.includes('برای پیدا کردن عدد بعدی'));
  assert.ok(sheet, 'the answer sheet renders through the shared math text');
  assert.equal(sheet.getAttribute('dir'), 'rtl', 'the prose keeps its own direction');

  const formula = holders(body, 'math-formula')[0];
  assert.equal(formula.getAttribute('dir'), 'ltr', 'the formula keeps its own direction');
  assert.equal(sheet.textContent.includes('برای پیدا کردن عدد بعدی'), true, 'the sentence before the formula is there');
  assert.equal(sheet.textContent.includes('پس عدد بعدی ۷۹ است.'), true, 'the sentence after the formula is there');
});

test('a fraction, a power, brackets and a negative number all typeset', () => {
  const body = openSheet('این عبارت را ساده کنید:\n' + HARD_FORMULA + '\nحاصل برابر ۰٫۵ است.');
  const formulas = holders(body, 'math-formula');
  assert.equal(formulas.length, 1);
  assert.equal(formulas[0].getAttribute('dir'), 'ltr');
  // A real fraction is drawn with its bar, not flattened to «۳/۴».
  assert.match(formulas[0].innerHTML, /mfrac/, 'the fraction is a fraction');
  assert.match(formulas[0].innerHTML, /msupsub/, 'the power is a power');
  assert.equal(body.textContent.includes('$$'), false, 'no delimiters are shown');
  assert.equal(body.textContent.includes('\\frac'), false, 'no LaTeX source is shown');
});

test('a formula written inside a Persian sentence stays inline and left-to-right', () => {
  const body = openSheet('نتیجه $\\frac{79}{2}$ به دست می‌آید و همان پاسخ درست است.');
  const inline = holders(body, 'math-inline');
  assert.equal(inline.length, 1, 'the inline formula is typeset in place');
  assert.equal(inline[0].getAttribute('dir'), 'ltr');
  assert.match(inline[0].innerHTML, /mfrac/);
  assert.equal(body.textContent.includes('$'), false, 'the delimiters are consumed');
});

test('the answer sheet of an extractor note never reaches the student', () => {
  const body = openSheet('پاسخ‌نامهٔ صفحهٔ ۳ می‌گوید هر عدد دو برابر شده و با ۱ جمع می‌شود؛ بنابراین ۳۹ × ۲ + ۱ = ۷۹.');
  assert.equal(body.textContent.includes('پاسخ‌نامهٔ صفحهٔ ۳'), false, 'a source reference is not shown as feedback');
  assert.equal(body.textContent.includes('می‌گوید هر عدد دو برابر'), false);
});

test('the question itself is typeset on the sheet, not printed with its delimiters', () => {
  const body = openSheet(undefined, 'حاصل $39 \\times 2 + 1$ چند است؟');
  const inline = holders(body, 'math-inline');
  assert.equal(inline.length, 1, 'the formula inside the question text is typeset');
  assert.equal(inline[0].getAttribute('dir'), 'ltr', 'it keeps its own direction');
  assert.equal(inline[0].innerHTML.replace(/<[^>]+>/g, ''), '39×2+1', 'it reads left to right');
  assert.equal(body.textContent.includes('$'), false, 'no delimiter reaches the student');
});

test('the teacher detail shows the answer sheet with its formula typeset', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'teacher-question-bank.js'), 'utf8');
  assert.match(source, /D\.mathText\('توضیح: ' \+ row\.explanation/, 'the bank detail renders the explanation through the math helper');
  assert.doesNotMatch(source, /h\('p', \{ class: 'muted bank-explanation', text: 'توضیح: ' \+ row\.explanation \}\)/, 'no surface prints the explanation as raw text');
});

test('the server answer sheet renders its lines through the shared renderer', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'server.js'), 'utf8');
  assert.match(source, /function sheetLine\(label, value\)/, 'the server result builds its lines in one place');
  assert.match(source, /sheetLine\('توضیح: ', studentExplanation\(answer\)\)/, 'the explanation is typeset');
  assert.match(source, /sheetLine\('پاسخ صحیح: ', answer\.correctAnswer\)/, 'the correct answer is typeset');
  assert.doesNotMatch(source, /text: 'توضیح: ' \+ studentExplanation\(answer\)/, 'no line prints raw formula source');
  assert.match(source, /D\.mathText\(answer\.text, \{ tag: 'p', class: 'question-text math-text' \}\)/, 'the question text is typeset');
  assert.doesNotMatch(source, /h\('p', \{ text: answer\.text \}\)/, 'the question text is never printed as raw source');
});

test('the direction belongs to the renderer, so every container shows it the same', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');
  assert.match(css, /\.math-inline \{ direction: ltr; unicode-bidi: isolate;/, 'an inline formula isolates itself');
  assert.match(css, /\.math-formula \{ direction: ltr; unicode-bidi: isolate;/, 'a formula block isolates itself');
  assert.match(css, /\.math-text \{ direction: rtl; text-align: right;/, 'the Persian prose stays right-to-left');
});
