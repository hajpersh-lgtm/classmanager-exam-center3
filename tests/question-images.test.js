'use strict';
/*
 * A question's images from the teacher's device.
 *
 * A question already stores its pictures in the CMQ `assets` shape, and every
 * surface renders that shape. This module turns a picked file into it, and the
 * rules it enforces are the server's own: the type is decided by the file's
 * first bytes (never by its name), and the count and size budgets are the ones
 * the API accepts. These tests pin those rules, so what the teacher sees on
 * screen is what the API will store.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const images = require(path.join(root, 'src/core/question-images.js'));

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];

function bytes(head, length) {
  const out = new Uint8Array(length || 32);
  head.forEach((value, index) => {
    out[index] = value;
  });
  return out;
}

/** A data URL of exactly `chars` base64 characters, of the given type. */
function dataUrlOf(mime, chars) {
  return 'data:' + mime + ';base64,' + 'A'.repeat(chars);
}

test('the type comes from the first bytes, not from the file name', () => {
  assert.equal(images.sniff(bytes(PNG)), 'image/png');
  assert.equal(images.sniff(bytes(JPEG)), 'image/jpeg');
  assert.equal(images.sniff(bytes(GIF)), 'image/gif');
  assert.equal(images.sniff(bytes(WEBP)), 'image/webp');
  // A text file that claims to be a PNG proves nothing, so it is refused.
  assert.equal(images.sniff(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c])), null);
  assert.equal(images.sniff(new Uint8Array(0)), null);
  assert.equal(images.checkBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46])).ok, false);
  assert.equal(images.checkBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46])).error, images.MESSAGES.fake);
});

test('a file is refused before it is read when its type or its size is wrong', () => {
  assert.equal(images.checkFile({ size: 100, type: 'image/png' }).ok, true);
  assert.equal(images.checkFile({ size: 100, type: 'application/pdf' }).error, images.MESSAGES.type);
  assert.equal(images.checkFile({ size: images.LIMITS.maxSourceBytes + 1, type: 'image/png' }).error, images.MESSAGES.size);
  // A file with no declared type is still read, because the bytes decide.
  assert.equal(images.checkFile({ size: 100 }).ok, true);
});

test('a stored image carries its real size and a bounded, plain alternative text', () => {
  const asset = images.makeAsset({
    mime: 'image/png',
    dataUrl: dataUrlOf('image/png', 400),
    name: 'شکل هندسی.png',
    alt: '  مثلث   متساوی‌الاضلاع  ',
    assets: []
  });
  assert.equal(asset.mime, 'image/png');
  assert.equal(asset.path, 'assets/شکل-هندسی.png');
  assert.equal(asset.alt, 'مثلث متساوی‌الاضلاع', 'the alt is one plain line');
  // 400 base64 characters are 300 real bytes.
  assert.equal(asset.size, 300);
  assert.equal(images.bytesOfDataUrl(asset.dataUrl), 300);

  // Without an explicit alt, the file's own name stands in — never an empty one.
  const named = images.makeAsset({ mime: 'image/png', dataUrl: dataUrlOf('image/png', 4), name: 'نمودار.png', assets: [] });
  assert.equal(named.alt, 'نمودار');

  const long = images.sanitizeAlt('x'.repeat(500));
  assert.equal(long.length, images.LIMITS.maxAltLength);
  assert.equal(images.sanitizeAlt(null), '');
});

test('an image whose data URL does not match its type is refused', () => {
  assert.equal(images.makeAsset({ mime: 'image/png', dataUrl: dataUrlOf('image/jpeg', 40), assets: [] }), null);
  assert.equal(images.makeAsset({ mime: 'text/html', dataUrl: dataUrlOf('text/html', 40), assets: [] }), null);
  assert.equal(images.makeAsset({ mime: 'image/png', dataUrl: '', assets: [] }), null);
});

test('two images with the same name both keep their own path', () => {
  const first = { path: 'assets/diagram.png' };
  assert.equal(images.uniquePath('diagram.png', []), 'assets/diagram.png');
  assert.equal(images.uniquePath('diagram.png', [first]), 'assets/diagram-2.png');
  assert.equal(images.uniquePath('diagram.png', [first, { path: 'assets/diagram-2.png' }]), 'assets/diagram-3.png');
  // A path can never escape the package's own assets folder.
  assert.equal(images.uniquePath('../../etc/passwd', []), 'assets/passwd');
});

test('the count and the size budget are the server’s, with a reason in words', () => {
  const full = Array.from({ length: images.LIMITS.maxCount }, (unused, index) => ({
    path: 'assets/' + index + '.png',
    dataUrl: dataUrlOf('image/png', 40)
  }));
  assert.equal(images.canAdd(full, dataUrlOf('image/png', 40)).error, images.MESSAGES.count);
  assert.equal(images.canAdd([], dataUrlOf('image/png', images.LIMITS.maxAssetLength + 4)).ok, false);
  assert.equal(images.canAdd([], '').error, images.MESSAGES.unreadable);
  // One image at the per-image ceiling is accepted; five of them plus a sixth
  // reach the total budget, and the field says which rule stopped it.
  const atCeiling = dataUrlOf('image/png', images.LIMITS.maxAssetLength - 'data:image/png;base64,'.length);
  assert.equal(atCeiling.length, images.LIMITS.maxAssetLength);
  const big = Array.from({ length: 5 }, () => ({ dataUrl: atCeiling }));
  assert.equal(images.canAdd(big, atCeiling).error, images.MESSAGES.budget);
  assert.equal(images.canAdd([], dataUrlOf('image/png', 40)).ok, true);
});

test('an image can be moved, replaced and removed, and the list it came from is untouched', () => {
  const list = [
    { path: 'assets/a.png' },
    { path: 'assets/b.png' },
    { path: 'assets/c.png' }
  ];
  assert.deepEqual(images.move(list, 0, 2).map((row) => row.path), ['assets/b.png', 'assets/c.png', 'assets/a.png']);
  assert.deepEqual(list.map((row) => row.path), ['assets/a.png', 'assets/b.png', 'assets/c.png'], 'the original order is kept');
  // An impossible move is a no-op, never a crash.
  assert.deepEqual(images.move(list, 0, 9).map((row) => row.path), ['assets/a.png', 'assets/b.png', 'assets/c.png']);
  assert.deepEqual(images.move(list, -1, 0).length, 3);

  const replaced = images.replace(list, 1, { path: 'assets/new.png' });
  assert.deepEqual(replaced.map((row) => row.path), ['assets/a.png', 'assets/new.png', 'assets/c.png']);
  assert.equal(images.replace(list, 9, { path: 'assets/new.png' }).length, 3);

  assert.deepEqual(images.remove(list, 0).map((row) => row.path), ['assets/b.png', 'assets/c.png']);
  assert.equal(images.remove(list, 7).length, 3);
});

test('the field states how many images there are and how much room is left', () => {
  const empty = images.summary([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.full, false);
  assert.match(empty.countText, /۰ از ۸ تصویر/);

  const full = images.summary(Array.from({ length: 8 }, () => ({ dataUrl: dataUrlOf('image/png', 4) })));
  assert.equal(full.full, true);
  assert.match(images.limitsText(), /حداکثر ۸ تصویر/);
});
