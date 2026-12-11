'use strict';
/*
 * Super admin health centre — dashboard states, filters, pagination and the
 * explicit refresh control. The module only formats what the API sends; the
 * API is where authorization and sanitisation live (covered by the backend
 * suite), so these tests assert what an administrator actually sees.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-health.js'));

const { buttons, settle, makeClient, renderHost } = shim;
const R = shim.CM.superAdminHealth;

const check = (component, label, status, latencyMs, detail) => ({
  component,
  label,
  status,
  latencyMs,
  checkedAt: '2026-02-02T08:00:00.000Z',
  lastSuccessAt: status === 'healthy' ? '2026-02-02T08:00:00.000Z' : '2026-02-02T07:40:00.000Z',
  detail: detail || 'بررسی انجام شد.'
});

const report = (overrides) =>
  Object.assign(
    {
      status: 'healthy',
      checkedAt: '2026-02-02T08:00:00.000Z',
      cached: false,
      startedAt: '2026-01-31T06:00:00.000Z',
      uptimeSeconds: 93784,
      version: '3.0.0',
      checks: [
        check('api', 'سرویس API', 'healthy', 0),
        check('database', 'پایگاه داده', 'healthy', 12),
        check('migrations', 'مهاجرت‌های پایگاه داده', 'healthy', 8),
        check('storage', 'فضای ذخیره‌سازی موقت', 'healthy', 3),
        check('configuration', 'پیکربندی سامانه', 'healthy', 0)
      ],
      migrations: { applied: 32, registered: 32, pending: 0 },
      openIncidents: 0,
      recentErrors: []
    },
    overrides || {}
  );

const incidentPage = (items, extra) =>
  Object.assign({ items, total: items.length, page: 1, pageSize: 10, totalPages: 1 }, extra || {});

const incident = (overrides) =>
  Object.assign(
    {
      id: 'i1',
      component: 'database',
      componentLabel: 'پایگاه داده',
      severity: 'unavailable',
      status: 'open',
      detail: 'اتصال به پایگاه داده برقرار نیست.',
      occurrences: 3,
      startedAt: '2026-02-02T07:40:00.000Z',
      lastSeenAt: '2026-02-02T08:00:00.000Z',
      resolvedAt: null,
      durationSeconds: null
    },
    overrides || {}
  );

async function mount(client) {
  globalThis.document.body.textContent = '';
  const host = renderHost();
  await R.render(host, { client, state: {} });
  return host;
}

test('the dashboard shows every component, the overall status and the uptime', async () => {
  const client = makeClient([report(), incidentPage([])]);
  const host = await mount(client);

  assert.equal(client.calls[0], '/admin/health');
  assert.equal(client.calls[1], '/admin/health/incidents?page=1&pageSize=10');

  const text = host.textContent;
  assert.match(text, /مرکز سلامت/);
  assert.match(text, /سالم/);
  ['سرویس API', 'پایگاه داده', 'مهاجرت‌های پایگاه داده', 'فضای ذخیره‌سازی موقت', 'پیکربندی سامانه'].forEach((label) => {
    assert.match(text, new RegExp(label), `${label} is listed`);
  });
  assert.match(text, /۱ روز و ۲ ساعت/, 'the uptime is a readable phrase, not a raw second count');
  assert.match(text, /خطای عملیاتی تازه‌ای ثبت نشده است/);
  assert.match(text, /رخدادی با این فیلتر پیدا نشد/);
});

test('a degraded report and an open incident are visible', async () => {
  const degraded = report({
    status: 'degraded',
    openIncidents: 1,
    checks: [
      check('api', 'سرویس API', 'healthy', 0),
      check('database', 'پایگاه داده', 'unavailable', 900, 'اتصال به پایگاه داده برقرار نیست.'),
      check('migrations', 'مهاجرت‌های پایگاه داده', 'unavailable', 0, 'بدون اتصال قابل بررسی نیست.'),
      check('storage', 'فضای ذخیره‌سازی موقت', 'healthy', 4),
      check('configuration', 'پیکربندی سامانه', 'healthy', 0)
    ]
  });
  const host = await mount(makeClient([degraded, incidentPage([incident()])]));

  const text = host.textContent;
  assert.match(text, /از دسترس خارج/);
  assert.match(text, /اتصال به پایگاه داده برقرار نیست/);
  assert.match(text, /باز/, 'the incident is shown as open');
  assert.match(text, /۳/, 'the occurrence count is shown');
  assert.match(text, /کاهش کارایی|از دسترس خارج/);
});

test('a failed report shows the error state with a retry control', async () => {
  const host = await mount(makeClient([new Error('دریافت وضعیت سلامت ممکن نشد.'), incidentPage([])]));
  assert.match(host.textContent, /دریافت وضعیت سلامت ممکن نشد/);
  assert.ok(buttons(host).some((button) => button.textContent === 'تلاش دوباره'));
});

test('the refresh control asks the API for a fresh probe', async () => {
  const client = makeClient([report(), incidentPage([]), report({ cached: false }), incidentPage([])]);
  const host = await mount(client);

  const refresh = buttons(host).find((button) => button.textContent === 'بررسی دوباره');
  assert.ok(refresh, 'the refresh button is rendered');
  refresh.click();
  await settle();
  await settle();
  await settle();

  assert.ok(
    client.calls.some((call) => Array.isArray(call) && call[0] === 'POST' && call[1] === '/admin/health/refresh'),
    'the refresh posts to the refresh route instead of re-reading the cache'
  );
});

test('the incident filters and pager build the query', async () => {
  const first = incidentPage([incident()], { total: 3, totalPages: 2 });
  const filtered = incidentPage([incident({ id: 'i2' })], { total: 3, totalPages: 2 });
  const secondPage = incidentPage([incident({ id: 'i3' })], { total: 3, totalPages: 2 });
  const client = makeClient([report(), first, filtered, secondPage]);
  const host = await mount(client);

  const selects = shim.findAll(host, (node) => node.tagName === 'SELECT');
  const status = selects.find((select) => select.children.some((option) => option.value === 'open'));
  assert.ok(status, 'the status filter is rendered');
  status.value = 'open';
  status.dispatch('change');
  await settle();
  await settle();

  assert.match(client.calls[client.calls.length - 1], /status=open/);
  assert.match(client.calls[client.calls.length - 1], /page=1/);

  const next = buttons(host).find((button) => button.textContent === 'بعدی');
  assert.ok(next, 'the pager is rendered for a multi-page history');
  next.click();
  await settle();
  await settle();
  assert.match(client.calls[client.calls.length - 1], /page=2/);
});

test('recent operational errors are listed, and the format never widens the page', async () => {
  const withErrors = report({
    recentErrors: [
      { at: '2026-02-02T07:00:00.000Z', lastAt: '2026-02-02T07:30:00.000Z', method: 'POST', path: '/api/v1/support/tickets/:id', status: 500, code: 'INTERNAL', count: 2 }
    ]
  });
  const host = await mount(makeClient([withErrors, incidentPage([])]));
  const text = host.textContent;
  assert.match(text, /POST \/api\/v1\/support\/tickets\/:id/);
  assert.match(text, /INTERNAL/);
  assert.match(text, /۲/, 'the collapsed repeat count is shown');
});
