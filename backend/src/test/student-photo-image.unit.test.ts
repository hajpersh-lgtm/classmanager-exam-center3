import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodePhotoPart,
  detectImage,
  ImageValidationError,
  PHOTO_MAX_BYTES,
  withinPixelLimit
} from '../modules/workspaces/student-photo';
import { corruptCrcPng, fakePng, jpeg, png, truncatedPng, webp } from './photo-fixtures';

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ImageValidationError) return error.reason;
    throw error;
  }
  return 'no-error';
}

test('image validation — real format and dimensions are read from the bytes', () => {
  assert.deepEqual(detectImage(png(640, 480)), { ok: true, mime: 'image/png', width: 640, height: 480 });
  assert.deepEqual(detectImage(jpeg(800, 600)), { ok: true, mime: 'image/jpeg', width: 800, height: 600 });
  assert.deepEqual(detectImage(webp(320, 240)), { ok: true, mime: 'image/webp', width: 320, height: 240 });
});

test('image validation — a fake, truncated or corrupt file is refused', () => {
  assert.deepEqual(detectImage(fakePng()), { ok: false, reason: 'corrupt' });
  assert.deepEqual(detectImage(truncatedPng()), { ok: false, reason: 'corrupt' });
  assert.deepEqual(detectImage(corruptCrcPng()), { ok: false, reason: 'corrupt' });
  assert.deepEqual(detectImage(Buffer.from('<html>hello</html>')), { ok: false, reason: 'unsupported' });
  // A JPEG signature alone, with no frame header, is corrupt.
  assert.deepEqual(detectImage(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), { ok: false, reason: 'corrupt' });
});

test('image validation — pixel limits reject a decompression-bomb header', () => {
  assert.equal(withinPixelLimit(10000, 4000), true);
  assert.equal(withinPixelLimit(10001, 10), false);
  assert.equal(withinPixelLimit(9000, 9000), false); // 81 MP
  assert.equal(withinPixelLimit(0, 100), false);
});

test('decodePhotoPart — accepts a real image and rejects each failure reason', () => {
  const accepted = decodePhotoPart({ data: png(10, 10).toString('base64') });
  assert.equal(accepted.mime, 'image/png');

  assert.equal(reason(() => decodePhotoPart({ data: '' })), 'missing');
  assert.equal(reason(() => decodePhotoPart({ data: 'not*base64' })), 'invalid');
  assert.equal(reason(() => decodePhotoPart({ data: Buffer.from('<html>').toString('base64') })), 'unsupported');
  assert.equal(reason(() => decodePhotoPart({ data: fakePng().toString('base64') })), 'corrupt');
  assert.equal(reason(() => decodePhotoPart({ data: png(20000, 20000).toString('base64') })), 'dimensions');
  assert.equal(
    reason(() => decodePhotoPart({ data: Buffer.alloc(PHOTO_MAX_BYTES + 1).toString('base64') })),
    'too_large'
  );
  // A declared type that contradicts the bytes is refused.
  assert.equal(
    reason(() => decodePhotoPart({ data: 'data:image/jpeg;base64,' + png(10, 10).toString('base64') })),
    'mime_mismatch'
  );
  // A matching declared type is accepted.
  const typed = decodePhotoPart({ data: 'data:image/png;base64,' + png(10, 10).toString('base64') });
  assert.equal(typed.mime, 'image/png');
});
