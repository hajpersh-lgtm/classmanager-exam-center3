'use strict';
/*
 * The CMQ extraction prompt is built, not stored: the teacher's choice about
 * essay questions has to change what the AI is told, and the copied text, the
 * downloaded file and the on-screen preview have to be the same text. These
 * tests pin the builder and the one place the UI renders it from.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const KEEP_MARK = 'سؤال‌های تشریحی (حالت فعلی: حفظ سؤال تشریحی)';
const CONVERT_MARK = 'سؤال‌های تشریحی (حالت فعلی: تبدیل به سؤال قابل تصحیح خودکار)';
const AUTO_TYPES = ['single_choice', 'multiple_select', 'true_false', 'fill_blank', 'short_answer', 'matching', 'numeric'];

const prompt = CM.CMQ_PROMPT;

test('essay questions are preserved by default', () => {
  assert.equal(prompt.options.essayStaysAsIs, true);
  const text = prompt.build();
  assert.ok(text.indexOf(KEEP_MARK) >= 0, 'the default prompt keeps essay questions');
  assert.equal(text.indexOf(CONVERT_MARK), -1, 'the default prompt does not ask for conversion');
  assert.match(text, /نوع را "essay" بگذار/);
  assert.match(text, /این سؤال دستی تصحیح می‌شود/);
});

test('turning the option off adds the conversion instruction and its rules', () => {
  const text = prompt.build({ essayStaysAsIs: false });
  assert.ok(text.indexOf(CONVERT_MARK) >= 0, 'the conversion mode is stated');
  assert.equal(text.indexOf(KEEP_MARK), -1, 'the keep rule is gone');
  AUTO_TYPES.forEach((type) => {
    assert.ok(text.indexOf('- ' + type + ':') >= 0, type + ' is offered as a target type');
  });
  assert.match(text, /مفهوم علمی و آموزشی سؤال، سطح آن و بارم آن را تغییر نده/);
  assert.match(text, /پاسخ صحیح را از خود نساز/);
  assert.match(text, /به‌زور تبدیل نکن/);
});

test('the option really changes the prompt instead of only its label', () => {
  const keep = prompt.build({ essayStaysAsIs: true });
  const convert = prompt.build({ essayStaysAsIs: false });
  assert.notEqual(keep, convert);
  assert.ok(keep.split('\n')[0] === convert.split('\n')[0], 'the header is shared');
  assert.ok(Math.abs(keep.length - convert.length) > 200, 'the rule block itself differs, not only a label');
  assert.ok(keep.split('\n').length > 50, 'the prompt keeps its full contract');
});

test('the prompt asks for difficulty, marks, subject and lesson per question', () => {
  const text = prompt.build();
  assert.match(text, /"difficulty": "medium"/);
  assert.match(text, /"totalScore": 20/);
  assert.match(text, /"lesson": 3/);
  assert.match(text, /"lessonTo": null/);
  assert.match(text, /"chapter": "فصل ۲ — کسرها"/);
  assert.match(text, /مجموع score همهٔ سؤال‌ها باید دقیقاً برابر totalScore باشد/);
  assert.match(text, /سطح قطعی جعلی نساز/);
  assert.match(text, /یک بار \(فقط یک بار\)/);
});

test('the prompt version is bumped and carried in the text', () => {
  assert.equal(prompt.version, '1.1.0');
  assert.ok(prompt.build().indexOf('نسخهٔ پرامپت: ' + prompt.version) >= 0);
  assert.ok(prompt.build({ essayStaysAsIs: false }).indexOf('promptVersion": "' + prompt.version) >= 0);
});

test('copy, download and preview all render the same builder', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-import.js'), 'utf8');
  assert.match(ui, /function promptText\(essayStaysAsIs\) \{\s*return CM\.CMQ_PROMPT\.build\(\{ essayStaysAsIs: essayStaysAsIs \}\);/);
  assert.equal(ui.indexOf('CM.CMQ_PROMPT.text'), -1, 'no surface falls back to a fixed string');
  assert.match(ui, /onclick: \(\) => copyPrompt\(state\.essayStaysAsIs\)/);
  assert.match(ui, /D\.downloadFile\(promptFileName\(state\.essayStaysAsIs\), promptText\(state\.essayStaysAsIs\), 'text\/plain'\)/);
  assert.match(ui, /preview\.textContent = promptText\(state\.essayStaysAsIs\)/);
  assert.match(ui, /const state = \{ essayStaysAsIs: true \}/, 'the option starts enabled');
});

test('the default text is the default build, for callers that only need a string', () => {
  assert.equal(prompt.text, prompt.build({ essayStaysAsIs: true }));
  assert.equal(prompt.text, prompt.build());
});
