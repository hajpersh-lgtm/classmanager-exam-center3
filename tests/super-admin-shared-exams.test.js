'use strict';
/*
 * Super admin — shared exam bank administration.
 *
 * Pins the pure request builders (filters, sort, the moderation payload) and the
 * screen behaviour a UI change could silently break: the server query, the
 * loading/empty/error/retry states, the detail view (owner, versions,
 * recipients, usage) and the moderation dialog that collects both the written
 * reason and the scoped re-authentication.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-shared-exams.js'));

const { CM, findAll, byClass, buttons, settle, makeClient, renderHost } = shim;
const B = CM.superAdminSharedExams;

const directoryPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  counts: { all: items.length, published: items.length, withdrawn: 0, removed: 0, revoked: 0 }
}, extra || {});

const examRow = (overrides) => Object.assign({
  id: 'e1',
  title: 'آزمون ریاضی پایه ششم',
  grade: 'ششم',
  field: '',
  subject: 'ریاضی',
  chapter: 'کسر',
  topic: 'جمع',
  examType: 'graded',
  difficulty: 'متوسط',
  durationMinutes: 60,
  questionCount: 10,
  totalScore: 20,
  status: 'published',
  publicationState: 'active',
  moderationStatus: '',
  currentVersion: 2,
  importCount: 3,
  publishedAt: '2026-02-02T08:00:00.000Z',
  designerName: 'سارا کریمی',
  owner: { id: 'u1', name: 'سارا کریمی' },
  workspace: { id: 'w1', name: 'فضای الف' }
}, overrides || {});

const examDetail = (overrides) => Object.assign(examRow(), {
  description: 'آزمون نوبت دوم',
  recipientCount: 2,
  moderationReason: '',
  usage: { recipients: 2, copies: 3, attempts: 5, assignments: 2 },
  updates: { pending: 0, accepted: 1, declined: 0 },
  versions: [
    { id: 'v2', version: 2, title: 'آزمون ریاضی پایه ششم', status: 'published', questionCount: 10, totalScore: 20, durationMinutes: 60, publishedAt: '2026-02-02T08:00:00.000Z', current: true },
    { id: 'v1', version: 1, title: 'آزمون ریاضی پایه ششم', status: 'published', questionCount: 8, totalScore: 16, durationMinutes: 60, publishedAt: '2026-01-02T08:00:00.000Z', current: false }
  ],
  recipients: [
    { id: 'i1', workspaceId: 'w2', workspaceName: 'فضای ب', examId: 'copy1', versionNumber: 2, importedByName: 'معلم ب', importedAt: '2026-02-03T08:00:00.000Z' }
  ],
  preview: { totalScore: 20, durationMinutes: 60, settings: {}, questions: [{ position: 1, type: 'mcq', text: 'حاصل ۲+۲ چند است؟', points: 2, optionCount: 4 }] }
}, overrides || {});

function resetBody() {
  globalThis.document.body.textContent = '';
}

test('the directory query keeps real filters, the sort and the page', () => {
  assert.equal(B.buildQuery({}), '?sort=publishedAt&order=desc');
  const query = B.buildQuery({ q: ' کسر ', status: 'published', grade: 'ششم', sort: 'title:asc', page: 2, pageSize: 20 });
  assert.match(query, /^\?/);
  assert.match(query, /q=%DA%A9%D8%B3%D8%B1/, 'the search text is trimmed and encoded');
  assert.match(query, /status=published/);
  assert.match(query, /grade=/);
  assert.match(query, /sort=title&order=asc/);
  assert.match(query, /page=2/);
  assert.equal(query.includes('moderation='), false, 'a cleared select is dropped');
});

test('the moderation request requires a reason only for a revocation', () => {
  const missing = B.moderationRequest({ id: 'e1' }, 'revoke', '  ');
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /دلیل/);
  assert.equal(missing.path, '/admin/shared-exams/e1/moderate');
  assert.equal(missing.scope, 'exam.moderate');

  const revoked = B.moderationRequest({ id: 'e1' }, 'revoke', ' محتوای نامناسب ');
  assert.deepEqual(revoked.body, { action: 'revoke', reason: 'محتوای نامناسب' });
  assert.equal(revoked.ok, true);

  const restored = B.moderationRequest({ id: 'e1' }, 'restore', '');
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.body, { action: 'restore', reason: '' });

  assert.equal(B.moderationRequest({ id: 'e1' }, 'delete', 'x').ok, false);
});

test('status and moderation labels are the expected Persian wording', () => {
  assert.equal(B.statusMeta('published').label, 'منتشرشده');
  assert.equal(B.statusMeta('withdrawn').label, 'لغو انتشار');
  assert.equal(B.moderationMeta('revoked').label, 'لغوشده توسط مدیر');
  assert.equal(B.moderationMeta('').label, 'بدون تصمیم مدیریتی');
  assert.equal(B.canRevoke({ status: 'published', moderationStatus: '' }), true);
  assert.equal(B.canRevoke({ status: 'withdrawn', moderationStatus: 'revoked' }), false);
  assert.equal(B.canRestore({ moderationStatus: 'revoked' }), true);
  assert.equal(B.canRestore({ moderationStatus: '' }), false);
});

test('the directory asks the server for one page and renders the real rows', async () => {
  resetBody();
  const client = makeClient([directoryPage([examRow(), examRow({ id: 'e2', title: 'آزمون علوم', owner: { id: 'u2', name: 'رضا احمدی' } })])]);
  const host = renderHost();
  await B.render(host, { client, state: {} });

  assert.deepEqual(client.calls, ['/admin/shared-exams?sort=publishedAt&order=desc&page=1&pageSize=20']);
  const text = host.textContent;
  assert.match(text, /آزمون ریاضی پایه ششم/);
  assert.match(text, /سارا کریمی/);
  assert.match(text, /آزمون علوم/);
  assert.match(text, /۱۰ سؤال/);
  assert.ok(byClass(host, 'chip-btn').length >= 4, 'the status chips are drawn');
});

test('an empty result shows a meaningful empty state', async () => {
  resetBody();
  const client = makeClient([directoryPage([])]);
  const host = renderHost();
  await B.render(host, { client, state: {} });
  assert.match(host.textContent, /آزمونی با این فیلتر پیدا نشد/);
});

test('a failed load shows the error and a working retry', async () => {
  resetBody();
  const client = makeClient([new Error('اتصال برقرار نیست'), directoryPage([examRow()])]);
  const host = renderHost();
  await B.render(host, { client, state: {} });
  assert.match(host.textContent, /اتصال برقرار نیست/);
  const retry = buttons(host).find((button) => button.textContent.includes('تلاش دوباره'));
  assert.ok(retry, 'the retry button exists');
  retry.click();
  await settle();
  assert.equal(client.calls.length, 2);
  assert.match(host.textContent, /آزمون ریاضی پایه ششم/);
});

test('search, status and the status chips are sent to the server', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([examRow()]),
    directoryPage([examRow()]),
    directoryPage([examRow()]),
    directoryPage([examRow()])
  ]);
  const host = renderHost();
  await B.render(host, { client, state: {} });

  const search = findAll(host, (child) => child.tagName === 'INPUT')[0];
  search.value = 'کسر';
  search.dispatch('change');
  await settle();
  assert.match(client.calls[1], /q=%DA%A9%D8%B3%D8%B1/);

  const selects = findAll(host, (child) => child.tagName === 'SELECT');
  selects[0].value = 'withdrawn';
  selects[0].dispatch('change');
  await settle();
  assert.match(client.calls[2], /status=withdrawn/);

  const chip = byClass(host, 'chip-btn').find((node) => node.textContent.includes('لغو انتشار'));
  assert.ok(chip);
  chip.click();
  await settle();
  assert.match(client.calls[3], /status=withdrawn/);
});

test('the detail view shows the owner, versions, recipients and usage', async () => {
  resetBody();
  const client = makeClient([directoryPage([examRow()]), examDetail()]);
  const host = renderHost();
  await B.render(host, { client, state: {} });

  const show = buttons(host).find((button) => button.textContent.includes('نمایش'));
  assert.ok(show, 'the detail button exists');
  show.click();
  await settle();
  await settle();

  assert.equal(client.calls[1], '/admin/shared-exams/e1');
  const bodyText = globalThis.document.body.textContent;
  assert.match(bodyText, /سارا کریمی/);
  assert.match(bodyText, /نسخه ۲/);
  assert.match(bodyText, /فضای ب/);
  assert.match(bodyText, /تلاش‌های دانش‌آموز/);
  assert.match(bodyText, /حاصل ۲\+۲ چند است/);
});

test('the revocation dialog requires a reason and the scoped re-authentication', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([examRow()]),
    examDetail(),
    { token: 'tok-1' },
    examDetail({ status: 'withdrawn', moderationStatus: 'revoked', moderationReason: 'محتوای نامناسب' }),
    directoryPage([examRow({ status: 'withdrawn', moderationStatus: 'revoked' })])
  ]);
  const host = renderHost();
  await B.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('نمایش')).click();
  await settle();
  await settle();

  const revoke = buttons(globalThis.document.body).find((button) => button.textContent.includes('لغو انتشار'));
  assert.ok(revoke, 'the revoke action exists');
  revoke.click();
  await settle();

  const overlays = byClass(globalThis.document.body, 'modal-overlay');
  const overlay = overlays[overlays.length - 1];
  const confirm = buttons(overlay).pop();
  confirm.click();
  await settle();
  assert.match(overlay.textContent, /ثبت دلیل این عملیات الزامی است/);
  assert.equal(client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST').length, 0, 'nothing is sent without a reason');

  findAll(overlay, (child) => child.tagName === 'TEXTAREA')[0].value = 'محتوای نامناسب';
  findAll(overlay, (child) => child.tagName === 'INPUT')[0].value = 'secret-pass';
  confirm.click();
  await settle();
  await settle();
  await settle();

  const posts = client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], ['POST', '/admin/reauth', { password: 'secret-pass', scope: 'exam.moderate' }, undefined]);
  assert.equal(posts[1][1], '/admin/shared-exams/e1/moderate');
  assert.deepEqual(posts[1][2], { action: 'revoke', reason: 'محتوای نامناسب' });
  assert.equal(posts[1][3].headers['x-admin-reauth'], 'tok-1');
});

test('the revoked chip filters by moderation instead of a publication status', async () => {
  resetBody();
  const revokedPage = directoryPage([examRow({ status: 'withdrawn', moderationStatus: 'revoked' })]);
  const client = makeClient([directoryPage([examRow()]), revokedPage, revokedPage]);
  const host = renderHost();
  await B.render(host, { client, state: {} });

  const chip = byClass(host, 'chip-btn').find((node) => node.textContent.includes('لغوشده توسط مدیر'));
  assert.ok(chip, 'the revoked chip is drawn');
  chip.click();
  await settle();

  const last = client.calls[client.calls.length - 1];
  assert.match(last, /moderation=revoked/, 'the revoked chip is a moderation filter');
  assert.equal(/status=/.test(last), false, 'no publication-status filter is sent with it');

  const activeChip = byClass(host, 'chip-btn').find((node) => node.textContent.includes('لغوشده توسط مدیر'));
  assert.equal(activeChip.getAttribute('aria-pressed'), 'true', 'the active chip is announced as pressed');
});
