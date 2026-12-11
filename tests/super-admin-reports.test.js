'use strict';
/*
 * Super admin — reports & moderation centre.
 *
 * Covers the server query, the state-machine action matrix, the directory and
 * detail rendering, reporter privacy, and the decision dialog that combines the
 * mandatory reason with the scoped re-authentication (and, for an acceptance,
 * an optional moderation action on the reported content).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-reports.js'));

const { findAll, byClass, buttons, settle, makeClient, renderHost } = shim;
const R = shim.CM.superAdminReports;

const directoryPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  counts: { all: items.length, open: items.length },
  severityCounts: { all: items.length, medium: items.length },
  options: {}
}, extra || {});

const row = (overrides) => Object.assign({
  id: 'r1',
  entityType: 'question',
  entityId: 'q1',
  category: 'content',
  severity: 'medium',
  status: 'open',
  assignedTo: null,
  reporterAnonymous: false,
  createdAt: '2026-02-02T08:00:00.000Z',
  updatedAt: '2026-02-02T08:00:00.000Z',
  entity: { type: 'question', id: 'q1', exists: true, title: 'حاصل ۲ + ۲ چند است؟', grade: 'ششم', subject: 'ریاضی', status: 'active', publishStatus: 'published', owner: { name: 'سارا کریمی' }, workspace: { id: 'w1', name: 'فضای الف' } }
}, overrides || {});

const detail = (overrides) => Object.assign(row(), {
  description: 'پاسخ صحیح اشتباه است',
  evidence: { legacyReason: 'wrong_answer' },
  reporter: { anonymous: false, name: 'رضا احمدی', email: 'reza@example.test', workspace: { id: 'w2', name: 'فضای ب' } },
  decision: '',
  decisionReason: '',
  resolvedAt: null,
  legacy: { id: 'l1', status: 'open' },
  timeline: [{ id: 'e1', action: 'assigned', reason: 'بررسی', actorName: 'مدیر', createdAt: '2026-02-02T09:00:00.000Z' }],
  availableActions: ['start_review', 'accept', 'reject', 'refer']
}, overrides || {});

function resetBody() {
  globalThis.document.body.textContent = '';
}

test('the directory query keeps real filters and the sort', () => {
  assert.equal(R.buildQuery({}), '?sort=createdAt&order=desc');
  const query = R.buildQuery({ q: ' متن ', status: 'open', severity: 'high', entityType: 'question', sort: 'severity:desc', page: 2, pageSize: 20 });
  assert.match(query, /q=%D9%85%D8%AA%D9%86/);
  assert.match(query, /status=open/);
  assert.match(query, /severity=high/);
  assert.match(query, /entityType=question/);
  assert.match(query, /sort=severity&order=desc/);
});

test('the action matrix mirrors the server state machine', () => {
  assert.deepEqual(R.availableActions('open'), ['start_review', 'accept', 'reject', 'refer']);
  assert.deepEqual(R.availableActions('under_review'), ['accept', 'reject', 'refer']);
  assert.deepEqual(R.availableActions('accepted'), ['resolve']);
  assert.deepEqual(R.availableActions('referred'), ['accept', 'reject', 'resolve']);
  assert.deepEqual(R.availableActions('rejected'), ['reopen']);
  assert.deepEqual(R.availableActions('resolved'), ['reopen']);
  assert.deepEqual(R.availableActions('unknown'), []);
});

test('the decision routes and content actions are correct', () => {
  assert.equal(R.decisionPath('r1', 'accept'), '/admin/reports/r1/accept');
  assert.equal(R.decisionPath('r1', 'start_review'), '/admin/reports/r1/review');
  assert.equal(R.decisionPath('r1', 'reopen'), '/admin/reports/r1/reopen');
  assert.deepEqual(R.moderationActionsFor('question'), ['approve', 'reject', 'revoke', 'restore']);
  assert.deepEqual(R.moderationActionsFor('game'), ['approve', 'reject', 'suspend', 'reenable', 'revoke']);
  assert.deepEqual(R.moderationActionsFor('shared_exam'), ['revoke', 'restore']);
});

test('the directory renders the real rows and counts', async () => {
  resetBody();
  const client = makeClient([directoryPage([row(), row({ id: 'r2', entityType: 'game', severity: 'critical', entity: { type: 'game', id: 'g1', exists: true, title: 'بازی علوم', grade: 'ششم', subject: 'علوم' } })])]);
  const host = renderHost();
  await R.render(host, { client, state: {} });

  assert.deepEqual(client.calls, ['/admin/reports?sort=createdAt&order=desc&page=1&pageSize=20']);
  const text = host.textContent;
  assert.match(text, /حاصل ۲ \+ ۲ چند است/);
  assert.match(text, /سارا کریمی/);
  assert.match(text, /بازی علوم/);
  assert.match(text, /بحرانی/);
  assert.match(text, /۲ گزارش/);
});

test('an empty directory shows the empty state and a failed load retries', async () => {
  resetBody();
  const emptyClient = makeClient([directoryPage([])]);
  const emptyHost = renderHost();
  await R.render(emptyHost, { client: emptyClient, state: {} });
  assert.match(emptyHost.textContent, /گزارشی با این فیلتر پیدا نشد/);

  const client = makeClient([new Error('خطای شبکه'), directoryPage([row()])]);
  const host = renderHost();
  await R.render(host, { client, state: {} });
  assert.match(host.textContent, /خطای شبکه/);
  buttons(host).find((button) => button.textContent.includes('تلاش دوباره')).click();
  await settle();
  assert.equal(client.calls.length, 2);
});

test('the detail shows the content, evidence, reporter and timeline', async () => {
  resetBody();
  const client = makeClient([directoryPage([row()]), detail()]);
  const host = renderHost();
  await R.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent === 'بررسی').click();
  await settle();
  await settle();

  assert.equal(client.calls[1], '/admin/reports/r1');
  const text = globalThis.document.body.textContent;
  assert.match(text, /پاسخ صحیح اشتباه است/);
  assert.match(text, /wrong_answer/);
  assert.match(text, /رضا احمدی/);
  assert.match(text, /reza@example\.test/);
  assert.match(text, /بررسی/);
});

test('an anonymous report never draws the reporter identity', async () => {
  resetBody();
  const anonymous = detail({ reporterAnonymous: true, reporter: { anonymous: true, label: 'گزارش‌دهنده ناشناس' } });
  const client = makeClient([directoryPage([row({ reporterAnonymous: true })]), anonymous]);
  const host = renderHost();
  await R.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent === 'بررسی').click();
  await settle();
  await settle();

  const text = globalThis.document.body.textContent;
  assert.match(text, /هویت گزارش‌دهنده نمایش داده نمی‌شود/);
  assert.doesNotMatch(text, /reza@example\.test/);
});

test('accepting a report requires the reason and the scoped confirmation', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([row()]),
    detail(),
    { token: 'tok-report' },
    detail({ status: 'accepted', decision: 'accepted' }),
    directoryPage([row({ status: 'accepted' })])
  ]);
  const host = renderHost();
  await R.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent === 'بررسی').click();
  await settle();
  await settle();

  const accept = buttons(globalThis.document.body).find((button) => button.textContent.includes('پذیرش گزارش'));
  assert.ok(accept, 'the accept action exists');
  accept.click();
  await settle();

  const overlays = byClass(globalThis.document.body, 'modal-overlay');
  const overlay = overlays[overlays.length - 1];
  const confirm = buttons(overlay).pop();
  confirm.click();
  await settle();
  assert.match(overlay.textContent, /ثبت دلیل این تصمیم الزامی است/);
  assert.equal(client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST').length, 0);

  findAll(overlay, (child) => child.tagName === 'TEXTAREA')[0].value = 'پاسخ نادرست تأیید شد';
  findAll(overlay, (child) => child.tagName === 'INPUT')[0].value = 'secret-pass';
  const moderationSelect = findAll(overlay, (child) => child.tagName === 'SELECT')[0];
  moderationSelect.value = 'reject';
  confirm.click();
  await settle();
  await settle();
  await settle();
  await settle();

  const posts = client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], ['POST', '/admin/reauth', { password: 'secret-pass', scope: 'report.manage' }, undefined]);
  assert.equal(posts[1][1], '/admin/reports/r1/accept');
  assert.deepEqual(posts[1][2], {
    action: 'accept',
    reason: 'پاسخ نادرست تأیید شد',
    moderationAction: 'reject',
    moderationReason: 'پاسخ نادرست تأیید شد'
  });
  assert.equal(posts[1][3].headers['x-admin-reauth'], 'tok-report');
});

test('a report can be assigned from the detail', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([row()]),
    detail(),
    { items: [{ id: 'a1', name: 'مدیر الف' }] },
    detail({ assignedTo: 'a1' }),
    directoryPage([row()])
  ]);
  const host = renderHost();
  await R.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent === 'بررسی').click();
  await settle();
  await settle();

  buttons(globalThis.document.body).find((button) => button.textContent.includes('اختصاص')).click();
  await settle();
  await settle();

  const overlays = byClass(globalThis.document.body, 'modal-overlay');
  const overlay = overlays[overlays.length - 1];
  const select = findAll(overlay, (child) => child.tagName === 'SELECT')[0];
  select.value = 'a1';
  buttons(overlay).pop().click();
  await settle();
  await settle();
  await settle();

  const post = client.calls.find((call) => Array.isArray(call) && call[0] === 'POST');
  assert.deepEqual(post, ['POST', '/admin/reports/r1/assign', { assigneeId: 'a1', reason: '' }, undefined]);
});
