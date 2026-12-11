'use strict';
/*
 * Teacher support centre — query building, labels, list rendering and the
 * ticket detail opened from a notification.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'support-center.js'));

const { findAll, buttons, settle, makeClient, renderHost } = shim;
const R = shim.CM.supportCenter;

const page = (items, extra) =>
  Object.assign(
    {
      items,
      total: items.length,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { all: items.length, open: items.length, in_progress: 0, waiting_teacher: 0, resolved: 0, closed: 0 }
    },
    extra || {}
  );

const ticket = (overrides) =>
  Object.assign(
    {
      id: 't1',
      workspaceId: 'w1',
      workspaceName: 'فضای الف',
      category: 'technical',
      subject: 'مشکل ورود',
      priority: 'high',
      status: 'open',
      teacherUnread: false,
      messageCount: 1,
      lastActivityAt: '2026-02-02T08:00:00.000Z',
      createdAt: '2026-02-02T08:00:00.000Z'
    },
    overrides || {}
  );

const detail = () =>
  Object.assign(ticket(), {
    messages: [
      {
        id: 'm1',
        authorRole: 'teacher',
        authorName: 'آلیس',
        body: 'هنگام ورود خطا می‌گیرم.',
        internal: false,
        createdAt: '2026-02-02T08:00:00.000Z',
        attachments: []
      },
      {
        id: 'm2',
        authorRole: 'admin',
        authorName: 'تیم پشتیبانی',
        body: 'لطفاً رمز را بازنشانی کنید.',
        internal: false,
        createdAt: '2026-02-02T09:00:00.000Z',
        attachments: [{ id: 'a1', filename: 'screen.png', mime: 'image/png', size: 100 }]
      }
    ],
    timeline: [{ id: 'e1', action: 'created', toStatus: 'open', createdAt: '2026-02-02T08:00:00.000Z' }]
  });

function withContext(client, extra) {
  const host = renderHost();
  const rendered = [];
  shim.CM.serverCtx = Object.assign(
    {
      state: { client, workspaceId: 'w1', workspace: { id: 'w1', name: 'فضای الف' } },
      setView: (target, children) => {
        target.textContent = '';
        (Array.isArray(children) ? children : [children]).forEach((child) => child && target.appendChild(child));
      },
      pageHead: shim.CM.dom.pageHead,
      errorBox: (message) => shim.CM.dom.h('div', { class: 'notice notice-error' }, message),
      infoBox: (message) => shim.CM.dom.h('div', { class: 'notice notice-info' }, message),
      renderTeacher: (view) => {
        rendered.push(view);
        return view;
      }
    },
    extra || {}
  );
  return { host, rendered };
}

test('the ticket query keeps only real filters', () => {
  assert.equal(R.buildQuery({}), '');
  assert.equal(R.buildQuery({ status: 'open', page: 2, pageSize: 20 }), '?status=open&page=2&pageSize=20');
});

test('labels mirror the server statuses', () => {
  assert.equal(R.statusMeta('waiting_teacher').label, 'در انتظار پاسخ شما');
  assert.equal(R.priorityMeta('urgent').tone, 'red');
  assert.equal(R.categoryLabel('billing'), 'اعتبار و اشتراک');
  assert.equal(R.categoryLabel('unknown'), 'سایر');
});

test('the list renders the teacher tickets and the status counts', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([page([ticket(), ticket({ id: 't2', subject: 'خطای تصحیح', status: 'resolved' })])]);
  const { host } = withContext(client);
  await R.render(host);

  assert.equal(client.calls[0], '/support/tickets?page=1&pageSize=20');
  assert.match(host.textContent, /مشکل ورود/);
  assert.match(host.textContent, /خطای تصحیح/);
  assert.match(host.textContent, /۲ درخواست/);
});

test('an empty list shows the empty state', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([page([])]);
  const { host } = withContext(client);
  await R.render(host);
  assert.match(host.textContent, /درخواستی با این فیلتر پیدا نشد/);
});

test('a notification opens its ticket after the list loads', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([page([ticket()]), { item: detail() }]);
  const { host, rendered } = withContext(client);

  R.open('t1');
  assert.deepEqual(rendered, ['support']);
  await R.render(host);
  await settle();

  assert.equal(client.calls[1], '/support/tickets/t1');
  const bodyText = globalThis.document.body.textContent;
  assert.match(bodyText, /هنگام ورود خطا می‌گیرم/);
  assert.match(bodyText, /لطفاً رمز را بازنشانی کنید/);
  assert.match(bodyText, /screen\.png/);
  assert.match(bodyText, /تاریخچه/);
});

test('the create dialog sends the ticket with the workspace and body', async () => {
  globalThis.document.body.textContent = '';
  const created = { item: Object.assign(ticket({ id: 't9' }), { messages: [], timeline: [] }) };
  const client = makeClient([page([ticket()]), created, page([ticket({ id: 't9', subject: 'پرسش جدید' })]), { item: detail() }]);
  const { host } = withContext(client);
  await R.render(host);

  const newButton = buttons(host).find((button) => button.textContent.includes('درخواست جدید'));
  assert.ok(newButton, 'the create button is rendered');
  newButton.click();
  await settle();

  const modal = globalThis.document.body.children.find((child) => child.classList.contains('modal-overlay'));
  assert.ok(modal, 'the create dialog is open');
  const inputs = findAll(modal, (node) => node.tagName === 'INPUT' || node.tagName === 'TEXTAREA');
  const subject = inputs.find((node) => String(node.attributes.placeholder || '').includes('موضوع'));
  const body = inputs.find((node) => String(node.attributes.placeholder || '').includes('مشکل یا پرسش'));
  subject.value = 'پرسش جدید';
  body.value = 'توضیح کامل';

  const submit = findAll(modal, (node) => node.tagName === 'BUTTON' && node.textContent.includes('ثبت درخواست'))[0];
  assert.ok(submit, 'the submit button exists');
  submit.click();
  await settle();
  await settle();
  await settle();

  const post = client.calls.find((call) => Array.isArray(call) && call[0] === 'POST' && call[1] === '/support/tickets');
  assert.ok(post, 'the ticket was posted');
  assert.equal(post[2].workspaceId, 'w1');
  assert.equal(post[2].subject, 'پرسش جدید');
  assert.equal(post[2].body, 'توضیح کامل');
});
