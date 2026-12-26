'use strict';
/*
 * Offline LaTeX rendering (R1): formula normalization, persistence through the
 * bank, exam snapshots and student attempts, typesetting of school-level
 * formulas, the readable fallback, unsafe-input handling and the offline
 * bundle itself.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

// The renderer only needs a minimal element: attributes, children, className,
// textContent and innerHTML. No layout, no events.
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.textContent = '';
    this.innerHTML = '';
    this.className = '';
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  appendChild(child) { this.children.push(child); return child; }
}

globalThis.document = { createElement: (tag) => new FakeNode(tag) };
globalThis.katex = require(path.join(root, 'src', 'vendor', 'katex', 'katex.min.js'));

const { CM, setup, makeScenario } = require('./support/harness');
require(path.join(root, 'src', 'core', 'math.js'));

const FRACTION = '\\frac{1}{2}';

// ------------------------------------------------------------- normalization

test('formula sources are bounded and normalized', () => {
  assert.deepEqual(CM.schema.normalizeFormulas([FRACTION, '', '   ']), [FRACTION]);
  assert.deepEqual(CM.schema.normalizeFormulas([{ latex: '\\sqrt{2}' }]), ['\\sqrt{2}']);
  assert.deepEqual(CM.schema.normalizeFormulas([null, 42]), []);
  assert.deepEqual(CM.schema.normalizeFormulas('not-an-array'), []);
  assert.equal(CM.schema.normalizeFormulas(Array.from({ length: 25 }, (_, i) => 'x^' + i)).length, 20);
  assert.equal(CM.schema.normalizeFormulas(['a'.repeat(900)])[0].length, 500);
  assert.equal(CM.schema.normalizeFormulas(['a\u0000b'])[0], 'ab', 'control characters are stripped');
});

test('the normalized question draft keeps formulas and adds none', () => {
  const withFormula = CM.schema.normalizeQuestionDraft({ text: 'حساب کنید', formulas: [FRACTION] });
  assert.deepEqual(withFormula.formulas, [FRACTION]);
  const without = CM.schema.normalizeQuestionDraft({ text: 'حساب کنید' });
  assert.deepEqual(without.formulas, [], 'a question without formulas gets an empty list, never invented content');
});

// ------------------------------------------------- persistence, snapshots

test('formulas survive the offline bank, exam snapshot and student attempt', () => {
  setup();
  const source = CM.Service.saveQuestion({
    text: 'حاصل را حساب کنید.',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۱', '۲'],
    correct: 0,
    formulas: [FRACTION, '\\sqrt{4}']
  });
  assert.deepEqual(source.formulas, [FRACTION, '\\sqrt{4}']);

  // Editing the question with the form's value keeps the sources.
  const edited = CM.Service.saveQuestion({
    text: 'حاصل دقیق را حساب کنید.',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۱', '۲'],
    correct: 0,
    formulas: source.formulas
  }, source.id);
  assert.deepEqual(edited.formulas, [FRACTION, '\\sqrt{4}']);

  const exam = CM.Service.saveExam({
    title: 'آزمون فرمول',
    subject: 'ریاضی',
    grade: 'ششم',
    type: 'graded',
    questions: [CM.schema.snapshotFromBankQuestion(edited, 1)]
  });
  assert.deepEqual(exam.questions[0].formulas, [FRACTION, '\\sqrt{4}']);
  CM.Service.setExamStatus(exam.id, 'published');

  const classroom = CM.Service.createClass({ name: 'ششم فرمول', grade: 'ششم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کاظمی', classIds: [classroom.id] });
  const assignment = CM.Service.createAssignment({
    examId: exam.id,
    classId: classroom.id,
    type: 'graded',
    startsAt: new Date(Date.now() - 60000).toISOString(),
    active: true
  });
  const started = CM.Service.startAttempt(assignment.id, student.id);
  assert.deepEqual(started.attempt.examSnapshot.questions[0].formulas, [FRACTION, '\\sqrt{4}'], 'the student attempt carries the frozen formulas');

  // A later bank edit must not reach the published exam or the attempt.
  CM.Service.saveQuestion({
    text: 'نسخه تازه.',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۱', '۲'],
    correct: 0,
    formulas: ['x^2']
  }, source.id);
  assert.deepEqual(CM.Service.getExam(exam.id).questions[0].formulas, [FRACTION, '\\sqrt{4}']);
  assert.deepEqual(
    CM.Service.getAttempt(started.attempt.id, student.id).attempt.examSnapshot.questions[0].formulas,
    [FRACTION, '\\sqrt{4}']
  );
});

test('a scenario without formulas still behaves exactly as before', () => {
  setup();
  const scenario = makeScenario();
  assert.deepEqual(scenario.exam.questions[0].formulas, []);
  assert.equal(CM.math.appendFormulas(new FakeNode('div'), scenario.exam.questions[0].formulas), null);
});

// ------------------------------------------------------------- rendering

test('representative school formulas are typeset', () => {
  const samples = [
    '\\frac{1}{2}',
    'x^{2}+y^{2}=z^{2}',
    '\\sqrt[3]{27}',
    'a_{n}=a_{1}+(n-1)d',
    '\\alpha+\\beta=\\gamma',
    '\\sum_{i=1}^{n} i',
    '\\prod_{k=1}^{n} k',
    '3x \\le 12',
    '\\begin{matrix}1&2\\\\3&4\\end{matrix}',
    '\\int_{0}^{1} x\\,dx'
  ];
  samples.forEach((source) => {
    const html = CM.math.typeset(source);
    assert.ok(html && html.indexOf('katex') >= 0, 'typeset ' + source);
    assert.equal(/<script|\son[a-z]+\s*=|javascript:/i.test(html), false, 'no active markup for ' + source);
  });
});

test('invalid or unsupported LaTeX falls back to the original source', () => {
  const broken = [
    '\\frac{1}{',
    '\\notacommand{x}',
    '\\href{javascript:alert(1)}{x}',
    '\\htmlClass{x}{y}',
    '\\includegraphics{a.png}',
    '\\input{/etc/passwd}',
    '\\def\\x{y}'
  ];
  broken.forEach((source) => {
    assert.equal(CM.math.typeset(source), null, 'never typeset ' + source);
    const node = CM.math.formulaNode(source);
    assert.equal(node.className, 'math-formula');
    assert.equal(node.getAttribute('dir'), 'ltr');
    assert.equal(node.innerHTML, '', 'no markup is injected for ' + source);
    assert.equal(node.children.length, 1);
    const code = node.children[0];
    assert.equal(code.className, 'cmq-formula math-fallback');
    assert.equal(code.textContent, source, 'the original formula stays readable');
  });
});

test('the formula block is LTR, bounded, and absent when there is nothing to render', () => {
  const host = new FakeNode('div');
  const box = CM.math.appendFormulas(host, [FRACTION, '\\notacommand{x}']);
  assert.equal(box.getAttribute('dir'), 'ltr');
  assert.equal(box.children.length, 2);
  assert.equal(box.children[0].innerHTML.indexOf('katex') >= 0, true);
  assert.equal(box.children[1].children[0].textContent, '\\notacommand{x}');

  const empty = new FakeNode('div');
  assert.equal(CM.math.appendFormulas(empty, []), null);
  assert.equal(empty.children.length, 0);
  assert.equal(CM.math.appendFormulas(empty, undefined), null);
});

test('an oversized formula list is capped before rendering', () => {
  const host = new FakeNode('div');
  const box = CM.math.appendFormulas(host, Array.from({ length: 40 }, (_, i) => 'x^' + i));
  assert.equal(box.children.length, 20);
});

// ---------------------------------------------------------- offline bundle

test('the app references the vendored renderer locally, never a CDN', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<link rel="stylesheet" href="\/src\/vendor\/katex\/katex\.min\.css">/);
  assert.match(html, /<script src="\/src\/vendor\/katex\/katex\.min\.js" data-lazy-production><\/script>/);
  assert.match(html, /<script src="\/src\/core\/math\.js"><\/script>/);
  assert.equal(/fonts\.googleapis|cdn\.jsdelivr|unpkg\.com|cdnjs/.test(html), false);
});

test('the vendored KaTeX bundle carries every font it needs and no remote URL', () => {
  const vendor = path.join(root, 'src', 'vendor', 'katex');
  const css = fs.readFileSync(path.join(vendor, 'katex.min.css'), 'utf8');
  assert.equal(/https?:\/\//.test(css), false, 'no remote URL in the stylesheet');
  const refs = Array.from(css.matchAll(/url\(([^)]+)\)/g)).map((m) => m[1].replace(/^['"]|['"]$/g, ''));
  assert.ok(refs.length > 0);
  refs.forEach((ref) => {
    assert.match(ref, /^fonts\/[A-Za-z0-9_-]+\.woff2$/, 'only bundled woff2 fonts: ' + ref);
    assert.equal(fs.existsSync(path.join(vendor, ref)), true, 'missing font ' + ref);
  });
  const script = fs.readFileSync(path.join(vendor, 'katex.min.js'), 'utf8');
  assert.equal(script.includes('</scr' + 'ipt>'), false, 'safe to inline in the standalone build');
});

test('the standalone build embeds the renderer and its fonts instead of linking out', () => {
  const artifact = path.join(root, 'dist', 'Xdars_v3.0.0.html');
  if (!fs.existsSync(artifact)) return; // built by `npm run build` before packaging
  const html = fs.readFileSync(artifact, 'utf8');
  assert.ok(html.indexOf('KaTeX_Main') >= 0, 'KaTeX CSS is inlined');
  assert.ok(html.indexOf('data:font/woff2;base64,') >= 0, 'fonts are embedded');
  assert.ok(html.indexOf('katex') >= 0, 'the renderer script is inlined');
  const remote = html.match(/url\((?:["']?)https?:\/\/[^)]*\)/g);
  assert.equal(remote, null, 'the standalone file requests no external asset');
  // Only the early recovery-token asset stays separate by design; every other
  // script is inlined and nothing points at a remote host.
  const external = Array.from(html.matchAll(/<script[^>]+src="([^"]+)"/g)).map((match) => match[1]);
  assert.deepEqual(external, ['/src/ui/recovery-token.js']);
  assert.equal(external.some((src) => /^https?:/i.test(src)), false, 'no remote script');
});
