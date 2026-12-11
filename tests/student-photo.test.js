'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { CM } = require('./support/harness');

require(path.join(__dirname, '..', 'src', 'core', 'student-photo.js'));

test('student photo — file rules mirror the server contract', () => {
  const P = CM.studentPhoto;
  assert.equal(P.MAX_BYTES, 5 * 1024 * 1024);
  assert.equal(P.STANDARD_SIZE, 512);

  assert.equal(P.validateFile({ size: 1024, type: 'image/png' }).ok, true);
  assert.equal(P.validateFile({ size: 1024, type: 'image/jpeg' }).ok, true);
  assert.equal(P.validateFile({ size: 1024, type: 'image/webp' }).ok, true);

  const wrongType = P.validateFile({ size: 1024, type: 'text/html' });
  assert.equal(wrongType.ok, false);
  assert.match(wrongType.message, /JPEG/);

  assert.equal(P.validateFile({ size: 0, type: 'image/png' }).ok, false);
  assert.equal(P.validateFile({ size: P.MAX_BYTES + 1, type: 'image/png' }).ok, false);
  assert.equal(P.validateFile(null).ok, false);

  // A renamed non-image that still claims an image type is caught by its extension.
  assert.equal(P.validateFile({ size: 1024, type: 'image/png', name: 'photo.html' }).ok, false);
  assert.equal(P.validateFile({ size: 1024, type: 'image/png', name: 'photo.png' }).ok, true);
});

test('student photo — pixel limits match the server guard', () => {
  const P = CM.studentPhoto;
  assert.equal(P.MAX_DIMENSION, 10000);
  assert.equal(P.MAX_PIXELS, 40000000);
  assert.equal(P.withinPixelLimit(512, 512), true);
  assert.equal(P.withinPixelLimit(10000, 4000), true);
  assert.equal(P.withinPixelLimit(10001, 10), false);
  assert.equal(P.withinPixelLimit(9000, 9000), false);
  assert.equal(P.withinPixelLimit(0, 100), false);
});

test('student photo — the standardized copy is a centre-cropped square', () => {
  const wide = CM.studentPhoto.squareCrop(1200, 800, 512);
  assert.deepEqual(wide, { sx: 200, sy: 0, side: 800, outputSize: 512 });

  const tall = CM.studentPhoto.squareCrop(600, 900, 512);
  assert.deepEqual(tall, { sx: 0, sy: 150, side: 600, outputSize: 512 });

  const square = CM.studentPhoto.squareCrop(512, 512, 512);
  assert.deepEqual(square, { sx: 0, sy: 0, side: 512, outputSize: 512 });
});

test('student photo — consent and standardization prompt are present and never call AI', () => {
  const P = CM.studentPhoto;
  assert.match(P.CONSENT_TEXT, /رضایت/);
  assert.match(P.CONSENT_TEXT, /خصوصی/);
  assert.match(P.CONSENT_TEXT, /نشانی عمومی ندارد/);
  // The ready-to-use prompt asks for the school portrait without ever changing
  // who the student is: framing, white clothing, grooming, clean background and
  // (for girls) full hijab, while the real face stays untouched.
  assert.match(P.STANDARD_PROMPT, /رو به دوربین/);
  assert.match(P.STANDARD_PROMPT, /لباس سفید/);
  assert.match(P.STANDARD_PROMPT, /حجاب کامل/);
  assert.match(P.STANDARD_PROMPT, /موی سر مرتب/);
  assert.match(P.STANDARD_PROMPT, /پس‌زمینهٔ یکدست/);
  assert.match(P.STANDARD_PROMPT, /هویت واقعی/);
  assert.match(P.STANDARD_PROMPT, /تغییر چهره/);
  assert.match(P.STANDARD_PROMPT, /بازسازی/);
  assert.match(P.STANDARD_PROMPT, /برش مربعی/);
  // The prompt is copyable text only: no request, no key, no endpoint.
  assert.ok(!/api|http|fetch|key/i.test(P.STANDARD_PROMPT));
});
