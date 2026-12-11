'use strict';
/*
 * Super admin support inbox & announcements — query building, directory
 * rendering, the detail view with an internal note, and publish validation.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const shim = require('./support/content-admin-shim');

require(path.join(__dirname, '..', 'src', 'ui', 'super-admin-support.js'));

const { findAll, buttons, settle, makeClient, renderHost } = shim;
const R = shim.CM.superAdminSupport;

const directory = (items, extra) =>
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

const row = (overrides) =>
  Object.assign(
    {
      id: 't1',
      subject: 'مشکل ورود',
      category: 'technical',
      priority: 'high',
      status: 'open',
      workspaceName: 'فضای الف',
      teacher: { id: 'u1', name: 'آلیس', email: 'alice@example.test' },
      assignee: null,
      lastActivityAt: '2026-02-02T08:00:00.000Z',
      createdAt: '2026-02-02T08:00:00.000Z'
    },
    overrides || {}
  );

const detail = () =>
  Object.assign(row(), {
    teacher: { id: 'u1', name: 'آلیس', email: 'alice@example.test' },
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
        authorName: 'مدیر',
        body: 'یادداشت داخلی محرمانه',
        internal: true,
        createdAt: '2026-02-02T09:00:00.000Z',
        attachments: []
      }
    ],
    timeline: [{ id: 'e1', action: 'assigned', visibility: 'internal', actorName: 'مدیر', createdAt: '2026-02-02T09:00:00.000Z' }],
    availableStatuses: ['in_progress', 'resolved', 'closed']
  });

test('the directory query keeps the filters and sort', () => {
  assert.equal(R.buildQuery({}), '?sort=createdAt&order=desc');
  const query = R.buildQuery({
    q: ' متن ',
    status: 'open',
    priority: 'urgent',
    category: 'technical',
    assignedTo: 'me',
    sort: 'priority:desc',
    page: 2,
    pageSize: 20
  });
  assert.match(query, /q=%D9%85%D8%AA%D9%86/);
  assert.match(query, /status=open/);
  assert.match(query, /priority=urgent/);
  assert.match(query, /category=technical/);
  assert.match(query, /assignedTo=me/);
  assert.match(query, /sort=priority&order=desc/);
});

test('the directory renders the rows and counts', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([directory([row(), row({ id: 't2', subject: 'خطای تصحیح', priority: 'urgent', status: 'resolved' })])]);
  const host = renderHost();
  await R.render(host, { client, state: {} });

  assert.equal(client.calls[0], '/admin/support/tickets?sort=createdAt&order=desc&page=1&pageSize=20');
  assert.match(host.textContent, /مشکل ورود/);
  assert.match(host.textContent, /خطای تصحیح/);
  assert.match(host.textContent, /آلیس/);
  assert.match(host.textContent, /۲ درخواست/);
});

test('an empty directory shows the empty state', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([directory([])]);
  const host = renderHost();
  await R.render(host, { client, state: {} });
  assert.match(host.textContent, /درخواستی با این فیلتر پیدا نشد/);
});

test('the detail view shows the internal note and the available statuses', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([directory([row()]), detail()]);
  const host = renderHost();
  await R.render(host, { client, state: {} });

  const review = buttons(host).find((button) => button.textContent === 'بررسی');
  assert.ok(review, 'the review button is rendered');
  review.click();
  await settle();
  await settle();

  const bodyText = globalThis.document.body.textContent;
  assert.match(bodyText, /هنگام ورود خطا می‌گیرم/);
  assert.match(bodyText, /یادداشت داخلی محرمانه/);
  assert.match(bodyText, /یادداشت داخلی/);
  assert.match(bodyText, /در حال بررسی/);
});

test('publishing without the required fields is refused in the UI', async () => {
  globalThis.document.body.textContent = '';
  const client = makeClient([directory([])]);
  const host = renderHost();
  await R.renderAnnouncements(host, { client, state: {} });

  const publish = buttons(host).find((button) => button.textContent.includes('انتشار اطلاعیه'));
  assert.ok(publish, 'the publish button is rendered');
  publish.click();
  await settle();
  assert.match(host.textContent, /عنوان اطلاعیه باید حداقل ۳ نویسه باشد/);
  assert.equal(
    client.calls.some((call) => Array.isArray(call) && call[0] === 'POST'),
    false,
    'nothing is posted while the form is invalid'
  );
});

test('a rejected attachment selection fails the send instead of posting without it', async () => {
  const previous = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = file.dataUrl;
      setTimeout(() => {
        if (this.onload) this.onload();
      }, 0);
    }
  };
  try {
    // The form keeps the message and shows the error: a rejected selection used
    // to resolve to [] and post the reply with no attachment at all.
    await assert.rejects(
      () => R.readFiles({ files: [{ type: 'text/plain', size: 10, name: 'note.txt' }] }),
      /PNG/,
      'a non-image selection is an error, not an empty attachment list'
    );
    await assert.rejects(
      () =>
        R.readFiles({
          files: [1, 2, 3, 4].map((n) => ({
            type: 'image/png',
            size: 10,
            name: `s${n}.png`,
            dataUrl: 'data:image/png;base64,AAA'
          }))
        }),
      /حداکثر ۳ تصویر/,
      'more than three files is an error too'
    );

    const files = await R.readFiles({
      files: [{ type: 'image/png', size: 10, name: 'screen.png', dataUrl: 'data:image/png;base64,AAA' }]
    });
    assert.deepEqual(files, [{ filename: 'screen.png', data: 'data:image/png;base64,AAA' }]);
  } finally {
    globalThis.FileReader = previous;
  }
});
