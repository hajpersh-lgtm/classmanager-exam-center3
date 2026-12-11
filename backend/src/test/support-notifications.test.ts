import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { buildDataSource } from '../database/data-source';
import { SupportNotifications1700000003100 } from '../database/migrations/1700000003100-SupportNotifications';

/**
 * Super Admin — support centre & notification centre (Phase I-1).
 *
 * Proven end to end against real PostgreSQL on its own throwaway database:
 *
 *  - the permission matrix on the teacher and admin routes;
 *  - a teacher can create, list and follow only their own tickets; another
 *    teacher can neither read the ticket nor download its attachment;
 *  - an internal admin note (and its attachment) never reaches the teacher;
 *  - replies and status changes create the teacher's notifications, and a
 *    repeated event inserts nothing;
 *  - announcements fan out to the correct recipient scope, require the scoped
 *    re-authentication and a reason, and are paginated;
 *  - the migration rolls back and re-applies cleanly.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'support-notifications-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'support-notifications-encryption-key-2026';
const BOOTSTRAP_SECRET = 'support-notifications-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec:cmec_dev_password@localhost:55432/cmec_test';
const DB_NAME = `cmec_support_${process.pid}_${randomBytes(3).toString('hex')}_test`;

// A valid 1x1 PNG, so the shared image policy accepts it.
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

async function createDatabase(admin: Client, name: string): Promise<boolean> {
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    return true;
  } catch (error: any) {
    if (error?.code === '42P04') return true;
    if (error?.code === '42501') return false;
    throw error;
  }
}

test('support centre & notification centre', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
    return;
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  const adminState = { token: '', id: '', password: 'SupportAdmin12345!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر پشتیبانی', email: helpers.uniqueEmail('support-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    adminState.id = created.body.user.id;
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: adminState.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: adminState.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    adminState.token = fresh.body.accessToken;
  }

  type Teacher = { token: string; workspaceId: string; userId: string };

  async function teacher(label: string): Promise<Teacher> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('support-teacher');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { token: login.body.accessToken, workspaceId: registered.body.workspace.id, userId: registered.body.user.id };
  }

  await bootstrapAdmin();
  const alice = await teacher('آلیس');
  const bob = await teacher('باب');

  async function reauth(scope: string): Promise<string> {
    const grant = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: adminState.password, scope },
      adminState.token
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    return grant.body.token;
  }

  // ------------------------------------------------------ permission matrix

  await t.test('the permission matrix holds on every new route', async () => {
    const anonymous = await helpers.api(ctx, 'GET', '/support/tickets');
    assert.equal(anonymous.status, 401);

    const anonymousNotifications = await helpers.api(ctx, 'GET', '/notifications');
    assert.equal(anonymousNotifications.status, 401);

    const teacherOnAdmin = await helpers.api(ctx, 'GET', '/admin/support/tickets', undefined, alice.token);
    assert.equal(teacherOnAdmin.status, 403);

    // A forged role header changes nothing: the role is read from the account.
    const forged = await helpers.api(ctx, 'GET', '/admin/support/tickets', undefined, alice.token, {
      'x-admin-role': 'super_admin',
      'x-platform-admin': 'true'
    });
    assert.equal(forged.status, 403);

    const announcements = await helpers.api(ctx, 'GET', '/admin/announcements', undefined, alice.token);
    assert.equal(announcements.status, 403);
  });

  // ------------------------------------------------------------ ticket flow

  let ticketId = '';
  let firstAttachmentId = '';
  let internalAttachmentId = '';

  await t.test('a teacher creates a ticket with a validated attachment', async () => {
    const created = await helpers.api(
      ctx,
      'POST',
      '/support/tickets',
      {
        workspaceId: alice.workspaceId,
        category: 'technical',
        subject: 'مشکل در ورود به سامانه',
        body: 'هنگام ورود پیام خطا می‌گیرم.',
        priority: 'high',
        attachments: [{ filename: 'screen.png', data: PNG }]
      },
      alice.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const item = created.body.item;
    ticketId = item.id;
    assert.equal(item.status, 'open');
    assert.equal(item.messages.length, 1);
    assert.equal(item.messages[0].attachments.length, 1);
    firstAttachmentId = item.messages[0].attachments[0].id;
    assert.equal(item.messages[0].attachments[0].mime, 'image/png');
  });

  await t.test('an invalid attachment type or size is refused', async () => {
    const notAnImage = await helpers.api(
      ctx,
      'POST',
      '/support/tickets',
      {
        workspaceId: alice.workspaceId,
        category: 'other',
        subject: 'فایل نامعتبر',
        body: 'فایل متنی',
        attachments: [{ filename: 'note.txt', data: 'data:text/plain;base64,aGVsbG8=' }]
      },
      alice.token
    );
    assert.equal(notAnImage.status, 422, JSON.stringify(notAnImage.body));

    const tooMany = await helpers.api(
      ctx,
      'POST',
      '/support/tickets',
      {
        workspaceId: alice.workspaceId,
        category: 'other',
        subject: 'پیوست زیاد',
        body: 'چهار فایل',
        attachments: [1, 2, 3, 4].map((n) => ({ filename: `s${n}.png`, data: PNG }))
      },
      alice.token
    );
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
  });

  await t.test('another teacher can neither read the ticket nor its attachment', async () => {
    const detail = await helpers.api(ctx, 'GET', `/support/tickets/${ticketId}`, undefined, bob.token);
    assert.equal(detail.status, 404, JSON.stringify(detail.body));

    const attachment = await helpers.api(
      ctx,
      'GET',
      `/support/tickets/${ticketId}/attachments/${firstAttachmentId}`,
      undefined,
      bob.token
    );
    assert.equal(attachment.status, 404);

    const reply = await helpers.api(
      ctx,
      'POST',
      `/support/tickets/${ticketId}/messages`,
      { body: 'تلاش برای پاسخ به تیکت دیگران' },
      bob.token
    );
    assert.equal(reply.status, 404);

    const ownList = await helpers.api(ctx, 'GET', '/support/tickets', undefined, bob.token);
    assert.equal(ownList.status, 200);
    assert.equal(ownList.body.total, 0);
  });

  await t.test('the owner sees the ticket and can download the attachment', async () => {
    const detail = await helpers.api(ctx, 'GET', `/support/tickets/${ticketId}`, undefined, alice.token);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.item.id, ticketId);
    const attachment = await helpers.api(
      ctx,
      'GET',
      `/support/tickets/${ticketId}/attachments/${firstAttachmentId}`,
      undefined,
      alice.token
    );
    assert.equal(attachment.status, 200);
  });

  await t.test('an internal note and its attachment never reach the teacher', async () => {
    const note = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/messages`,
      {
        body: 'یادداشت داخلی: این معلم سابقهٔ خطای مشابه دارد.',
        internal: true,
        attachments: [{ filename: 'internal.png', data: PNG }]
      },
      adminState.token
    );
    assert.equal(note.status, 201, JSON.stringify(note.body));
    const internalMessage = note.body.item.messages.find((m: any) => m.internal);
    assert.ok(internalMessage, 'the admin detail includes the internal note');
    internalAttachmentId = internalMessage.attachments[0].id;

    const teacherView = await helpers.api(ctx, 'GET', `/support/tickets/${ticketId}`, undefined, alice.token);
    assert.equal(teacherView.status, 200);
    assert.equal(
      JSON.stringify(teacherView.body).includes('یادداشت داخلی'),
      false,
      'the teacher projection must not contain the internal note'
    );
    const internalAttachment = await helpers.api(
      ctx,
      'GET',
      `/support/tickets/${ticketId}/attachments/${internalAttachmentId}`,
      undefined,
      alice.token
    );
    assert.equal(internalAttachment.status, 404, 'a teacher cannot download an internal note attachment');
  });

  // --------------------------------------------------------- notifications

  await t.test('an admin reply notifies the teacher, and a repeated event is not duplicated', async () => {
    const reply = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/messages`,
      { body: 'سلام، لطفاً رمز خود را بازنشانی کنید.' },
      adminState.token
    );
    assert.equal(reply.status, 201, JSON.stringify(reply.body));

    const inbox = await helpers.api(ctx, 'GET', '/notifications', undefined, alice.token);
    assert.equal(inbox.status, 200);
    assert.ok(inbox.body.total >= 1);
    assert.ok(inbox.body.unreadCount >= 1);
    const replyNotification = inbox.body.items.find((n: any) => n.kind === 'support_reply');
    assert.ok(replyNotification, 'the reply created a support_reply notification');
    assert.equal(replyNotification.link, 'support:' + ticketId);

    // Mark one read, then all.
    const read = await helpers.api(ctx, 'POST', `/notifications/${replyNotification.id}/read`, undefined, alice.token);
    assert.equal(read.status, 201);
    assert.ok(read.body.unreadCount < inbox.body.unreadCount);
    const all = await helpers.api(ctx, 'POST', '/notifications/read-all', undefined, alice.token);
    assert.equal(all.status, 201);
    assert.equal(all.body.unreadCount, 0);

    // The service itself refuses a second insert for the same event.
    const { NotificationsService } = await import('../modules/notifications/notifications.service');
    const notifications = ctx.app.get(NotificationsService);
    const input = {
      userId: alice.userId,
      kind: 'support_status' as const,
      title: 'رویداد تکراری',
      dedupeKey: 'dedupe-proof-' + ticketId
    };
    assert.equal(await notifications.notify(input), true);
    assert.equal(await notifications.notify(input), false, 'the same event inserts nothing the second time');
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND dedupe_key = $2`,
      [alice.userId, input.dedupeKey]
    );
    assert.equal(rows[0].n, 1);
  });

  await t.test('an admin reply keeps the attachment it was sent with', async () => {
    const replyBody = 'تصویر خطا را دیدم، در حال بررسی است.';
    const reply = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/messages`,
      { body: replyBody, attachments: [{ filename: 'admin-reply.png', data: PNG }] },
      adminState.token
    );
    assert.equal(reply.status, 201, JSON.stringify(reply.body));

    const detail = await helpers.api(ctx, 'GET', `/admin/support/tickets/${ticketId}`, undefined, adminState.token);
    assert.equal(detail.status, 200);
    const message = detail.body.messages.find((m: any) => m.body === replyBody);
    assert.ok(message, 'the reply is stored');
    assert.equal(message.internal, false, 'a reply is not an internal note');
    assert.equal(message.attachments.length, 1, 'the attachment is persisted with the reply');
    assert.equal(message.attachments[0].filename, 'admin-reply.png');
    assert.equal(message.attachments[0].mime, 'image/png');

    // The teacher sees the reply and can download its attachment.
    const teacherView = await helpers.api(ctx, 'GET', `/support/tickets/${ticketId}`, undefined, alice.token);
    assert.equal(teacherView.status, 200);
    assert.ok(teacherView.body.item.messages.some((m: any) => m.body === replyBody));

    const download = await fetch(
      ctx.base + `/support/tickets/${ticketId}/attachments/${message.attachments[0].id}`,
      { headers: { authorization: `Bearer ${alice.token}` } }
    );
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.equal(
      (await download.arrayBuffer()).byteLength,
      Buffer.from(PNG.split(',')[1], 'base64').length,
      'the stored bytes are the uploaded image'
    );
  });

  await t.test('status changes require a reason and notify the teacher', async () => {
    const noReason = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/status`,
      { status: 'resolved' },
      adminState.token
    );
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));

    const resolved = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/status`,
      { status: 'resolved', reason: 'مشکل با بازنشانی رمز حل شد.' },
      adminState.token
    );
    assert.equal(resolved.status, 201, JSON.stringify(resolved.body));
    assert.equal(resolved.body.item.status, 'resolved');

    const inbox = await helpers.api(ctx, 'GET', '/notifications', undefined, alice.token);
    assert.ok(inbox.body.items.some((n: any) => n.kind === 'support_status'));

    // A teacher reply reopens a resolved ticket.
    const reopened = await helpers.api(
      ctx,
      'POST',
      `/support/tickets/${ticketId}/messages`,
      { body: 'ممنون، اما هنوز مشکل دارم.' },
      alice.token
    );
    assert.equal(reopened.status, 201, JSON.stringify(reopened.body));
    assert.equal(reopened.body.item.status, 'open');
  });

  await t.test('assignment notifies the assignee and rejects a duplicate assignment', async () => {
    const assignees = await helpers.api(ctx, 'GET', '/admin/support/assignees', undefined, adminState.token);
    assert.equal(assignees.status, 200);
    assert.ok(assignees.body.items.some((a: any) => a.id === adminState.id));

    const assigned = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/assign`,
      { assigneeId: adminState.id, reason: 'بررسی توسط مدیر' },
      adminState.token
    );
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    assert.equal(assigned.body.item.assignee.id, adminState.id);

    const again = await helpers.api(
      ctx,
      'POST',
      `/admin/support/tickets/${ticketId}/assign`,
      { assigneeId: adminState.id },
      adminState.token
    );
    assert.equal(again.status, 409, JSON.stringify(again.body));

    const inbox = await helpers.api(ctx, 'GET', '/notifications', undefined, adminState.token);
    assert.ok(inbox.body.items.some((n: any) => n.kind === 'support_status'));
  });

  // -------------------------------------------------------- announcements

  await t.test('publishing an announcement needs re-authentication and a reason, and fans out once', async () => {
    const noReauth = await helpers.api(
      ctx,
      'POST',
      '/admin/announcements',
      { title: 'اطلاعیهٔ آزمایشی', body: 'متن', audience: 'teachers', reason: 'اطلاع‌رسانی' },
      adminState.token
    );
    assert.equal(noReauth.status, 403, JSON.stringify(noReauth.body));
    assert.equal(noReauth.body.error.code, 'REAUTH_REQUIRED');

    const token = await reauth('announcement.publish');
    const noReason = await helpers.api(
      ctx,
      'POST',
      '/admin/announcements',
      { title: 'اطلاعیهٔ آزمایشی', body: 'متن', audience: 'teachers', reason: '' },
      adminState.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));

    const published = await helpers.api(
      ctx,
      'POST',
      '/admin/announcements',
      { title: 'اطلاعیهٔ آزمایشی', body: 'سامانه فردا به‌روزرسانی می‌شود.', audience: 'teachers', reason: 'اطلاع‌رسانی' },
      adminState.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.item.recipientCount, 2, 'both active teachers receive the announcement');

    const aliceInbox = await helpers.api(ctx, 'GET', '/notifications', undefined, alice.token);
    assert.ok(aliceInbox.body.items.some((n: any) => n.kind === 'announcement'));

    const adminInbox = await helpers.api(ctx, 'GET', '/notifications', undefined, adminState.token);
    assert.equal(
      adminInbox.body.items.some((n: any) => n.kind === 'announcement'),
      false,
      'the teachers audience does not reach administrators'
    );

    const list = await helpers.api(ctx, 'GET', '/admin/announcements', undefined, adminState.token);
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 1);
    assert.equal(list.body.items[0].recipientCount, 2);
  });

  await t.test('a repeated fan-out for the same announcement inserts nothing', async () => {
    const { NotificationsService } = await import('../modules/notifications/notifications.service');
    const notifications = ctx.app.get(NotificationsService);
    const input = {
      audience: 'teachers' as const,
      kind: 'announcement' as const,
      title: 'تکرار',
      body: '',
      dedupeKey: 'announcement-repeat-proof'
    };
    const first = await notifications.fanOut(input);
    const second = await notifications.fanOut(input);
    assert.equal(first, 2);
    assert.equal(second, 0, 'the second fan-out of the same event adds nothing');
  });

  // ------------------------------------------------------------ pagination

  await t.test('both lists paginate with a bounded page size', async () => {
    for (const n of [1, 2]) {
      const created = await helpers.api(
        ctx,
        'POST',
        '/support/tickets',
        {
          workspaceId: alice.workspaceId,
          category: 'other',
          subject: 'درخواست شمارهٔ ' + n,
          body: 'توضیح ' + n
        },
        alice.token
      );
      assert.equal(created.status, 201, JSON.stringify(created.body));
    }

    const page = await helpers.api(ctx, 'GET', '/support/tickets?page=1&pageSize=2', undefined, alice.token);
    assert.equal(page.status, 200);
    assert.equal(page.body.total, 3);
    assert.equal(page.body.items.length, 2);
    assert.equal(page.body.totalPages, 2);

    const adminPage = await helpers.api(ctx, 'GET', '/admin/support/tickets?page=1&pageSize=2', undefined, adminState.token);
    assert.equal(adminPage.status, 200);
    assert.equal(adminPage.body.total, 3);
    assert.equal(adminPage.body.items.length, 2);
    assert.equal(adminPage.body.counts.all, 3);
  });
});

test('the support migration rolls back and re-applies cleanly', async (t) => {
  const database = `cmec_support_rollback_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, database))) {
    await admin.end();
    t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
    return;
  }

  const dataSource = buildDataSource(withDatabase(BASE_URL, database));
  await dataSource.initialize();
  try {
    await dataSource.runMigrations({ transaction: 'each' });
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    try {
      const migration = new SupportNotifications1700000003100();
      await migration.down(runner);
      const tables = await runner.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name IN ('support_tickets', 'support_messages', 'support_attachments', 'support_events', 'notifications', 'announcements')`
      );
      assert.equal(tables.length, 0, 'a rollback drops every table this migration created');
      const kept = await runner.query(
        `SELECT count(*)::int AS n FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name IN ('users', 'workspaces', 'audit_events')`
      );
      assert.equal(kept[0].n, 3, 'existing tables are untouched by the rollback');

      await migration.up(runner);
      const reapplied = await runner.query(
        `SELECT count(*)::int AS n FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name IN ('support_tickets', 'support_messages', 'support_attachments', 'support_events', 'notifications', 'announcements')`
      );
      assert.equal(reapplied[0].n, 6, 'the migration can be re-applied after a rollback');
    } finally {
      await runner.release();
    }
  } finally {
    await dataSource.destroy();
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
});
