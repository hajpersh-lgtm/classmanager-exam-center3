'use strict';
/*
 * The image field as the teacher sees it.
 *
 * The rules in tests/question-images.test.js decide what an image may be; this
 * file proves the field actually puts those controls on the screen: the drop
 * zone, the button that opens the device's picker, and — for a question that
 * already carries pictures — each row's thumbnail, alternative text and its
 * move, replace and remove controls.
 *
 * It exists because a builder that silently drops children renders a heading
 * with no way to add anything, and nothing else in the suite looks at this DOM.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
const root = path.join(__dirname, '..');

const CM = shim.CM;
require(path.join(root, 'src/core/question-images.js'));
require(path.join(root, 'src/ui/question-images.js'));

const PNG_DATA_URL = 'data:image/png;base64,' + 'A'.repeat(64);

function build(assets) {
  return CM.questionImageField.create({ assets: assets || [] });
}

test('the empty field offers the device picker, a drop zone and its budget', () => {
  const field = build([]);
  const el = field.el;

  assert.equal(el.classList.contains('qimg'), true);
  // The heading alone is what a dropped-children builder produces; the field
  // has to carry its controls too.
  assert.ok(el.children.length >= 4, 'the field renders more than its heading');

  const drop = shim.byClass(el, 'qimg-drop');
  assert.equal(drop.length, 1, 'exactly one drop zone');
  assert.equal(drop[0].getAttribute('role'), 'button');
  assert.match(drop[0].getAttribute('aria-label'), /رها کنید|بچسبانید/);

  const pickers = shim.findAll(el, (node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'file');
  assert.equal(pickers.length, 2, 'one picker for adding, one for replacing');
  assert.match(pickers[0].getAttribute('accept'), /image\/png/);

  const addButton = shim.buttons(el).find((node) => node.textContent.includes('افزودن تصویر از دستگاه'));
  assert.ok(addButton, 'the add button exists and names the device');

  assert.equal(shim.byClass(el, 'qimg-item').length, 0, 'no row before an image is added');
  assert.match(shim.byClass(el, 'qimg-summary')[0].textContent, /۰ از ۸ تصویر/);
});

test('a stored image renders its thumbnail, its alternative text and its controls', () => {
  const field = build([{ path: 'assets/fraction.png', dataUrl: PNG_DATA_URL, alt: 'کسر یک‌دوم', mime: 'image/png' }]);
  const el = field.el;

  const items = shim.byClass(el, 'qimg-item');
  assert.equal(items.length, 1);

  const thumb = shim.byClass(items[0], 'qimg-thumb')[0];
  assert.equal(thumb.tagName, 'IMG');
  assert.equal(thumb.getAttribute('src'), PNG_DATA_URL);
  assert.equal(thumb.getAttribute('alt'), 'کسر یک‌دوم', 'the reader gets the teacher’s own description');

  const alt = shim.byClass(items[0], 'qimg-alt')[0];
  assert.equal(alt.value, 'کسر یک‌دوم');

  const labels = shim.buttons(items[0]).map((node) => node.getAttribute('aria-label'));
  assert.deepEqual(labels, [
    'انتقال تصویر 1 به بالا',
    'انتقال تصویر 1 به پایین',
    'جایگزینی تصویر 1',
    'حذف تصویر 1'
  ]);

  assert.match(shim.byClass(el, 'qimg-meta')[0].textContent, /assets\/fraction\.png/);
});

test('removing the last image leaves the field ready for another one', () => {
  const field = build([{ path: 'assets/a.png', dataUrl: PNG_DATA_URL, alt: 'الف' }]);
  const remove = shim.buttons(field.el).find((node) => node.getAttribute('aria-label') === 'حذف تصویر 1');
  remove.click();
  assert.equal(field.assets().length, 0);
  assert.equal(shim.byClass(field.el, 'qimg-item').length, 0);
});
