'use strict';
/*
 * Super admin — official question bank administration.
 *
 * Covers the server query, the distinction between official/shared and private
 * content, the moderation matrix (a private question is never promoted), the
 * mandatory reason for a rejection/withdrawal, the safe preview, duplicates,
 * history and the dialog that pairs the reason with re-authentication.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-question-bank.js'));

const { CM, findAll, byClass, buttons, settle, makeClient, renderHost } = shim;
const Q = CM.superAdminQuestionBank;

const directoryPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  counts: { all: items.length, official: 1, shared: 0, private: items.length - 1, archived: 0 }
}, extra || {});

const questionRow = (overrides) => Object.assign({
  id: 'q1',
  type: 'mcq',
  text: 'حاصل ۲+۲ چند است؟',
  grade: 'ششم',
  subject: 'ریاضی',
  chapter: 'عدد',
  topic: 'جمع',
  points: 2,
  status: 'active',
  visibility: 'shared',
  publishStatus: 'published',
  publicationState: 'active',
  scope: 'official',
  reportCount: 0,
  bankVersion: 2,
  sourceQuestionId: null,
  canonicalQuestionId: null,
  owner: { workspace: { id: 'w1', name: 'فضای الف' }, teacher: { id: 'u1', name: 'سارا کریمی' } },
  createdAt: '2026-01-01T08:00:00.000Z',
  updatedAt: '2026-02-01T08:00:00.000Z'
}, overrides || {});

const questionDetail = (overrides) => Object.assign(questionRow(), {
  payload: {
    type: 'mcq',
    text: 'حاصل ۲+۲ چند است؟',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
    explanation: 'دو به‌علاوهٔ دو برابر چهار است.',
    points: 2,
    grade: 'ششم',
    subject: 'ریاضی'
  },
  moderationNote: '',
  usedInExams: 3,
  duplicates: [
    { id: 'd1', canonicalId: 'q1', duplicateId: 'q9', canonicalTitle: 'حاصل ۲+۲ چند است؟', duplicateTitle: '۲+۲ چند می‌شود؟', matchType: 'similar', score: 0.82, status: 'reported', detectedAt: '2026-02-02T08:00:00.000Z' }
  ],
  history: [
    { id: 'h1', action: 'question.updated_by_admin', actorName: 'مدیر کل', metadata: { reason: 'اصلاح متن' }, createdAt: '2026-02-01T08:00:00.000Z' }
  ]
}, overrides || {});

function resetBody() {
  globalThis.document.body.textContent = '';
}

test('the directory query keeps the real filters and the sort', () => {
  assert.equal(Q.buildQuery({}), '?sort=updatedAt&order=desc');
  const query = Q.buildQuery({ q: ' کسر ', scope: 'official', status: 'active', type: 'mcq', grade: 'ششم', subject: 'ریاضی', sort: 'createdAt:asc', page: 3, pageSize: 20 });
  assert.match(query, /q=%DA%A9%D8%B3%D8%B1/);
  assert.match(query, /scope=official/);
  assert.match(query, /status=active/);
  assert.match(query, /type=mcq/);
  assert.match(query, /grade=/);
  assert.match(query, /subject=/);
  assert.match(query, /sort=createdAt&order=asc/);
  assert.match(query, /page=3/);
});

test('a private question offers no moderation action', () => {
  assert.deepEqual(Q.availableActions({ status: 'active', visibility: 'private', publishStatus: 'private' }), []);
  assert.deepEqual(Q.availableActions({ status: 'archived', visibility: 'shared', publishStatus: 'published' }), []);
  assert.deepEqual(Q.availableActions({ status: 'active', visibility: 'shared', publishStatus: 'published' }), ['reject', 'revoke']);
  assert.deepEqual(Q.availableActions({ status: 'active', visibility: 'shared', publishStatus: 'rejected' }), ['approve', 'restore', 'revoke']);
});

test('rejecting or withdrawing a question needs a written reason', () => {
  for (const action of ['reject', 'revoke']) {
    const missing = Q.moderationRequest({ id: 'q1' }, action, '  ');
    assert.equal(missing.ok, false, action + ' needs a reason');
    assert.match(missing.errors[0], /دلیل/);
  }
  const approved = Q.moderationRequest({ id: 'q1' }, 'approve', '');
  assert.equal(approved.ok, true);
  assert.equal(approved.path, '/admin/question-bank/q1/moderate');
  assert.equal(approved.scope, 'question.moderate');
  assert.deepEqual(approved.body, { action: 'approve', reason: '' });
  assert.equal(Q.moderationRequest({ id: 'q1' }, 'reject', 'کیفیت پایین').ok, true);
  assert.equal(Q.moderationRequest({ id: 'q1' }, 'delete', 'x').ok, false);
});

test('the scope and type labels are the expected Persian wording', () => {
  assert.equal(Q.scopeMeta('official').label, 'رسمی / اشتراکی');
  assert.equal(Q.scopeMeta('private').label, 'شخصی معلم');
  assert.equal(Q.typeLabel('mcq'), 'چهارگزینه‌ای (تک‌پاسخ)');
  assert.equal(Q.typeLabel('unknown'), 'unknown');
});

test('the directory renders official and private content with the owner', async () => {
  resetBody();
  const client = makeClient([directoryPage([
    questionRow(),
    questionRow({ id: 'q2', text: 'سؤال شخصی معلم', visibility: 'private', publishStatus: 'private', scope: 'private', owner: { workspace: { id: 'w2', name: 'فضای ب' }, teacher: { id: 'u2', name: 'رضا احمدی' } } })
  ])]);
  const host = renderHost();
  await Q.render(host, { client, state: {} });

  assert.deepEqual(client.calls, ['/admin/question-bank?sort=updatedAt&order=desc&page=1&pageSize=20']);
  const text = host.textContent;
  assert.match(text, /حاصل ۲\+۲ چند است/);
  assert.match(text, /رسمی \/ اشتراکی/);
  assert.match(text, /شخصی معلم/);
  assert.match(text, /سارا کریمی/);
  assert.match(text, /رضا احمدی/);
});

test('an empty bank and a failed load both recover', async () => {
  resetBody();
  const emptyHost = renderHost();
  await Q.render(emptyHost, { client: makeClient([directoryPage([])]), state: {} });
  assert.match(emptyHost.textContent, /سؤالی با این فیلتر پیدا نشد/);

  const client = makeClient([new Error('خطای شبکه'), directoryPage([questionRow()])]);
  const host = renderHost();
  await Q.render(host, { client, state: {} });
  assert.match(host.textContent, /خطای شبکه/);
  buttons(host).find((button) => button.textContent.includes('تلاش دوباره')).click();
  await settle();
  assert.equal(client.calls.length, 2);
});

test('the detail view previews the question, usage, duplicates and history', async () => {
  resetBody();
  const client = makeClient([directoryPage([questionRow()]), questionDetail()]);
  const host = renderHost();
  await Q.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('نمایش')).click();
  await settle();
  await settle();

  assert.equal(client.calls[1], '/admin/question-bank/q1');
  const text = globalThis.document.body.textContent;
  assert.match(text, /حاصل ۲\+۲ چند است/);
  assert.match(text, /پاسخ صحیح/);
  assert.match(text, /دو به‌علاوهٔ دو برابر چهار است/);
  assert.match(text, /۳ آزمون/);
  assert.match(text, /۲\+۲ چند می‌شود/);
  assert.match(text, /اصلاح متن/);
});

test('rejecting a question requires the reason and the scoped confirmation', async () => {
  resetBody();
  const client = makeClient([
    directoryPage([questionRow()]),
    questionDetail(),
    { token: 'tok-q' },
    questionDetail({ publishStatus: 'rejected', scope: 'shared', moderationNote: 'کیفیت پایین' }),
    directoryPage([questionRow({ publishStatus: 'rejected', scope: 'shared' })])
  ]);
  const host = renderHost();
  await Q.render(host, { client, state: {} });
  buttons(host).find((button) => button.textContent.includes('نمایش')).click();
  await settle();
  await settle();

  const reject = buttons(globalThis.document.body).find((button) => button.textContent.includes('رد سؤال'));
  assert.ok(reject, 'the reject action exists');
  reject.click();
  await settle();

  const overlays = byClass(globalThis.document.body, 'modal-overlay');
  const overlay = overlays[overlays.length - 1];
  const confirm = buttons(overlay).pop();
  confirm.click();
  await settle();
  assert.match(overlay.textContent, /ثبت دلیل این عملیات الزامی است/);
  assert.equal(client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST').length, 0);

  findAll(overlay, (child) => child.tagName === 'TEXTAREA')[0].value = 'کیفیت پایین';
  findAll(overlay, (child) => child.tagName === 'INPUT')[0].value = 'secret-pass';
  confirm.click();
  await settle();
  await settle();
  await settle();

  const posts = client.calls.filter((call) => Array.isArray(call) && call[0] === 'POST');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], ['POST', '/admin/reauth', { password: 'secret-pass', scope: 'question.moderate' }, undefined]);
  assert.deepEqual(posts[1][2], { action: 'reject', reason: 'کیفیت پایین' });
  assert.equal(posts[1][3].headers['x-admin-reauth'], 'tok-q');
});

test('the archive chip sends a status filter instead of a scope the select cannot hold', async () => {
  resetBody();
  const archivedPage = directoryPage([questionRow({ status: 'archived' })], {
    counts: { all: 1, official: 0, shared: 0, private: 0, archived: 1 }
  });
  const client = makeClient([directoryPage([questionRow()]), archivedPage, archivedPage]);
  const host = renderHost();
  await Q.render(host, { client, state: {} });

  const chip = byClass(host, 'chip-btn').find((node) => node.textContent.includes('بایگانی'));
  assert.ok(chip, 'the archive chip is drawn');
  chip.click();
  await settle();

  const last = client.calls[client.calls.length - 1];
  assert.match(last, /status=archived/, 'the archive chip filters by status');
  assert.equal(/scope=/.test(last), false, 'the scope select has no archive option, so no scope is sent');

  const activeChip = byClass(host, 'chip-btn').find((node) => node.textContent.includes('بایگانی'));
  assert.equal(activeChip.getAttribute('aria-pressed'), 'true', 'the active chip is announced as pressed');
});
