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

// ------------------------------------------------------- standalone formulas
// `q.formulas` is a list of bare LaTeX sources that `CM.math.formulaNode`
// typesets exactly as stored. It is therefore read as one formula and never as
// a sentence: no `$` is added, and the same digit and argument rules apply.

test('a standalone formula keeps its source and gains no delimiter', () => {
  const result = V.normalizeFormula('\\frac{1}{2} + x = 3');
  assert.equal(result.text, '\\frac{۱}{۲} + x = ۳', 'a formula entry is bare LaTeX with Persian digits');
  assert.deepEqual(result.findings, []);
  assert.equal(V.normalizeFormula('x=1').text.indexOf('$'), -1, 'no delimiter is invented for it');
});

test('the size argument of a box stays Latin while the content inside it becomes Persian', () => {
  assert.equal(V.persianizeFormula('\\raisebox{2pt}{x=3}'), '\\raisebox{2pt}{x=۳}', 'the offset is a size, the content is not');
  assert.equal(
    V.persianizeFormula('\\raisebox{2pt}[1pt][2pt]{x=3}'),
    '\\raisebox{2pt}[1pt][2pt]{x=۳}',
    'the optional offsets are sizes too'
  );
  assert.equal(V.persianizeFormula('\\scalebox{1.5}[2]{y=12}'), '\\scalebox{1.5}[2]{y=۱۲}');
  assert.equal(V.persianizeFormula('\\resizebox{2cm}{3cm}{z=4}'), '\\resizebox{2cm}{3cm}{z=۴}', 'two sizes, then the content');
  assert.equal(V.persianizeFormula('\\makebox[3cm][c]{w=5}'), '\\makebox[3cm][c]{w=۵}');
  assert.equal(V.persianizeFormula('\\parbox{4cm}{v=6}'), '\\parbox{4cm}{v=۶}');
  assert.equal(V.persianizeFormula('\\fontsize{12}{14} u=7'), '\\fontsize{12}{14} u=۷', 'both font sizes are sizes');
});

test('a box conversion never moves a character', () => {
  const source = '\\raisebox{2pt}{\\frac{1}{2}+x=3}';
  const converted = V.persianizeFormula(source);
  assert.equal(converted, '\\raisebox{2pt}{\\frac{۱}{۲}+x=۳}', 'the nested fraction is a fraction');
  assert.equal(
    converted.replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit))),
    source,
    'reading the digits back gives exactly the source: no bracket, operand or operator moved'
  );
});

test('a standalone formula that cannot typeset is reported, never guessed into shape', () => {
  const codesOf = (latex) => V.formulaFindings(latex, 'فرمول مستقل').map((finding) => finding.code);
  assert.deepEqual(codesOf('\\frac{1}{2} + \\sqrt{3}'), [], 'valid LaTeX needs no review');
  assert.deepEqual(codesOf('\\left( x + 1 \\right)'), [], 'a paired \\left is fine');
  assert.deepEqual(codesOf('\\begin{cases} x=1 \\\\ y=2 \\end{cases}'), [], 'a closed environment is fine');
  assert.deepEqual(codesOf('x + 1 = 2'), [], 'a formula without a command is still a formula');
  assert.deepEqual(codesOf('\\left( x + 1'), ['MATH_LEFT_RIGHT_UNPAIRED'], 'an unpaired \\left is reported');
  assert.deepEqual(codesOf('\\frac{1}'), ['MATH_FORMULA_INCOMPLETE'], 'a missing argument is reported');
  assert.deepEqual(codesOf('\\frac'), ['MATH_FORMULA_INCOMPLETE']);
  assert.deepEqual(codesOf('\\frac{1}{2'), ['MATH_FORMULA_INCOMPLETE'], 'an unbalanced brace is one finding, not two');
  assert.deepEqual(codesOf('\\begin{cases} x=1'), ['MATH_ENVIRONMENT_UNPAIRED']);
  assert.deepEqual(codesOf('$x=1$'), ['MATH_DELIMITER_IN_FORMULA'], 'a formula entry carries no delimiter');
});

