'use strict';
/*
 * Notification center — link parsing, kind labels, the unread badge and the
 * inbox list with mark-as-read.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'notification-center.js'));

const { findAll, buttons, settle, makeClient, renderHost } = shim;
const N = shim.CM.notificationCenter;

function withClient(client) {
  shim.CM.serverCtx = { state: { client } };
  return renderHost();
}

test('support links are parsed for both scopes', () => {
  assert.deepEqual(N.target('support:t1'), { scope: 'teacher', ticketId: 't1' });
  assert.deepEqual(N.target('admin:support:t2'), { scope: 'admin', ticketId: 't2' });
  assert.deepEqual(N.target(''), { scope: '', ticketId: '' });
  assert.deepEqual(N.target('https://example.test'), { scope: '', ticketId: '' });
});

test('kind labels cover every notification kind', () => {
  assert.equal(N.kindMeta('support_reply').tone, 'blue');
  assert.equal(N.kindMeta('account_security').tone, 'amber');
  assert.equal(N.kindMeta('announcement').label, 'اطلاعیه');
  assert.equal(N.kindMeta('unknown').label, 'اعلان');
});

test('the bell shows the unread count and lists the inbox', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    { unreadCount: 3 },
    {
      items: [
        {
          id: 'n1',
          kind: 'support_reply',
          title: 'پاسخ جدید پشتیبانی',
          body: 'تیکت شما پاسخ داده شد.',
          link: 'support:t1',
          read: false,
          createdAt: '2026-02-02T08:00:00.000Z'
        }
      ],
      unreadCount: 3,
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1
    },
    { unreadCount: 2 }
  ]);
  const host = withClient(client);
  let opened = null;
  const bell = N.bell({ scope: 'teacher', onOpen: (item) => (opened = item) });
  host.appendChild(bell);
  await settle();

  assert.equal(client.calls[0], '/notifications/unread-count');
  const count = findAll(bell, (node) => node.classList.contains('notif-count'))[0];
  assert.equal(count.textContent, '۳');
  assert.equal(count.hidden, false);

  // The unread count is part of the button's accessible name, so a screen
  // reader hears how many notifications are waiting.
  assert.equal(count.getAttribute('aria-hidden'), 'true');
  buttons(bell).find((button) => button.getAttribute('aria-label') === 'اعلان‌ها (۳ خوانده‌نشده)').click();
  await settle();
  assert.equal(client.calls[1], '/notifications?pageSize=10');
  assert.match(bell.textContent, /پاسخ جدید پشتیبانی/);
  assert.match(bell.textContent, /تیکت شما پاسخ داده شد/);

  const item = findAll(bell, (node) => node.classList.contains('notif-item'))[0];
  item.click();
  await settle();
  assert.deepEqual(client.calls[2], ['POST', '/notifications/n1/read', undefined, undefined]);
  assert.equal(opened && opened.link, 'support:t1');
});

test('the notification counter is named for screen readers at every count', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([{ unreadCount: 12 }]);
  const host = withClient(client);
  const bell = N.bell({ scope: 'teacher', onOpen: () => null });
  host.appendChild(bell);
  await settle();
  const count = findAll(bell, (node) => node.classList.contains('notif-count'))[0];
  const dot = findAll(bell, (node) => node.classList.contains('notif-dot'))[0];
  assert.equal(count.textContent, '۹+', 'the badge caps its visible digits');
  assert.equal(count.getAttribute('aria-hidden'), 'true');
  assert.equal(dot.getAttribute('aria-hidden'), 'true', 'the decoration is hidden from assistive tech');
  const toggle = buttons(bell).find((button) => button.getAttribute('aria-label') === 'اعلان‌ها (۱۲ خوانده‌نشده)');
  assert.ok(toggle, 'the accessible name carries the real count, not the capped digits');
});

test('an empty inbox shows the empty state', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([
    { unreadCount: 0 },
    { items: [], unreadCount: 0, total: 0, page: 1, pageSize: 10, totalPages: 1 }
  ]);
  const host = withClient(client);
  const bell = N.bell({ scope: 'admin', onOpen: () => null });
  host.appendChild(bell);
  await settle();
  buttons(bell).find((button) => button.getAttribute('aria-label') === 'اعلان‌ها').click();
  await settle();
  assert.match(bell.textContent, /اعلان جدیدی ندارید/);
});
