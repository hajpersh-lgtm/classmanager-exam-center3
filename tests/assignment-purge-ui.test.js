'use strict';
/*
 * The teacher's permanent-deletion confirmation (client side).
 *
 * The dialog is the only gate before a destructive request, so these tests
 * drive it the way a teacher does — click "انصراف" or click the destructive
 * button — and assert what the request layer sees: nothing on cancel, exactly
 * one call on confirm (even on a double click), and a dialog that stays open
 * with its buttons usable when the request fails.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'ui', 'assignment-purge.js'));

const P = shim.CM.assignmentPurge;
const CONFIRM_LABEL = 'بله، حذف دائمی آزمون و نتایج';
const CANCEL_LABEL = 'انصراف';

function overlays() {
  return shim.findAll(globalThis.document.body, (node) => node.classList.contains('modal-overlay'));
}

function currentOverlay() {
  const list = overlays();
  return list[list.length - 1];
}

function buttonByText(node, text) {
  return shim
    .findAll(node, (child) => child.tagName === 'BUTTON')
    .find((child) => child.textContent.trim() === text);
}

function toastText() {
  return shim
    .findAll(globalThis.document.body, (node) => node.classList.contains('toast-host'))
    .map((node) => node.textContent)
    .join('\n');
}

test('the warning names what is deleted, what survives and that it is irreversible', async () => {
  const promise = P.confirm({ subtitle: 'آزمون نمونه — کلاس ششم', purge: async () => ({ ok: true }) });
  const overlay = currentOverlay();
  const text = overlay.textContent;

  assert.match(text, /هشدار: حذف دائمی آزمون/);
  assert.match(text, /پاسخ‌های ثبت‌شده، برگه‌های آزمون، نمرات، نتایج و سوابق شرکت دانش‌آموزان/);
  assert.match(text, /این عملیات قابل بازگشت نیست/);
  assert.match(text, /نسخه اصلی آزمون و سؤال‌های موجود در بانک سؤال/);
  assert.match(text, /تخصیص‌های همین آزمون به کلاس‌های دیگر حذف نخواهند شد/);
  assert.match(text, /آیا از حذف دائمی این آزمون و تمام نتایج آن اطمینان دارید؟/);
  assert.match(text, /آزمون نمونه — کلاس ششم/, 'the dialog names the assignment it will delete');
  assert.ok(buttonByText(overlay, CANCEL_LABEL), 'a cancel button exists');
  const confirm = buttonByText(overlay, CONFIRM_LABEL);
  assert.ok(confirm, 'the destructive button exists');
  assert.match(confirm.className, /btn-danger/, 'the destructive button is styled as dangerous');

  // Cancel: the dialog closes and the request layer is never called.
  buttonByText(overlay, CANCEL_LABEL).click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, false);
});

test('cancelling sends no request at all', async () => {
  let calls = 0;
  const promise = P.confirm({ purge: async () => { calls += 1; return { ok: true }; } });
  buttonByText(currentOverlay(), CANCEL_LABEL).click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, false);
  assert.equal(calls, 0, 'cancel must not reach the API');
});

test('confirming sends exactly one request and reports the success message', async () => {
  const calls = [];
  const promise = P.confirm({ purge: async () => { calls.push('purge'); return { ok: true, deleted: true }; } });
  const overlay = currentOverlay();
  const confirm = buttonByText(overlay, CONFIRM_LABEL);
  confirm.click();
  // A second click while the request is in flight must not send a second delete.
  confirm.click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, true);
  assert.equal(calls.length, 1, 'a double click still sends one request');
  assert.match(toastText(), /آزمون و تمام نتایج مرتبط با آن با موفقیت حذف شدند/);
});

test('a failed request keeps the dialog open and usable for a retry', async () => {
  let attempts = 0;
  const failure = 'حذف آزمایشی ناموفق بود یکتا';
  const promise = P.confirm({
    purge: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error(failure);
      return { ok: true };
    }
  });
  const overlay = currentOverlay();
  const confirm = buttonByText(overlay, CONFIRM_LABEL);
  confirm.click();
  await shim.settle();
  await shim.settle();

  assert.equal(confirm.disabled, false, 'the destructive button is usable again after a failure');
  assert.ok(overlay.parentNode, 'the dialog stays open so the teacher can retry or cancel');
  assert.match(toastText(), new RegExp(failure), 'the failure is reported to the teacher');

  confirm.click();
  const outcome = await promise;
  assert.equal(outcome.confirmed, true);
  assert.equal(attempts, 2, 'the retry is a real second attempt');
});
