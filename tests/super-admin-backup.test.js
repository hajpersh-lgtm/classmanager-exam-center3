'use strict';
/*
 * Super Admin Backup & Restore Center — dashboard, history actions, the staged
 * restore dialog and the reason/password requirements.
 *
 * These tests assert what an administrator sees and which requests the panel
 * sends. Authorization, integrity and the real restore are covered against
 * PostgreSQL by backend/src/test/backup-restore.test.ts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-backup.js'));

const { buttons, findAll, settle, makeClient, renderHost } = shim;
const R = shim.CM.superAdminBackup;

function record(overrides) {
  return Object.assign(
    {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'full',
      trigger: 'manual',
      status: 'completed',
      stage: 'completed',
      progress: 100,
      createdAt: '2026-12-10T09:00:00.000Z',
      startedAt: '2026-12-10T09:00:00.000Z',
      completedAt: '2026-12-10T09:00:02.000Z',
      verifiedAt: '2026-12-10T09:00:03.000Z',
      expiresAt: null,
      sizeBytes: 2 * 1024 * 1024,
      schemaVersion: 1700000003300,
      appVersion: '3.0.0',
      engine: 'postgresql',
      engineVersion: '16.16',
      format: 'xdars-backup',
      formatVersion: 1,
      encryption: { algorithm: 'aes-256-gcm', keyId: 'abc123def456' },
      verified: true,
      downloadCount: 0,
      tableCounts: { users: 2, students: 1 },
      manifest: {
        tables: [
          { name: 'users', rows: 2, checksum: 'a'.repeat(64) },
          { name: 'students', rows: 1, checksum: 'b'.repeat(64) }
        ],
        assets: [{ table: 'student_photos', column: 'original_data', rows: 1, bytes: 4096 }],
        excluded: [{ name: 'refresh_sessions', reason: 'Active session hashes.' }]
      },
      error: null
    },
    overrides || {}
  );
}

function overview(overrides) {
  return Object.assign(
    {
      settings: {
        retentionDays: 14,
        keepMinimum: 3,
        scheduleEnabled: true,
        scheduleIntervalHours: 24,
        lastScheduledAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      latest: record(),
      counts: { total: 2, verified: 1, failed: 1, corrupted: 0 },
      storageBytes: 3 * 1024 * 1024,
      active: null,
      activeRestore: null,
      environment: 'development',
      keyConfigured: true,
      keyId: 'abc123def456',
      schemaVersion: 1700000003300,
      appVersion: '3.0.0',
      nextScheduledAt: '2026-12-11T00:00:00.000Z',
      downloadTtlSeconds: 300
    },
    overrides || {}
  );
}

function page(items) {
  return { items: items || [record()], total: (items || [record()]).length, page: 1, pageSize: 20, totalPages: 1 };
}

async function mount(client, state) {
  globalThis.document.body.textContent = '';
  const host = renderHost();
  await R.render(host, { client, state: state || {} });
  return host;
}

function inputByPlaceholder(placeholder) {
  return findAll(globalThis.document.body, (node) => node.tagName === 'INPUT' && node.getAttribute('placeholder') === placeholder)[0];
}

function textarea() {
  return findAll(globalThis.document.body, (node) => node.tagName === 'TEXTAREA')[0];
}

test('the dashboard shows the latest recovery point, integrity state and every action', async () => {
  const client = makeClient([overview(), page(), { items: [] }]);
  const host = await mount(client);

  assert.deepEqual(client.calls, [
    '/admin/backups/overview',
    '/admin/backups?page=1&pageSize=20',
    '/admin/backups/restores?limit=10'
  ]);
  const text = host.textContent;
  assert.match(text, /آخرین نقطهٔ بازیابی معتبر/);
  assert.match(text, /کامل و تأییدشده/);
  assert.match(text, /۲ مگابایت/);
  assert.match(text, /زمان‌بندی خودکار/);
  assert.match(text, /AES-256-GCM/);
  ['ایجاد پشتیبان کامل', 'جزئیات', 'بررسی صحت', 'دریافت', 'بازیابی', 'حذف'].forEach((label) => {
    assert.ok(buttons(host).some((button) => button.textContent === label), `${label} is available`);
  });
});

test('a missing encryption key is shown as a blocking warning', async () => {
  const client = makeClient([overview({ keyConfigured: false, keyId: '' }), page([]), { items: [] }]);
  const host = await mount(client);
  assert.match(host.textContent, /کلید رمزنگاری پشتیبان روی سرور تنظیم نشده است/);
});

test('creating a backup posts the request and reports live progress', async () => {
  const running = record({ status: 'running', stage: 'table:users', progress: 45, verified: false, verifiedAt: null });
  const client = makeClient([
    overview(),
    page(),
    { items: [] },
    // The create request, then the refreshed overview/list/jobs.
    { id: running.id, status: 'queued' },
    overview({ active: running }),
    page([running]),
    { items: [] }
  ]);
  const host = await mount(client);
  const create = buttons(host).find((button) => button.textContent === 'ایجاد پشتیبان کامل');
  create.click();
  await settle();
  await settle();
  await settle();

  assert.ok(client.calls.some((call) => Array.isArray(call) && call[0] === 'POST' && call[1] === '/admin/backups'));
  assert.match(host.textContent, /پشتیبان‌گیری در جریان/);
  assert.match(host.textContent, /۴۵٪/);
});

test('the restore dialog shows the stages, warnings and requires reason, password and the exact target', async () => {
  const backup = record();
  const preflight = {
    backup,
    environment: 'development',
    appVersion: '3.0.0',
    schemaVersion: 1700000003300,
    compatible: true,
    blockers: [],
    warnings: ['پس از بازیابی، همهٔ نشست‌های کاربران بسته می‌شود.'],
    requiresProductionConfirmation: false,
    safetyBackupRequired: true,
    cutover: 'transactional',
    exclusions: backup.manifest.excluded
  };
  const client = makeClient([
    overview({ latest: backup }),
    page([backup]),
    { items: [] },
    preflight,
    { token: 'reauth-token' },
    { id: 'job-1', status: 'queued' },
    overview(),
    page([backup]),
    { items: [{ id: 'job-1', backupId: backup.id, status: 'running', stage: 'safety_backup', progress: 20, validation: {}, error: null, createdAt: '2026-12-10T09:05:00.000Z' }] }
  ]);
  const host = await mount(client);

  buttons(host).find((button) => button.textContent === 'بازیابی').click();
  await settle();
  await settle();

  assert.ok(client.calls.some((call) => call === `/admin/backups/${backup.id}/restore-preflight`));
  const modalText = globalThis.document.body.textContent;
  assert.match(modalText, /بازیابی از پشتیبان/);
  assert.match(modalText, /تهیهٔ نسخهٔ ایمنی/);
  assert.match(modalText, /تعویض اتمی/);
  assert.match(modalText, /همهٔ نشست‌های کاربران بسته می‌شود/);

  const confirm = buttons(globalThis.document.body).find((button) => button.textContent === 'آغاز بازیابی');
  assert.ok(confirm);
  assert.equal(confirm.getAttribute('disabled'), null);

  // Missing reason, password and target are refused before any request.
  confirm.click();
  await settle();
  assert.match(globalThis.document.body.textContent, /دلیل بازیابی را بنویسید/);
  assert.equal(client.calls.filter((call) => Array.isArray(call) && call[1] && call[1].includes('/restore')).length, 0);

  textarea().value = 'بازگردانی پس از خرابی آزمایشی داده';
  findAll(globalThis.document.body, (node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'password')[0].value = 'Secret123!';
  inputByPlaceholder('نام محیط را دقیقاً بنویسید').value = 'development';
  confirm.click();
  await settle();
  await settle();
  await settle();

  const restoreCall = client.calls.find((call) => Array.isArray(call) && call[1] === `/admin/backups/${backup.id}/restore`);
  assert.ok(restoreCall, 'the restore request was sent');
  assert.equal(restoreCall[2].reason, 'بازگردانی پس از خرابی آزمایشی داده');
  assert.equal(restoreCall[2].target, 'development');
  assert.equal(restoreCall[3].headers['x-admin-reauth'], 'reauth-token');
});

test('an incompatible backup cannot be restored', async () => {
  const backup = record({ status: 'corrupted', verified: false, verifiedAt: null });
  const preflight = {
    backup,
    environment: 'development',
    appVersion: '3.0.0',
    schemaVersion: 1700000003300,
    compatible: false,
    blockers: ['این پشتیبان کامل یا تأییدشده نیست.'],
    warnings: [],
    requiresProductionConfirmation: false,
    safetyBackupRequired: true,
    cutover: 'transactional',
    exclusions: []
  };
  const client = makeClient([overview({ latest: null }), page([backup]), { items: [] }, preflight]);
  const host = await mount(client);
  buttons(host).find((button) => button.textContent === 'بازیابی').click();
  await settle();
  await settle();

  const confirm = buttons(globalThis.document.body).find((button) => button.textContent === 'آغاز بازیابی');
  assert.ok(confirm);
  assert.notEqual(confirm.getAttribute('disabled'), null);
  assert.match(globalThis.document.body.textContent, /این پشتیبان قابل بازیابی نیست/);
});

test('deleting a backup requires a written reason and the administrator password', async () => {
  const backup = record();
  const client = makeClient([
    overview(),
    page([backup]),
    { items: [] },
    { token: 'reauth-token' },
    { ok: true },
    overview(),
    page([]),
    { items: [] }
  ]);
  const host = await mount(client);
  buttons(host).find((button) => button.textContent === 'حذف').click();
  await settle();

  const confirm = buttons(globalThis.document.body).find((button) => button.textContent === 'حذف کن');
  assert.ok(confirm);
  confirm.click();
  await settle();
  assert.match(globalThis.document.body.textContent, /دلیل این عملیات را بنویسید/);
  assert.equal(client.calls.some((call) => Array.isArray(call) && call[0] === 'DELETE'), false);

  textarea().value = 'حذف نسخهٔ تکراری آزمایشی';
  findAll(globalThis.document.body, (node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'password')[0].value = 'Secret123!';
  confirm.click();
  await settle();
  await settle();
  await settle();

  const removeCall = client.calls.find((call) => Array.isArray(call) && call[0] === 'DELETE');
  assert.ok(removeCall, 'the delete request was sent');
  assert.equal(removeCall[1], `/admin/backups/${backup.id}`);
  assert.equal(removeCall[2].reason, 'حذف نسخهٔ تکراری آزمایشی');
  assert.equal(removeCall[3].headers['x-admin-reauth'], 'reauth-token');
});

test('the details dialog lists included tables, binary assets and exclusions', async () => {
  const client = makeClient([overview(), page([record()]), { items: [] }]);
  const host = await mount(client);
  buttons(host).find((button) => button.textContent === 'جزئیات').click();
  await settle();
  const text = globalThis.document.body.textContent;
  assert.match(text, /جدول‌های موجود در پشتیبان/);
  assert.match(text, /student_photos\.original_data/);
  assert.match(text, /refresh_sessions/);
  assert.match(text, /کلید abc123def456/);
});
