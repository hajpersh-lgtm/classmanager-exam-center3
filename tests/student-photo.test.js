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
  assert.match(P.STANDARD_PROMPT, /تغییر چهره/);
  assert.match(P.STANDARD_PROMPT, /برش مربعی/);
  // The prompt is copyable text only: no request, no key, no endpoint.
  assert.ok(!/api|http|fetch|key/i.test(P.STANDARD_PROMPT));
});
