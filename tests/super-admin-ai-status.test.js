'use strict';
/*
 * Super Admin AI provider status panel (R5). The panel only formats the API's
 * safe status: provider, model, timeout, both server-side gates, aggregate
 * timestamps and a Persian error category. It must distinguish configuration
 * from connectivity and must never show a credential.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-ai.js'));

const { buttons, settle, makeClient, renderHost } = shim;
const R = shim.CM.superAdminAi;

const status = (overrides) =>
  Object.assign(
    {
      provider: 'gemini',
      model: 'gemini-2.0-flash',
      timeoutMs: 2000,
      configured: true,
      enabled: { platform: true, feature: true, effective: true },
      state: 'healthy',
      stateLabel: 'سالم بر پایهٔ آخرین درخواست موفق',
      stateDetail: 'آخرین درخواست ثبت‌شده در ۲۴ ساعت گذشته موفق بوده است.',
      lastSuccessAt: '2026-12-14T08:00:00.000Z',
      lastFailureAt: '2026-12-14T07:00:00.000Z',
      lastError: { code: 'AI_TIMEOUT', label: 'زمان پاسخ ارائه‌دهنده به پایان رسید.' },
      telemetry: { available: true, recentWindowHours: 24 },
      checkedAt: '2026-12-14T09:00:00.000Z'
    },
    overrides || {}
  );

test('a healthy provider shows configuration, connectivity evidence and the last error', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([status()]);
  const host = renderHost();
  await R.renderStatus(host, { client, state: {} });

  assert.equal(client.calls[0], '/admin/ai/status');
  assert.match(host.textContent, /gemini/);
  assert.match(host.textContent, /gemini-2\.0-flash/);
  assert.match(host.textContent, /میلی‌ثانیه/);
  assert.match(host.textContent, /سالم بر پایهٔ آخرین درخواست موفق/);
  assert.match(host.textContent, /فعال/);
  assert.match(host.textContent, /زمان پاسخ ارائه‌دهنده به پایان رسید/);
  assert.match(host.textContent, /هیچ کلید یا مقدار محرمانه‌ای نمایش داده نمی‌شود/);
  assert.doesNotMatch(host.textContent, /sk-/);
});

test('an unconfigured provider renders without any credential or fake state', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    status({
      provider: null,
      model: null,
      configured: false,
      enabled: { platform: true, feature: true, effective: false },
      state: 'not_configured',
      stateLabel: 'پیکربندی نشده',
      stateDetail: 'ارائه‌دهنده یا مدل هوش مصنوعی روی سرور تنظیم نشده است.',
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null
    })
  ]);
  const host = renderHost();
  await R.renderStatus(host, { client, state: {} });
  assert.match(host.textContent, /پیکربندی نشده/);
  assert.match(host.textContent, /غیرفعال/);
  assert.doesNotMatch(host.textContent, /apiKey|AI_API_KEY|secret/i);
});

test('a configured but disabled provider is distinguished from a failure', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    status({
      enabled: { platform: false, feature: true, effective: false },
      state: 'disabled',
      stateLabel: 'پیکربندی‌شده اما غیرفعال',
      stateDetail: 'پیکربندی ارائه‌دهنده کامل است، اما دسترسی خاموش شده است.'
    })
  ]);
  const host = renderHost();
  await R.renderStatus(host, { client, state: {} });
  assert.match(host.textContent, /پیکربندی‌شده اما غیرفعال/);
  assert.match(host.textContent, /تنظیم پلتفرم خاموش/);
});

test('a failing provider shows the Persian error category', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    status({
      state: 'failing',
      stateLabel: 'خطای موقت در آخرین درخواست',
      stateDetail: 'آخرین درخواست ناموفق جدیدتر از آخرین موفقیت است.',
      lastError: { code: 'AI_UNAVAILABLE', label: 'سرویس ارائه‌دهنده در دسترس نبود.' }
    })
  ]);
  const host = renderHost();
  await R.renderStatus(host, { client, state: {} });
  assert.match(host.textContent, /خطای موقت در آخرین درخواست/);
  assert.match(host.textContent, /سرویس ارائه‌دهنده در دسترس نبود/);
});

test('missing telemetry is stated instead of claiming health', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    status({
      state: 'unknown',
      stateLabel: 'نامشخص',
      stateDetail: 'وضعیت عملیاتی از دفتر مصرف قابل خواندن نبود.',
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      telemetry: { available: false, recentWindowHours: 24 }
    })
  ]);
  const host = renderHost();
  await R.renderStatus(host, { client, state: {} });
  assert.match(host.textContent, /نامشخص/);
  assert.match(host.textContent, /دفتر مصرف در دسترس نبود/);
});

test('the refresh action re-reads the status from the API', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    status(),
    status({ state: 'failing', stateLabel: 'خطای موقت در آخرین درخواست' })
  ]);
  const host = renderHost();
  await R.renderStatus(host, { client, state: {} });
  assert.equal(client.calls.length, 1);
  const refresh = buttons(host).find((button) => button.textContent.includes('به‌روزرسانی وضعیت'));
  assert.ok(refresh, 'the refresh button is rendered');
  refresh.click();
  await settle();
  await settle();
  assert.equal(client.calls.length, 2);
  assert.match(host.textContent, /خطای موقت در آخرین درخواست/);
});
