'use strict';
/*
 * Student-photo upload progress.
 *
 * The percentage must come from the browser's own upload byte count, the state
 * must not claim success before the server answered, and a second click must
 * never start a second request. These tests drive the state machine with a fake
 * sender, so every state is reached deliberately instead of by waiting.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

require(path.join(__dirname, '..', 'src', 'core', 'util.js'));
require(path.join(__dirname, '..', 'src', 'core', 'student-photo.js'));
require(path.join(__dirname, '..', 'src', 'core', 'photo-upload.js'));

const CM = globalThis.CM;
const P = CM.photoUpload;

const tick = () => new Promise((resolve) => setImmediate(resolve));
const MB = 1024 * 1024;

test('upload progress — the percentage is the real share of the body', () => {
  assert.equal(P.percentOf(0, 100), 0);
  assert.equal(P.percentOf(21, 50), 42);
  assert.equal(P.percentOf(1, 3), 33);
  assert.equal(P.percentOf(999, 1000), 100);
  assert.equal(P.percentOf(100, 100), 100);
  // A browser that overshoots is clamped, never shown above 100%.
  assert.equal(P.percentOf(120, 100), 100);
});

test('upload progress — an unknown total never becomes a percentage', () => {
  assert.equal(P.percentOf(10, 0), null);
  assert.equal(P.percentOf(10, undefined), null);
  assert.equal(P.percentOf(NaN, 10), null);
  assert.equal(P.percentOf(-5, 10), null);

  const view = P.describe({ phase: 'uploading', percent: null, loaded: 900, total: 0, size: 5 * MB });
  assert.equal(view.percentText, '');
  assert.equal(view.sizeText, '');
  assert.equal(view.width, 0);
  assert.match(view.message, /در حال بارگذاری عکس/);
});

test('upload progress — the sent size is the file the teacher chose', () => {
  assert.equal(P.sentBytes(0, 100, 5 * MB), 0);
  assert.equal(P.sentBytes(50, 100, 5 * MB), Math.round(2.5 * MB));
  assert.equal(P.sentBytes(100, 100, 5 * MB), 5 * MB);
  assert.equal(P.sentBytes(10, 0, 5 * MB), null);
  assert.equal(P.sentBytes(10, 100, 0), null);

  const view = P.describe({ phase: 'uploading', percent: 42, loaded: 420, total: 1000, size: 5 * MB });
  assert.equal(view.width, 42);
  assert.equal(view.percentText, '۴۲٪');
  assert.equal(view.sizeText, '۲٫۱ از ۵ مگابایت');
});

test('upload progress — a chosen file is "ready", not "sent"', () => {
  const view = P.describe({ phase: 'ready', size: 2 * MB });
  assert.equal(view.message, 'آماده بارگذاری عکس');
  assert.equal(view.percentText, '');
  assert.equal(view.sizeText, '۲٫۰ مگابایت');
  assert.equal(view.width, 0);
});

test('upload progress — several real progress events move the bar and never claim success', async () => {
  let hooks = null;
  let finish = null;
  const upload = P.create({
    send: (received) => {
      hooks = received;
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
  });

  const promise = upload.start({ size: 5 * MB });
  await tick();
  assert.equal(upload.busy(), true);
  assert.equal(upload.snapshot().phase, 'uploading');

  hooks.onProgress({ loaded: 0, total: 1000 });
  assert.equal(upload.snapshot().percent, 0);
  hooks.onProgress({ loaded: 210, total: 1000 });
  assert.equal(upload.snapshot().percent, 21);
  hooks.onProgress({ loaded: 420, total: 1000 });
  assert.equal(upload.snapshot().percent, 42);
  assert.equal(upload.snapshot().phase, 'uploading');

  // 100% of the bytes is still not a stored photo.
  hooks.onProgress({ loaded: 1000, total: 1000 });
  assert.equal(upload.snapshot().percent, 100);
  assert.equal(upload.snapshot().phase, 'uploading');
  assert.match(upload.describe().message, /در حال بارگذاری عکس/);

  hooks.onUploadComplete();
  assert.equal(upload.snapshot().phase, 'sent');
  assert.match(upload.describe().message, /در حال ثبت عکس/);
  assert.equal(upload.busy(), true, 'the response is still pending');

  finish({ hasPhoto: true });
  await promise;
  assert.equal(upload.snapshot().phase, 'success');
  assert.match(upload.describe().message, /با موفقیت ثبت شد/);
  assert.equal(upload.busy(), false);
});

test('upload progress — a repeated start never sends a second request', async () => {
  let calls = 0;
  let finish = null;
  const upload = P.create({
    send: () => {
      calls += 1;
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
  });

  const first = upload.start({ size: MB });
  const second = upload.start({ size: MB });
  assert.equal(first, second, 'the running upload is returned, not restarted');
  await tick();
  assert.equal(calls, 1);
  assert.equal(upload.busy(), true);

  finish({ ok: true });
  await first;
  assert.equal(calls, 1);
});

test('upload progress — a failure restores the state and allows a retry', async () => {
  let calls = 0;
  const upload = P.create({
    send: () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('شبکه قطع شد')) : Promise.resolve({ hasPhoto: true });
    }
  });

  await assert.rejects(() => upload.start({ size: MB }), /شبکه قطع شد/);
  assert.equal(upload.snapshot().phase, 'error');
  assert.equal(upload.busy(), false, 'a failure never leaves the form locked');
  assert.match(upload.describe().message, /ناموفق بود/);

  await upload.start({ size: MB });
  assert.equal(calls, 2, 'a retry is a new request');
  assert.equal(upload.snapshot().phase, 'success');
});

test('upload progress — cancelling aborts the request and reports it', async () => {
  let aborted = false;
  let rejectSend = null;
  const upload = P.create({
    send: () => {
      const pending = new Promise((resolve, reject) => {
        rejectSend = reject;
      });
      pending.abort = () => {
        aborted = true;
        const error = new Error('لغو شد');
        error.code = 'ABORTED';
        rejectSend(error);
      };
      return pending;
    }
  });

  const promise = upload.start({ size: MB });
  await tick();
  assert.equal(upload.cancel(), true);
  await assert.rejects(() => promise, (error) => error.code === 'ABORTED');
  assert.equal(aborted, true);
  assert.equal(upload.snapshot().phase, 'cancelled');
  assert.match(upload.describe().message, /لغو شد/);
  assert.equal(upload.busy(), false);
  assert.equal(upload.cancel(), false, 'nothing is left to cancel');
});
