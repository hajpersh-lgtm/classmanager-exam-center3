'use strict';
/*
 * Super admin — shared game directory administration.
 *
 * Covers the server query, the review-action matrix, the moderation payload
 * (mandatory reason for a rejection/suspension/revocation), the directory and
 * detail rendering, the native preview and the dialog that combines the reason
 * with the scoped re-authentication.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-games.js'));

const { CM, findAll, byClass, buttons, settle, makeClient, renderHost } = shim;
const G = CM.superAdminGames;

const directoryPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  counts: { all: items.length, draft: 0, published: items.length, archived: 0, moderated: 0 }
}, extra || {});

const gameRow = (overrides) => Object.assign({
  id: 'g1',
  title: 'بازی کسرها',
  grade: 'ششم',
  subject: 'ریاضی',
  chapter: 'کسر',
  topic: 'جمع',
  gameType: 'quiz',
  difficulty: 'متوسط',
  estimatedMinutes: 10,
  format: 'html5',
  resultMode: 'server_verified',
  visibility: 'shared',
  status: 'published',
  moderationStatus: '',
  version: 2,
  publishedVersion: 2,
  publishedAt: '2026-02-02T08:00:00.000Z',
  owner: { id: 'u1', name: 'سارا کریمی', workspace: { id: 'w1', name: 'فضای الف' } },
  usage: { assignments: 2, attempts: 5, completed: 3 }
}, overrides || {});

const gameDetail = (overrides) => Object.assign(gameRow(), {
  description: 'بازی تعاملی کسر',
  instructions: 'هر مرحله را کامل کنید.',
  package: { id: 'p1', originalName: 'game.zip', kind: 'zip', entryPath: 'index.html', sizeBytes: 204800, fileCount: 6, status: 'validated', validation: { status: 'passed' } },
  versions: [{ id: 'v2', version: 2, title: 'بازی کسرها', status: 'published', format: 'html5', resultMode: 'server_verified', designerName: 'سارا کریمی', publishedAt: '2026-02-02T08:00:00.000Z', current: true }],
  assignments: [{ id: 'a1', title: 'تکلیف کسر', status: 'active', gameVersion: 2, classCount: 1, studentCount: 0, createdAt: '2026-02-03T08:00:00.000Z' }],
  recipients: [{ id: 'i1', workspaceId: 'w2', workspaceName: 'فضای ب', versionNumber: 2, importedAt: '2026-02-03T08:00:00.000Z' }],
  updates: { pending: 0, accepted: 0, declined: 0 },
  usage: { assignments: 2, attempts: 5, completed: 3 },
  moderationReason: ''
}, overrides || {});

function resetBody() {
  globalThis.document.body.textContent = '';
}

test('the directory query keeps real filters and the sort', () => {
  assert.equal(G.buildQuery({}), '?sort=createdAt&order=desc');
  const query = G.buildQuery({ q: ' کسر ', status: 'published', visibility: 'shared', format: 'html5', moderation: 'suspended', sort: 'title:asc', page: 2, pageSize: 20 });
  assert.match(query, /q=%DA%A9%D8%B3%D8%B1/);
  assert.match(query, /status=published/);
  assert.match(query, /visibility=shared/);
  assert.match(query, /format=html5/);
  assert.match(query, /moderation=suspended/);
  assert.match(query, /sort=title&order=asc/);
});

test('the review actions follow the current moderation state', () => {
  assert.deepEqual(G.availableActions({ status: 'published', visibility: 'shared', moderationStatus: '' }), ['approve', 'reject', 'suspend', 'revoke']);
  assert.deepEqual(G.availableActions({ status: 'published', visibility: 'shared', moderationStatus: 'suspended' }), ['reenable', 'reject', 'revoke']);
  assert.deepEqual(G.availableActions({ status: 'published', visibility: 'shared', moderationStatus: 'rejected' }), ['approve', 'suspend', 'revoke']);
  assert.deepEqual(G.availableActions({ status: 'draft', visibility: 'private', moderationStatus: '' }), []);
});

test('a rejection, suspension or revocation needs a written reason', () => {
  for (const action of ['reject', 'suspend', 'revoke']) {
    const missing = G.moderationRequest({ id: 'g1' }, action, ' ');
    assert.equal(missing.ok, false, action + ' needs a reason');
    assert.match(missing.errors[0], /دلیل/);
  }
  const approved = G.moderationRequest({ id: 'g1' }, 'approve', '');
  assert.equal(approved.ok, true);
  assert.equal(approved.path, '/admin/games/g1/moderate');
  assert.equal(approved.scope, 'game.moderate');
  assert.deepEqual(approved.body, { action: 'approve', reason: '' });

  const suspended = G.moderationRequest({ id: 'g1' }, 'suspend', 'محتوای نامناسب');
  assert.deepEqual(suspended.body, { action: 'suspend', reason: 'محتوای نامناسب' });
  assert.equal(G.moderationRequest({ id: 'g1' }, 'delete', 'x').ok, false);
});

test('the directory renders the real rows and usage', async () => {
  resetBody();
  const client = makeClient([directoryPage([gameRow(), gameRow({ id: 'g2', title: 'بازی علوم', visibility: 'private', status: 'draft', usage: { assignments: 0, attempts: 0, completed: 0 } })])]);
  const host = renderHost();
  await G.render(host, { client, state: {} });

  assert.deepEqual(client.calls, ['/admin/games?sort=createdAt&order=desc&page=1&pageSize=20']);
  const text = host.textContent;
  assert.match(text, /بازی کسرها/);
  assert.match(text, /سارا کریمی/);
  assert.match(text, /HTML5/);
  assert.match(text, /۲ تکلیف/);
  assert.match(text, /۵ تلاش/);
  assert.match(text, /بازی علوم/);
});

test('an empty directory shows the empty state and a failed load retries', async () => {
  resetBody();
  const emptyClient = makeClient([directoryPage([])]);
  const emptyHost = renderHost();
  await G.render(emptyHost, { client: emptyClient, state: {} });
  assert.match(emptyHost.textContent, /بازی‌ای با این فیلتر پیدا نشد/);

  const client = makeClient([new Error('خطای شبکه'), directoryPage([gameRow()])]);
  const host = renderHost();
  await G.render(host, { client, state: {} });
  assert.match(host.textContent, /خطای شبکه/);
  buttons(host).find((button) => button.textContent.includes('تلاش دوباره')).click();
  await settle();
  assert.equal(client.calls.length, 2);
});

test('the detail view shows the package, versions, assignments and usage', async () => {
  resetBody();
  const client = makeClient([directoryPage([gameRow()]), gameDetail()]);
  const host = renderHost();
  await G.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('نمایش')).click();
  await settle();
  await settle();

  assert.equal(client.calls[1], '/admin/games/g1');
  const text = globalThis.document.body.textContent;
  assert.match(text, /game\.zip/);
  assert.match(text, /index\.html/);
  assert.match(text, /تکلیف کسر/);
  assert.match(text, /تکمیل‌شده/);
  assert.match(text, /نسخه ۲/);
});

test('the native preview opens the real content', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([gameRow({ format: 'native' })]),
    {
      format: 'native',
      title: 'بازی بومی',
      status: 'published',
      moderationStatus: '',
      resultMode: 'server_verified',
      gameType: 'quiz',
      instructions: 'به سؤال‌ها پاسخ دهید.',
      settings: {},
      content: { stages: [{ title: 'مرحله یک', type: 'mcq', points: 5 }] }
    }
  ]);
  const host = renderHost();
  await G.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('پیش‌نمایش')).click();
  await settle();
  await settle();

  assert.equal(client.calls[1], '/admin/games/g1/preview');
  const text = globalThis.document.body.textContent;
  assert.match(text, /به سؤال‌ها پاسخ دهید/);
  assert.match(text, /مرحله یک/);
});

test('suspending a game requires the reason and the scoped confirmation', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([gameRow()]),
    gameDetail(),
    { token: 'tok-game' },
    gameDetail({ moderationStatus: 'suspended', moderationReason: 'تخلف محتوایی' }),
    directoryPage([gameRow({ moderationStatus: 'suspended' })])
  ]);
  const host = renderHost();
  await G.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('نمایش')).click();
  await settle();
  await settle();

  const suspend = buttons(globalThis.document.body).find((button) => button.textContent.includes('تعلیق'));
  assert.ok(suspend, 'the suspend action exists');
  suspend.click();
  await settle();

  const overlays = byClass(globalThis.document.body, 'modal-overlay');
  const overlay = overlays[overlays.length - 1];
  const confirm = buttons(overlay).pop();
  confirm.click();
  await settle();
  assert.match(overlay.textContent, /ثبت دلیل این عملیات الزامی است/);
  assert.equal(client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST').length, 0);

  findAll(overlay, (child) => child.tagName === 'TEXTAREA')[0].value = 'تخلف محتوایی';
  findAll(overlay, (child) => child.tagName === 'INPUT')[0].value = 'secret-pass';
  confirm.click();
  await settle();
  await settle();
  await settle();

  const posts = client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], ['POST', '/admin/reauth', { password: 'secret-pass', scope: 'game.moderate' }, undefined]);
  assert.deepEqual(posts[1][2], { action: 'suspend', reason: 'تخلف محتوایی' });
  assert.equal(posts[1][3].headers['x-admin-reauth'], 'tok-game');
});

test('closing a native game preview does not crash the dialog', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([gameRow({ format: 'native' })]),
    {
      format: 'native',
      title: 'بازی بومی',
      instructions: 'راهنما',
      content: { stages: [{ title: 'مرحله یک', type: 'mcq', points: 5 }] }
    }
  ]);
  const host = renderHost();
  await G.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('پیش‌نمایش')).click();
  await settle();
  await settle();

  const overlays = byClass(globalThis.document.body, 'modal-overlay');
  const overlay = overlays[overlays.length - 1];
  const close = buttons(overlay).find((button) => button.textContent.includes('بستن پیش‌نمایش'));
  assert.ok(close, 'the close button exists');
  // A native preview never creates an iframe; closing used to throw on the
  // not-yet-initialised frame reference and leave the dialog stuck open.
  close.click();
  // The modal unmounts on its own 180ms exit timer, so wait past it.
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(byClass(globalThis.document.body, 'modal-overlay').length, overlays.length - 1);
});

test('the blocked chip filters by moderation instead of a publication status', async () => {
  resetBody();
  const client = makeClient([directoryPage([gameRow()]), directoryPage([gameRow({ moderationStatus: 'rejected' })])]);
  const host = renderHost();
  await G.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('مسدودشده')).click();
  await settle();

  const last = client.calls[client.calls.length - 1];
  assert.match(last, /moderation=blocked/, 'the blocked group is a moderation filter');
  assert.equal(/status=/.test(last), false, 'no publication-status filter is sent with it');
});
