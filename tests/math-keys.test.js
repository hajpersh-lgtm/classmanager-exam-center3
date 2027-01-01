'use strict';
/*
 * The Persian math keyboard.
 *
 * The keyboard is the whole point of the feature: a teacher who does not know
 * LaTeX presses «کسر با خط افقی» and gets a real fraction. These tests pin the
 * table itself — ten categories, a Persian name on every key, a template with a
 * slot where the teacher has to type — and, most importantly, that the bundled
 * renderer can actually typeset every template. A key that inserts something
 * KaTeX refuses would silently fall back to raw source in the student's exam.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const mathKeys = require(path.join(root, 'src/core/math-keys.js'));
const katex = require(path.join(root, 'src/vendor/katex/katex.min.js'));

// The same options the app renders with (src/core/math.js): trust is off, so a
// template can never reach a URL or an HTML command.
const RENDER = { throwOnError: true, trust: false, strict: 'ignore', displayMode: true, output: 'html', maxExpand: 1000, maxSize: 40 };

test('the keyboard offers the ten categories a school book uses', () => {
  assert.equal(mathKeys.categories.length, 10);
  assert.deepEqual(
    mathKeys.categories.map((category) => category.id),
    ['numbers', 'fractions', 'powers', 'relations', 'geometry', 'sets', 'symbols', 'functions', 'statistics', 'matrices']
  );
  mathKeys.categories.forEach((category) => {
    assert.ok(category.label && category.label.trim(), category.id + ' carries a Persian name');
    assert.ok(Array.isArray(category.keys) && category.keys.length > 0, category.id + ' has keys');
    assert.equal(mathKeys.find(category.id), category);
  });
  assert.equal(mathKeys.find('nope'), null);
});

test('every key names itself in Persian and carries the template it inserts', () => {
  const seen = new Set();
  mathKeys.all().forEach((key) => {
    assert.ok(key.label && key.label.trim(), 'a key has a visible label');
    assert.ok(key.title && key.title.trim(), 'a key has a Persian name for its tooltip and its screen reader');
    assert.equal(typeof key.template, 'string');
    assert.ok(key.template.length > 0, key.title + ' has a template');
    assert.equal(/[\r\n]/.test(key.template), false, key.title + ' stays on one line');
    seen.add(key.title);
  });
  assert.equal(mathKeys.count(), mathKeys.all().length);
  assert.ok(mathKeys.count() >= 90, 'the keyboard is complete enough to write a school question');
});

test('the fraction key inserts a real fraction with two slots', () => {
  const fractions = mathKeys.find('fractions');
  const fraction = fractions.keys.find((key) => key.title === 'کسر با خط افقی');
  assert.ok(fraction, 'the plain fraction key exists');
  assert.equal(fraction.template, '\\frac{#}{#}');
  assert.equal(fraction.label, 'کسر');
});

test('a block key marks itself as a display formula', () => {
  const blocks = mathKeys.all().filter((key) => key.display === true);
  assert.ok(blocks.length >= 4, 'matrices and systems are their own block');
  blocks.forEach((key) => {
    assert.match(key.template, /\\begin\{/, key.title + ' is a real block template');
  });
});

test('every template is typeset by the bundled renderer', () => {
  const failures = [];
  mathKeys.all().forEach((key) => {
    // A slot is what the teacher fills; an empty one is what the field holds
    // before they type, so that is what has to render.
    const latex = key.template.split('#').join('');
    try {
      katex.renderToString(latex, RENDER);
    } catch (error) {
      failures.push(key.title + ' (' + latex + '): ' + error.message);
    }
  });
  assert.deepEqual(failures, [], 'no key may insert a formula the renderer refuses');
});

test('a digit key keeps the Persian digit inside the formula and the bare character in the prose', () => {
  const numbers = mathKeys.find('numbers');
  const five = numbers.keys.find((key) => key.label === '۵');
  assert.ok(five, 'the Persian digit ۵ is on the keyboard');
  assert.equal(five.text, '۵', 'in the prose it is the character itself');
  assert.equal(five.template, '\\text{۵}', 'inside a formula it is drawn with the reading font');
  const latin = numbers.keys.find((key) => key.label === '5');
  assert.equal(latin.text, '5');
});
