'use strict';
/*
 * Regression guard for the results page horizontal overflow at tablet width:
 * a 1fr grid track takes its automatic minimum from its widest child, so the
 * 620px question-analytics table widened the whole page instead of scrolling
 * inside .table-wrap. The tracks must keep a zero minimum.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles', 'app.css'), 'utf8');

test('the two-column analytics grid cannot be widened by a table', () => {
  const rule = css.match(/\.grid-2 \{[^}]*\}/);
  assert.ok(rule, '.grid-2 rule exists');
  assert.match(rule[0], /grid-template-columns: minmax\(0, 1\.35fr\) minmax\(0, 1fr\)/);
});

test('the stacked tablet/mobile grid also keeps a zero minimum', () => {
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.grid-2 \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});

test('tables still scroll inside their own wrapper', () => {
  const wrap = css.match(/\.table-wrap \{[^}]*\}/);
  assert.ok(wrap, '.table-wrap rule exists');
  assert.match(wrap[0], /overflow-x: auto/);
});
