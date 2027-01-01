'use strict';
/*
 * How a visible CMQ string is written.
 *
 * The importer used to hand the student whatever the model wrote: `\ldots` in a
 * number sequence, `\frac` in the middle of a sentence, Latin digits in a
 * Persian question. These tests pin the one rule that now decides the visible
 * form — Persian digits, a real ellipsis, formulas that keep their delimiters
 * and their mathematical order — and the cases where nothing is guessed and the
 * teacher is asked to look instead.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

const V = CM.cmqVisibleText;
const codes = (result) => result.findings.map((finding) => finding.code);

test('a number sequence keeps its Persian digits and gets a real ellipsis', () => {
  const result = V.normalize('۵، ۹، ۱۳، ۱۷، \\ldots');
  assert.equal(result.text, '۵، ۹، ۱۳، ۱۷، …', 'the command became the character a reader expects');
  assert.deepEqual(result.findings, [], 'a symbol that has exactly one reading needs no review');
});

test('three dots are written as the ellipsis character', () => {
  assert.equal(V.normalize('۱، ۲، ۳...').text, '۱، ۲، ۳…');
});

test('an inline formula keeps its order and only its digits change', () => {
  const result = V.normalize('حاصل $39 \\times 2 + 1 = 79$ چند است؟');
  assert.equal(result.text, 'حاصل $۳۹ \\times ۲ + ۱ = ۷۹$ چند است؟', 'no operand and no operator moved');
  assert.deepEqual(result.findings, []);
});

test('a display formula keeps its delimiters and its left-to-right order', () => {
  const result = V.normalize('$$5 + 11 \\times 4 = 49$$');
  assert.equal(result.text, '$$۵ + ۱۱ \\times ۴ = ۴۹$$');
});

test('a fraction, a power, brackets and a negative number all survive', () => {
  const result = V.normalize('$\\frac{1}{2} + (-3)^{2} - 4 \\times (2+1) = \\frac{5}{2}$');
  assert.equal(
    result.text,
    '$\\frac{۱}{۲} + (-۳)^{۲} - ۴ \\times (۲+۱) = \\frac{۵}{۲}$',
    'the fraction, the negative number and the brackets are unchanged apart from their digits'
  );
});

test('a command that lost its delimiters becomes a real formula, and is flagged', () => {
  const result = V.normalize('حاصل \\frac{1}{2} را بنویسید.');
  assert.equal(result.text, 'حاصل $\\frac{۱}{۲}$ را بنویسید.', 'the fraction is typeset instead of printed as code');
  assert.deepEqual(codes(result), ['MATH_COMMAND_WRAPPED'], 'the teacher is told the import repaired it');
});

test('a command with no certain reading is reported, never rewritten', () => {
  const source = 'عبارت \\left( x \\right) را ساده کنید.';
  const result = V.normalize(source);
  assert.equal(result.text, source, 'nothing is dropped or guessed');
  assert.deepEqual([...new Set(codes(result))], ['MATH_COMMAND_OUTSIDE_FORMULA'], 'each unconvertible command is reported');
});

test('an unbalanced dollar is reported instead of swallowing the sentence', () => {
  const result = V.normalize('حاصل $۱۲ + ۳ را بنویسید.');
  assert.equal(result.text, 'حاصل $۱۲ + ۳ را بنویسید.');
  assert.ok(codes(result).includes('MATH_DELIMITER_UNBALANCED'));
});

test('a dimension argument keeps Latin digits while the rest of the formula does not', () => {
  // KaTeX refuses a Persian digit in a length, so the argument stays Latin — but
  // the value beside it is a number the student reads, and it becomes Persian.
  assert.equal(V.normalize('$\\hspace{2mm} x = 3$').text, '$\\hspace{2mm} x = ۳$');
  assert.equal(V.normalize('$\\hspace*{1.5em} y = 12$').text, '$\\hspace*{1.5em} y = ۱۲$', 'the starred form is protected too');
  assert.equal(V.normalize('$\\rule{2mm}{0.4pt} 7$').text, '$\\rule{2mm}{0.4pt} ۷$', 'both arguments of a rule are lengths');
});

test('the body of an environment keeps Persian digits, only its name stays Latin', () => {
  const source = '$$\\begin{cases} x + y = 5 \\\\ x - y = 1 \\end{cases}$$';
  assert.equal(
    V.normalize(source).text,
    '$$\\begin{cases} x + y = ۵ \\\\ x - y = ۱ \\end{cases}$$',
    'a cases environment is ordinary mathematics and keeps its order'
  );
});

test('aligned, a power, a fraction and a sized box in one formula', () => {
  const source = '$$\\begin{aligned} \\frac{1}{2} + 3^{2} &= 9.5 \\\\ \\rule{2mm}{0.4pt} \\end{aligned}$$';
  assert.equal(
    V.normalize(source).text,
    '$$\\begin{aligned} \\frac{۱}{۲} + ۳^{۲} &= ۹.۵ \\\\ \\rule{2mm}{0.4pt} \\end{aligned}$$',
    'every mathematical number is Persian, the two lengths are not, and nothing moved'
  );
});

test('converting an environment formula never changes its left-to-right structure', () => {
  const source = '$$\\begin{array}{cc} 12 & -3 \\\\ 4 & 56 \\end{array}$$';
  const converted = V.normalize(source).text;
  assert.equal(converted, '$$\\begin{array}{cc} ۱۲ & -۳ \\\\ ۴ & ۵۶ \\end{array}$$');
  assert.equal(
    converted.replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit))),
    source,
    'reading the digits back gives exactly the source: no operand, operator or brace moved'
  );
});

test('a Latin token is notation, a plain number is a number', () => {
  assert.equal(V.normalize('فرمول آب H2O و 2 لیتر است.').text, 'فرمول آب H2O و ۲ لیتر است.');
});

test('content that is already correct is left exactly as it was', () => {
  const text = 'اختلاف هر دو جملهٔ پیاپی ۴ است: $۵ + ۱۱ \\times ۴ = ۴۹$';
  const result = V.normalize(text);
  assert.equal(result.text, text);
  assert.deepEqual(result.findings, []);
});

test('a symbol command inside a formula is the formula author’s choice', () => {
  assert.equal(V.normalize('$۱، ۲، \\ldots$').text, '$۱، ۲، \\ldots$');
});

test('the field is named in the finding, so the teacher knows where to look', () => {
  const result = V.normalize('\\frac{1}{2}', { label: 'گزینهٔ ۲' });
  assert.match(result.findings[0].message, /^گزینهٔ ۲:/);
});

test('the same text normalizes to the same value, so a saved question is stable', () => {
  const once = V.normalize('۵، ۹، ۱۳، ۱۷، \\ldots و $39 \\times 2 = 78$');
  const twice = V.normalize(once.text);
  assert.equal(twice.text, once.text);
  assert.deepEqual(twice.findings, []);
});
