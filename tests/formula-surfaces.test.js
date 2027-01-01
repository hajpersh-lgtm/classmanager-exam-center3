'use strict';
/*
 * R3 — formulas on the result, review and grading surfaces.
 *
 * The offline lifecycle is exercised end to end: a formula question is stored,
 * frozen into a published exam, answered, graded and projected to the student
 * result and the teacher grading dialog. Each surface is then rendered and the
 * KaTeX markup is asserted, so a surface that stops calling the renderer fails
 * here even while the renderer's own unit tests still pass.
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
CM.views = {};
CM.uiState = {};
require(path.join(root, 'src', 'ui', 'student.js'));
require(path.join(root, 'src', 'ui', 'teacher-reports.js'));

const FRACTION = '\\frac{1}{2}';
const QUADRATIC = 'x^{2}+1';

function formulaScenario(options) {
  const opts = options || {};
  const classroom = CM.Service.createClass({ name: 'ششم الف', grade: 'ششم' });
  const student = CM.Service.createStudent({ firstName: 'علی', lastName: 'رضایی', classIds: [classroom.id] });
  const mcq = CM.Service.saveQuestion({
    text: 'حاصل کسر زیر چند است؟',
    type: 'mcq',
    options: ['۱', '۲'],
    correct: 0,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    formulas: opts.formulas || [FRACTION]
  });
  const essay = CM.Service.saveQuestion({
    text: 'راه‌حل را با فرمول توضیح دهید.',
    type: 'essay',
    points: 3,
    subject: 'ریاضی',
    grade: 'ششم',
    formulas: [QUADRATIC]
  });
  const questions = [CM.schema.snapshotFromBankQuestion(mcq, 2)];
  if (opts.withEssay) questions.push(CM.schema.snapshotFromBankQuestion(essay, 3));
  const exam = CM.Service.saveExam({
    title: 'آزمون فرمول',
    subject: 'ریاضی',
    grade: 'ششم',
    type: 'practice',
    duration: 30,
    status: 'draft',
    questions: questions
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
  CM.Service.saveAttemptAnswer(started.attempt.id, stored.questions[0].id, 0, student.id);
  if (opts.withEssay) CM.Service.saveAttemptAnswer(started.attempt.id, stored.questions[1].id, 'پاسخ', student.id);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });
  return { classroom, student, exam: stored, assignment, submission: submitted.submission };
}

function mathHosts() {
  return shim.findAll(globalThis.document.body, (node) => node.classList && node.classList.contains('math-formulas'));
}

function typesetHolders() {
  return shim.findAll(globalThis.document.body, (node) => node.classList && node.classList.contains('math-formula'));
}

function resetBody() {
  globalThis.document.body.textContent = '';
}

test('formula sources survive the complete offline attempt and result lifecycle', () => {
  setup();
  const scenario = formulaScenario();
  CM.auth.setStudent(scenario.student.id);
  const detail = CM.Service.getStudentSubmissionDetail(scenario.submission.id, scenario.student.id);
  assert.equal(detail.locked, false);
  assert.deepEqual(detail.answers[0].formulas, [FRACTION]);
  // The released result still withholds nothing the student did not already see
  // and adds the formula sources from the frozen snapshot.
  assert.equal(detail.answers[0].questionText, 'حاصل کسر زیر چند است؟');
});

test('the offline student result screen typesets its formulas', () => {
  setup();
  const scenario = formulaScenario();
  resetBody();
  CM.auth.setStudent(scenario.student.id);
  CM.views.student.openResultDetail(scenario.submission.id, scenario.student);
  assert.ok(mathHosts().length >= 1, 'the result dialog renders a formula block');
  assert.ok(typesetHolders().some((node) => /katex/.test(node.innerHTML)), 'KaTeX markup is present');
});

test('offline teacher grading typesets the question formulas', () => {
  setup();
  const scenario = formulaScenario({ withEssay: true });
  resetBody();
  CM.auth.setStudent(null);
  CM.views.reports.openGrading(scenario.submission.id);
  assert.ok(mathHosts().length >= 1, 'the grading dialog renders a formula block');
  assert.ok(typesetHolders().some((node) => /katex/.test(node.innerHTML)), 'KaTeX markup is present');
});

test('a hostile or malformed formula falls back to readable source, never markup', () => {
  setup();
  const hostile = '\\href{javascript:alert(1)}{x}';
  const malformed = '\\frac{1}{';
  const scenario = formulaScenario({ formulas: [hostile, malformed] });
  resetBody();
  CM.auth.setStudent(scenario.student.id);
  CM.views.student.openResultDetail(scenario.submission.id, scenario.student);
  const fallbacks = shim.findAll(globalThis.document.body, (node) => node.classList && node.classList.contains('math-fallback'));
  assert.equal(fallbacks.length, 2, 'both unsafe sources fall back');
  assert.equal(fallbacks[0].textContent, hostile);
  assert.equal(fallbacks[1].textContent, malformed);
  const injected = shim.findAll(globalThis.document.body, (node) => typeof node.innerHTML === 'string' && /<script|onerror\s*=|onload\s*=/i.test(node.innerHTML));
  assert.equal(injected.length, 0, 'no surface injects script or event-handler markup');
});

test('a question without formulas renders exactly as before', () => {
  setup();
  const scenario = formulaScenario({ formulas: [] });
  resetBody();
  CM.auth.setStudent(scenario.student.id);
  CM.views.student.openResultDetail(scenario.submission.id, scenario.student);
  assert.equal(mathHosts().length, 0, 'no empty formula block is added');
});

test('the server result and grading surfaces call the shared renderer', () => {
  const serverSource = fs.readFileSync(path.join(root, 'src', 'ui', 'server.js'), 'utf8');
  const showResult = serverSource.slice(serverSource.indexOf('async function showResult'), serverSource.indexOf('function openAttempt'));
  assert.match(showResult, /D\.formulas\(answer\)/, 'the server student result renders answer formulas');

  const teacherSource = fs.readFileSync(path.join(root, 'src', 'ui', 'server-teacher.js'), 'utf8');
  const openSubmission = teacherSource.slice(teacherSource.indexOf('async function openSubmission'), teacherSource.indexOf("D.button('ذخیره نمره‌ها'"));
  assert.match(openSubmission, /D\.formulas\(question\)/, 'server grading renders question formulas');
  assert.match(teacherSource, /D\.formulas\(row\)/, 'the server question list renders formulas');
  assert.match(teacherSource, /D\.formulas\(item\)/, 'the exam builder question list renders formulas');
});

test('the personal bank list typesets the formula inside the question text', () => {
  const bankSource = fs.readFileSync(path.join(root, 'src', 'ui', 'teacher-question-bank.js'), 'utf8');
  // The row is a summary, so the text is shortened first — but through the
  // math-aware helper, which never cuts inside `$…$` and renders what is left.
  assert.match(bankSource, /function mathSnippet/, 'the bank row shortens through one math-aware helper');
  assert.match(bankSource, /CM\.mathText\.truncate/, 'the shortening keeps formulas whole');
  assert.match(bankSource, /mathSnippet\(row\.text, 150/, 'the personal and shared bank rows render the question text');
  assert.doesNotMatch(bankSource, /h\('strong', \{ text: snippet\(row\.text/, 'no row falls back to raw source text');
});
