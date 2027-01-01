'use strict';
/*
 * A formula inside a sentence.
 *
 * The question's text is one plain string, and it stays one plain string: the
 * formula is written in it between `$…$` (inline) or `$$…$$` (its own block).
 * These tests pin the reading of that string — what is a formula, what is
 * prose, where the caret is, and what a keyboard key inserts — because every
 * surface (bank, exam preview, published sheet, student page) reads it the same
 * way and a change here reaches all of them at once.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const mathText = require(path.join(root, 'src/core/math-text.js'));

test('an inline formula inside a sentence keeps the prose exactly as written', () => {
  const segments = mathText.parse('حاصل $\\frac{1}{2}$ چند است؟');
  assert.equal(segments.length, 3);
  assert.deepEqual(
    segments.map((segment) => segment.type),
    ['text', 'math', 'text']
  );
  assert.equal(segments[0].value, 'حاصل ');
  assert.equal(segments[1].latex, '\\frac{1}{2}');
  assert.equal(segments[1].display, false);
  // The space the teacher wrote after the formula is part of the text, not lost.
  assert.equal(segments[2].value, ' چند است؟');
  assert.equal(mathText.plain('حاصل $\\frac{1}{2}$ چند است؟'), 'حاصل \\frac{1}{2} چند است؟');
});

test('a $$ block is display math and may span lines', () => {
  const segments = mathText.parse('دستگاه را حل کنید:\n$$\\begin{cases}x=1\\\\y=2\\end{cases}$$\nپایان');
  const math = segments.filter((segment) => segment.type === 'math');
  assert.equal(math.length, 1);
  assert.equal(math[0].display, true);
  assert.match(math[0].latex, /begin\{cases\}/);
});

test('an inline formula never swallows the next line', () => {
  // A stray dollar in Persian prose must not turn the rest of the question into
  // one broken formula: an unclosed inline formula is plain text.
  const text = 'قیمت ۵ $ تومان\nخط دوم سؤال';
  const segments = mathText.parse(text);
  assert.equal(segments.filter((segment) => segment.type === 'math').length, 0);
  assert.equal(mathText.plain(text), text);
});

test('an escaped dollar and an empty formula stay plain text', () => {
  assert.equal(mathText.hasMath('قیمت \\$۵ است'), false);
  assert.equal(mathText.plain('قیمت \\$۵ است'), 'قیمت $۵ است');
  assert.equal(mathText.hasMath('$$$$'), false);
  assert.equal(mathText.hasMath('$ $'), false);
  assert.equal(mathText.hasMath(''), false);
  assert.equal(mathText.hasMath(null), false);
});

test('every formula is counted, including a repeated one', () => {
  assert.equal(mathText.formulaCount('$a$ و $b$ و $a$'), 3);
  assert.equal(mathText.formulaCount('بدون فرمول'), 0);
});

test('the caret knows whether it sits inside a formula or in the prose', () => {
  const text = 'حاصل $\\frac{1}{2}$ است';
  const open = text.indexOf('$');
  const close = text.lastIndexOf('$');
  assert.equal(mathText.contextAt(text, open), 'text', 'the opening delimiter is still prose');
  assert.equal(mathText.contextAt(text, open + 3), 'math', 'inside the formula');
  assert.equal(mathText.contextAt(text, close + 1), 'text', 'after the closing delimiter');
  assert.equal(mathText.contextAt(text, 0), 'text');
});

test('a template fills its first slot with the selection and leaves the next slot for the caret', () => {
  assert.deepEqual(mathText.expandTemplate('\\frac{#}{#}', ''), { latex: '\\frac{}{}', caret: 6 });
  // With the numerator filled, the caret moves on into the denominator.
  assert.deepEqual(mathText.expandTemplate('\\frac{#}{#}', 'x+1'), { latex: '\\frac{x+1}{}', caret: 11 });
  // A template without a slot puts the caret at its end.
  assert.deepEqual(mathText.expandTemplate('\\times', ''), { latex: '\\times', caret: 6 });
});

test('a key in the prose wraps its formula in $ and puts the caret inside it', () => {
  const text = 'حاصل است';
  const at = text.indexOf('است');
  const result = mathText.insertFormula({
    text: text,
    start: at,
    end: at,
    template: '\\frac{#}{#}',
    mode: 'text'
  });
  assert.equal(result.text, 'حاصل $\\frac{}{}$است');
  // The caret lands in the numerator slot, not after the closing delimiter.
  assert.equal(result.text.slice(0, result.caret), 'حاصل $\\frac{');
});

test('a selection becomes the first slot of the template it is turned into', () => {
  const text = 'حاصل x+1 است';
  const start = text.indexOf('x');
  const result = mathText.insertFormula({
    text: text,
    start: start,
    end: start + 3,
    template: '\\frac{#}{#}',
    mode: 'text'
  });
  assert.equal(result.text, 'حاصل $\\frac{x+1}{}$ است');
});

test('a block key uses $$ and a key inside a formula adds no second delimiter', () => {
  const block = mathText.insertFormula({
    text: '',
    start: 0,
    end: 0,
    template: '\\begin{pmatrix}# & #\\\\# & #\\end{pmatrix}',
    mode: 'text',
    display: true
  });
  assert.ok(block.text.startsWith('$$\\begin{pmatrix}'));
  assert.ok(block.text.endsWith('\\end{pmatrix}$$'));

  const inside = mathText.insertFormula({
    text: '$\\frac{}{}$',
    start: 7,
    end: 7,
    template: 'x^{#}',
    mode: 'math'
  });
  assert.equal(inside.text, '$\\frac{x^{}}{}$', 'no second pair of delimiters is added');
});

test('a shortened list row never splits a formula in half', () => {
  const text = 'حاصل تقسیم زیر را بنویسید و پاسخ را ساده کنید: $\\frac{\\text{۱}}{\\text{۲}}$';
  // Room for the prose but not for the formula: the formula is dropped whole,
  // never left with a stray delimiter the renderer would print as source.
  const cut = mathText.truncate(text, 45);
  assert.equal(cut.slice(-1), '…');
  assert.equal(mathText.formulaCount(cut), 0);
  assert.ok(cut.length <= 45);
  // With room for everything, the whole sentence comes back untouched.
  assert.equal(mathText.truncate(text, 500), text);
  assert.equal(mathText.truncate(null, 10), '');
});

test('a formula-source field receives the template as written', () => {
  const result = mathText.insertFormula({
    text: '\\pi',
    start: 3,
    end: 3,
    template: '\\frac{#}{#}',
    mode: 'latex'
  });
  assert.equal(result.text, '\\pi\\frac{}{}');
});