test('the approval gate reads a standalone formula as a formula', () => {
  assert.deepEqual(V.rawCode('\\frac{1}{2}', 'فرمول مستقل', { formula: true }), [], 'a valid formula is not raw code');
  const unpaired = V.rawCode('\\left( x', 'فرمول مستقل', { formula: true });
  assert.equal(unpaired[0].code, 'MATH_LEFT_RIGHT_UNPAIRED');
  assert.match(unpaired[0].message, /^فرمول مستقل: /, 'the finding names the field the teacher knows');
  assert.equal(V.rawCode('\\frac{1}', 'فرمول مستقل', { formula: true })[0].code, 'MATH_FORMULA_INCOMPLETE');
});

// --------------------------------------------------- the render engine is judge
// A command the engine does not know cannot be recognised from the shape of the
// string, so the gate asks the renderer itself — the same bundled KaTeX build
// the page typesets with. A formula it refuses is one the student would read as
// raw source, which is exactly what may not be approved or published.

test('a command the render engine does not know is refused, and the field is named', () => {
  const standalone = V.rawCode('\\unknowncommand{۲}', 'فرمول مستقل', { formula: true });
  assert.equal(standalone[0].code, 'MATH_FORMULA_UNSUPPORTED');
  assert.match(standalone[0].message, /^فرمول مستقل: /);
  assert.match(standalone[0].message, /\\unknowncommand/, 'the engine names the command it refused');

  const inQuestion = V.rawCode('حاصل $\\unknowncommand{۲} + ۱$ چند است؟', 'متن سؤال');
  assert.equal(inQuestion[0].code, 'MATH_FORMULA_UNSUPPORTED');
  assert.match(inQuestion[0].message, /^متن سؤال: /, 'the field the teacher knows is named');

  const inSheet = V.rawCode('پاسخ درست $\\unknowncommand{۲}$ است.', 'توضیح');
  assert.equal(inSheet[0].code, 'MATH_FORMULA_UNSUPPORTED');
  assert.match(inSheet[0].message, /^توضیح: /);
});

test('a formula the render engine can typeset is never refused', () => {
  const inline = [
    '$\\frac{۱}{۲}$',
    '$\\sqrt{۹}$',
    '$۲^{۳}$',
    '$$\\begin{cases} x=۱ \\\\ y=۲ \\end{cases}$$',
    '$\\left( x+۱ \\right)$',
    '$\\hspace{2mm} x = ۳$'
  ];
  for (const text of inline) assert.deepEqual(V.rawCode(text, 'متن سؤال'), [], text);
  const standalone = [
    '\\frac{۱}{۲}',
    '\\sqrt{۹}',
    '۲^{۳}',
    '\\begin{cases} x=۱ \\\\ y=۲ \\end{cases}',
    '\\left( x+۱ \\right)',
    '\\hspace{2mm} x=۳'
  ];
  for (const formula of standalone) assert.deepEqual(V.rawCode(formula, 'فرمول مستقل', { formula: true }), [], formula);
});

test('a formula the engine refuses is held back instead of reaching a student as source', () => {
  // The renderer falls back to a readable source block, and that block is what a
  // student must never see: the same string is a blocking finding for the gate.
  const source = 'عبارت $\\unknowncommand{۲}$ را بنویسید.';
  assert.ok(V.normalize(source, { label: 'متن سؤال' }).findings.some((finding) => finding.code === 'MATH_FORMULA_UNSUPPORTED'));
  assert.equal(V.rawCode(source, 'متن سؤال').length, 1, 'the gate refuses exactly this question');
  assert.equal(V.normalize(source, { label: 'متن سؤال' }).text, source, 'nothing is dropped or guessed to make it pass');
});
