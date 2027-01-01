'use strict';
/*
 * A formula the student can actually read.
 *
 * The reported defect was not a formula that failed to render: it was a formula
 * that rendered too small to read, because its size came from whatever box it
 * sat in (the answer sheet nests lines in an 11px block) and because the
 * vendored KaTeX fonts carry Latin glyphs only, so a Persian digit fell through
 * to a generic serif. These assertions pin the rules that fix both, and pin the
 * order that makes them win: `app.css` is loaded after the vendored KaTeX
 * stylesheet, and the readable fallback is declared after the formula-list rule
 * that used to shrink it.
 *
 * The rendering itself is proved in a real browser by
 * tests/browser/cmq-math-readability.test.js; this file guards the declarations
 * so a later stylesheet edit cannot quietly bring the defect back.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'src', 'styles', 'app.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

/** Every declaration block written for exactly this selector, in file order. */
function rules(selector) {
  const pattern = new RegExp('(^|\\n)' + selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}', 'g');
  const found = [];
  let match;
  while ((match = pattern.exec(css))) found.push({ body: match[2], index: match.index });
  return found;
}

function lastRule(selector) {
  const found = rules(selector);
  assert.ok(found.length, 'the stylesheet must declare ' + selector);
  return found[found.length - 1];
}

test('a formula is never smaller than the sentence it sits in', () => {
  assert.match(lastRule('.math-inline').body, /font-size:\s*max\(1em,\s*13px\)/, 'an inline formula has a readable floor');
  assert.match(lastRule('.math-formula').body, /font-size:\s*max\(1em,\s*14px\)/, 'a display formula has a readable floor');
});

test('the readable fallback is not shrunk by the formula-list rule', () => {
  const list = lastRule('.cmq-formula');
  const fallback = lastRule('.math-fallback');
  assert.match(list.body, /font-size:\s*11\.5px/, 'the compact list rule still sizes the list itself');
  assert.match(fallback.body, /font-size:\s*1em/, 'the fallback takes its size from the formula box, not the list');
  assert.ok(fallback.index > list.index, 'the fallback rule is declared after the rule it overrides');
});

test('a Persian digit inside a formula is drawn with the app’s Persian font', () => {
  const katex = lastRule('.katex');
  assert.match(katex.body, /font-family:\s*KaTeX_Main,\s*"Vazirmatn"/, 'the Persian font is named right after KaTeX_Main');
  assert.match(lastRule('.katex .mathnormal').body, /"Vazirmatn"/, 'the italic math font keeps the same fallback');
});

test('the app stylesheet is loaded after the vendored KaTeX stylesheet', () => {
  const katex = indexHtml.indexOf('/src/vendor/katex/katex.min.css');
  const app = indexHtml.indexOf('/src/styles/app.css');
  assert.ok(katex > 0 && app > 0, 'both stylesheets are part of the page');
  assert.ok(app > katex, 'app.css must come after katex.min.css, or the size and font rules lose');
});

test('a long formula scrolls inside itself instead of widening the page', () => {
  const rule = lastRule('.math-text .math-inline');
  assert.match(rule.body, /max-width:\s*100%/);
  assert.match(rule.body, /overflow-x:\s*auto/);
});

test('the visible-text normalizer is part of every build that shows a question', () => {
  assert.match(indexHtml, /<script src="\/src\/core\/cmq-visible-text\.js"><\/script>/, 'the page loads the normalizer');
  const cmqIndex = indexHtml.indexOf('/src/core/cmq.js');
  assert.ok(indexHtml.indexOf('/src/core/cmq-visible-text.js') < cmqIndex, 'it loads before the reader that uses it');
  // The standalone build inlines every module index.html names, so the offline
  // sheet uses the same normalizer and the same stylesheet as the served one.
  const build = fs.readFileSync(path.join(ROOT, 'build.mjs'), 'utf8');
  assert.ok(build.includes('const scriptPattern'), 'the standalone build inlines the page scripts');
  assert.ok(build.includes("readFileSync(path.join(root, 'index.html')"), 'and it takes them from index.html');
});
