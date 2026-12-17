'use strict';
/*
 * The student photo dialog has to stay readable and usable in RTL at any width.
 * The part that broke was the consent row: a checkbox built with the text-input
 * helper carried the `.input` class, claimed the whole row and squeezed the
 * sentence into a one-letter column — 47px wide and 831px tall — that also
 * pushed itself out of the dialog sideways.
 *
 * These checks pin the markup and the layout rules that keep the row sane, and
 * they refuse to let the sideways overflow be hidden instead of fixed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const ui = fs.readFileSync(path.join(root, 'src', 'ui', 'server-teacher.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');

function photoDialogSource() {
  const start = ui.indexOf('function openStudentPhoto');
  assert.ok(start > 0, 'openStudentPhoto exists');
  const end = ui.indexOf('function openStudentProfile', start);
  assert.ok(end > start, 'the dialog source is bounded');
  return ui.slice(start, end);
}

test('photo dialog — the consent checkbox is not a full-width text field', () => {
  const src = photoDialogSource();
  assert.match(src, /class: 'photo-consent-box'/, 'the consent box carries its own class');
  assert.doesNotMatch(
    src,
    /D\.input\(\{\s*type: 'checkbox'/,
    'a checkbox must not take the .input text-field styling'
  );
  assert.match(src, /class: 'photo-consent'/, 'the consent row has its own layout class');
});

test('photo dialog — the checkbox keeps its size and the sentence takes the rest', () => {
  const row = css.match(/\.photo-consent \{[^}]*\}/);
  assert.ok(row, '.photo-consent rule exists');
  assert.match(row[0], /display: flex/);
  assert.match(row[0], /align-items: flex-start/);
  assert.match(row[0], /text-align: start/, 'the text stays right-aligned inside a centered mobile column');

  const box = css.match(/\.photo-consent-box \{[^}]*\}/);
  assert.ok(box, '.photo-consent-box rule exists');
  assert.match(box[0], /width: 17px/);
  assert.match(box[0], /height: 17px/);
  assert.match(box[0], /flex: 0 0 auto/, 'the box never grows into the row');

  assert.match(
    css,
    /\.photo-consent span \{[^}]*flex: 1; min-width: 0/,
    'the sentence may shrink and wrap at its spaces'
  );
});

test('photo dialog — the sideways overflow is fixed, not hidden', () => {
  const body = css.match(/\.modal-body \{[^}]*\}/);
  assert.ok(body, '.modal-body rule exists');
  assert.doesNotMatch(body[0], /overflow-x: hidden/, 'the modal body must not clip the defect away');
  assert.doesNotMatch(
    css,
    /\.photo-row[^{]*\{[^}]*overflow-x: hidden/,
    'the photo row must not clip the defect away'
  );
});

test('photo dialog — the photo block stacks on a narrow screen', () => {
  assert.match(
    css,
    /@media \(max-width: 640px\)[\s\S]*?\.photo-row \{ flex-direction: column/,
    'the row stacks instead of squeezing its columns'
  );
  assert.match(
    css,
    /@media \(max-width: 640px\)[\s\S]*?\.photo-side \{ min-width: 0; width: 100%/,
    'the text column takes the full width when stacked'
  );
});
