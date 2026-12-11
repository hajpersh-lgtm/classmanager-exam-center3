import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';

/**
 * Super Admin Security & Audit Center — end to end against real PostgreSQL.
 *
 * Covered here:
 *  - authorization matrix for every new route (anonymous 401, teacher/student
 *    403, forged role ignored, super admin 200);
 *  - audit explorer filtering, search, date range, deterministic pagination and
 *    detail access;
 *  - metadata redaction (password, token, national code) in the API response;
 *  - database-level immutability of `audit_events` (UPDATE, DELETE, TRUNCATE
 *    rejected) while INSERT keeps working;
 *  - the immutability migration rolling back and re-applying without losing a
 *    single audit row;
 *  - active-session listing without token hashes, the current-session flag, and
 *    server-side revocation (immediate 401 on the revoked token);
 *  - re-authentication and reason enforcement for session revocation and for an
 *    existing sensitive teacher action;
 *  - authentication-event visibility after revocation and the existing
 *    retention job leaving audit rows untouched.
 */
// The fixture student signs in with the transitional username contract; the
// production default stays national-code-only.
process.env.STUDENT_LEGACY_LOGIN = '1';
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'security-audit-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'security-audit-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'security-audit-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_audit_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('security and audit center — audit explorer, immutability and sessions', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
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

  const api = helpers.api;
  const state: { token: string; adminId: string; password: string } = {
    token: '',
    adminId: '',
    password: 'SecurityAuditAdmin123!'
  };

  async function bootstrapAdmin() {
    const created = await api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر امنیت', email: helpers.uniqueEmail('security-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.adminId = created.body.user.id;
    const login = await api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  async function grant(scope: string, password = state.password) {
    const result = await api(ctx, 'POST', '/admin/reauth', { password, scope }, state.token);
    return result;
  }

  async function insertAudit(overrides: {
    action: string;
    entity?: string;
    entityId?: string;
    actorUserId?: string | null;
    actorStudentId?: string | null;
    metadata?: Record<string, unknown>;
    ip?: string;
  }) {
    const rows = await ctx.dataSource.query(
      `INSERT INTO audit_events (workspace_id, actor_user_id, actor_student_id, action, entity, entity_id, metadata, ip)
       VALUES (NULL, $1, $2, $3, $4, $5, $6::jsonb, $7)
       RETURNING id`,
      [
        overrides.actorUserId || null,
        overrides.actorStudentId || null,
        overrides.action,
        overrides.entity || '',
        overrides.entityId || '',
        JSON.stringify(overrides.metadata || {}),
        overrides.ip || '127.0.0.1'
      ]
    );
    return rows[0].id as string;
  }

  async function countAudit() {
    const rows = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM audit_events`);
    return Number(rows?.[0]?.n || 0);
  }

  let teacher: { id: string; email: string; password: string; workspaceId: string; token: string } = {
    id: '',
    email: '',
    password: 'Secret12345',
    workspaceId: '',
    token: ''
  };
  let student: { id: string; username: string; password: string; token: string } = {
    id: '',
    username: '',
    password: 'Student123',
    token: ''
  };

  async function makeTeacher() {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('audit-teacher');
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'معلم حسابرسی',
      email,
      password: teacher.password,
      workspaceName: 'فضای حسابرسی'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const id = registered.body.user.id as string;
    await helpers.activateTeacherFixture(ctx, id, registered.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: teacher.password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    teacher = {
      id,
      email,
      password: teacher.password,
      workspaceId: registered.body.workspace.id,
      token: login.body.accessToken
    };
  }

  async function makeStudent() {
    const cls = await api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/classes`, { name: 'کلاس حسابرسی' }, teacher.token);
    assert.equal(cls.status, 201, JSON.stringify(cls.body));
    const username = helpers.uniqueUsername('audit-student');
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/students`,
      { fullName: 'دانش‌آموز حسابرسی', classId: cls.body.id, username, password: student.password },
      teacher.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await api(ctx, 'POST', '/auth/student/login', { username, password: student.password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    student = { id: created.body.id, username, password: student.password, token: login.body.accessToken };
  }

  await t.test('bootstrap creates the single super admin', async () => {
    await bootstrapAdmin();
    const me = await api(ctx, 'GET', '/auth/me', undefined, state.token);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.role, 'super_admin');
  });

  await t.test('authorization matrix: anonymous 401, teacher/student 403, forged role ignored', async () => {
    await makeTeacher();
    await makeStudent();

    for (const path of ['/admin/audit-events', '/admin/audit-events/facets', '/admin/sessions']) {
      const anon = await api(ctx, 'GET', path);
      assert.equal(anon.status, 401, `${path} anonymous should be 401: ${JSON.stringify(anon.body)}`);

      const asTeacher = await api(ctx, 'GET', path, undefined, teacher.token);
      assert.equal(asTeacher.status, 403, `${path} teacher should be 403: ${JSON.stringify(asTeacher.body)}`);

      const asStudent = await api(ctx, 'GET', path, undefined, student.token);
      assert.equal(asStudent.status, 403, `${path} student should be 403: ${JSON.stringify(asStudent.body)}`);

      const forged = await api(ctx, 'GET', path, undefined, teacher.token, {
        'x-role': 'super_admin',
        'x-platform-admin': 'true',
        'x-admin': 'true'
      });
      assert.equal(forged.status, 403, `${path} forged role should stay 403: ${JSON.stringify(forged.body)}`);

      const asAdmin = await api(ctx, 'GET', path, undefined, state.token);
      assert.equal(asAdmin.status, 200, `${path} admin should be 200: ${JSON.stringify(asAdmin.body)}`);
    }

    // A role supplied in the query string is never consulted either.
    const queryRole = await api(ctx, 'GET', '/admin/audit-events?role=super_admin&isPlatformAdmin=true', undefined, teacher.token);
    assert.equal(queryRole.status, 403);
  });

  await t.test('audit explorer filters, searches and paginates deterministically', async () => {
    const authId = await insertAudit({
      action: 'auth.test.login',
      entity: 'user',
      entityId: randomUUID(),
      actorUserId: state.adminId,
      metadata: { method: 'password' }
    });
    const targetEntityId = randomUUID();
    const accountId = await insertAudit({
      action: 'admin.teacher.test_suspend',
      entity: 'test_user',
      entityId: targetEntityId,
      actorUserId: state.adminId
    });
    const contentId = await insertAudit({
      action: 'exam.test_published',
      entity: 'exam',
      entityId: randomUUID(),
      actorUserId: teacher.id
    });

    const auth = await api(ctx, 'GET', '/admin/audit-events?category=authentication&pageSize=100', undefined, state.token);
    assert.equal(auth.status, 200, JSON.stringify(auth.body));
    assert.ok(auth.body.items.every((item: any) => item.category === 'authentication'));
    assert.ok(auth.body.items.some((item: any) => item.id === authId));

    const account = await api(ctx, 'GET', '/admin/audit-events?category=account&pageSize=100', undefined, state.token);
    assert.equal(account.status, 200, JSON.stringify(account.body));
    assert.ok(account.body.items.every((item: any) => item.category === 'account'));
    assert.ok(account.body.items.some((item: any) => item.id === accountId));

    const content = await api(ctx, 'GET', '/admin/audit-events?category=content&pageSize=100', undefined, state.token);
    assert.ok(content.body.items.some((item: any) => item.id === contentId));

    const exact = await api(
      ctx,
      'GET',
      '/admin/audit-events?action=admin.teacher.test_suspend&pageSize=100',
      undefined,
      state.token
    );
    assert.equal(exact.body.total, 1);
    assert.equal(exact.body.items[0].id, accountId);

    const byEntity = await api(
      ctx,
      'GET',
      '/admin/audit-events?entity=test_user&entityId=' + encodeURIComponent(targetEntityId) + '&pageSize=100',
      undefined,
      state.token
    );
    assert.equal(byEntity.body.total, 1);
    assert.equal(byEntity.body.items[0].id, accountId);

    const search = await api(ctx, 'GET', '/admin/audit-events?q=test_published&pageSize=100', undefined, state.token);
    assert.ok(search.body.items.some((item: any) => item.id === contentId));

    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const emptyRange = await api(
      ctx,
      'GET',
      '/admin/audit-events?action=auth.test.login&from=' + future + '&pageSize=100',
      undefined,
      state.token
    );
    assert.equal(emptyRange.body.total, 0);

    const facets = await api(ctx, 'GET', '/admin/audit-events/facets', undefined, state.token);
    assert.equal(facets.status, 200, JSON.stringify(facets.body));
    assert.ok(facets.body.actions.some((item: any) => item.value === 'admin.teacher.test_suspend'));
    assert.ok(facets.body.entities.some((item: any) => item.value === 'exam'));

    // Five rows with one shared, unique prefix; pages must not overlap.
    for (let index = 0; index < 5; index += 1) {
      await insertAudit({ action: `test.page.row_${index}`, entity: 'test_page', actorUserId: state.adminId });
    }
    const first = await api(ctx, 'GET', '/admin/audit-events?q=test.page.&pageSize=2&page=1', undefined, state.token);
    const second = await api(ctx, 'GET', '/admin/audit-events?q=test.page.&pageSize=2&page=2', undefined, state.token);
    const third = await api(ctx, 'GET', '/admin/audit-events?q=test.page.&pageSize=2&page=3', undefined, state.token);
    assert.equal(first.body.total, 5);
    assert.equal(first.body.items.length, 2);
    assert.equal(second.body.items.length, 2);
    assert.equal(third.body.items.length, 1);
    const ids = [...first.body.items, ...second.body.items, ...third.body.items].map((item: any) => item.id);
    assert.equal(new Set(ids).size, 5, 'pagination must never repeat a row');
  });

  await t.test('audit detail redacts passwords, tokens and national codes', async () => {
    const secretPassword = 'SuperSecret-' + randomBytes(4).toString('hex');
    const rawToken = randomBytes(32).toString('hex');
    const rawNationalCode = '0012345678';
    const id = await insertAudit({
      action: 'admin.test.redaction',
      entity: 'user',
      entityId: state.adminId,
      actorUserId: state.adminId,
      metadata: {
        reason: 'بررسی امنیتی؛ کد ملی ' + rawNationalCode + '؛ توکن ' + rawToken,
        password: secretPassword,
        token: rawToken,
        nationalCode: rawNationalCode,
        note: rawNationalCode,
        count: 2,
        nested: { secret: 'hidden-value' }
      }
    });

    const detail = await api(ctx, 'GET', `/admin/audit-events/${id}`, undefined, state.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const expectedSafeReason =
      'بررسی امنیتی؛ کد ملی \u2022\u2022\u2022\u2022\u2022\u20225678؛ توکن [redacted]';
    assert.equal(detail.body.reason, expectedSafeReason);
    const list = await api(ctx, 'GET', '/admin/audit-events?action=admin.test.redaction&pageSize=10', undefined, state.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.items.find((item: any) => item.id === id)?.reason, expectedSafeReason);
    assert.equal(detail.body.metadata.password, '[redacted]');
    assert.equal(detail.body.metadata.token, '[redacted]');
    assert.equal(detail.body.metadata.nationalCode, '[redacted]');
    assert.equal(detail.body.metadata.note, '\u2022\u2022\u2022\u2022\u2022\u20225678');
    assert.equal(detail.body.metadata.count, 2);
    assert.equal(detail.body.metadata.nested.secret, '[redacted]');

    const serialized = JSON.stringify(detail.body);
    assert.equal(serialized.includes(secretPassword), false, 'password must never be returned');
    assert.equal(serialized.includes(rawToken), false, 'token must never be returned');
    assert.equal(serialized.includes(rawNationalCode), false, 'national code must never be returned');
    assert.equal(serialized.includes(rawToken), false, 'reason must never expose token-like values');
  });

  await t.test('audit_events refuses UPDATE, DELETE and TRUNCATE but accepts INSERT', async () => {
    const id = await insertAudit({ action: 'admin.test.immutable', entity: 'audit_event', entityId: '' });

    await assert.rejects(
      ctx.dataSource.query(`UPDATE audit_events SET action = 'tampered' WHERE id = $1`, [id]),
      /append-only/i
    );
    await assert.rejects(ctx.dataSource.query(`DELETE FROM audit_events WHERE id = $1`, [id]), /append-only/i);
    await assert.rejects(ctx.dataSource.query(`TRUNCATE audit_events`), /append-only/i);

    const rows = await ctx.dataSource.query(`SELECT action FROM audit_events WHERE id = $1`, [id]);
    assert.equal(rows[0].action, 'admin.test.immutable', 'the row must be unchanged');

    const inserted = await insertAudit({ action: 'admin.test.insert_ok', entity: 'audit_event' });
    assert.ok(inserted);
  });

  await t.test('immutability migration rolls back and re-applies without losing audit rows', async () => {
    const before = await countAudit();
    assert.ok(before > 0);

    // Revert every migration newer than AuditImmutability first, so the undo
    // below exercises this migration's own down() regardless of chain length.
    await helpers.undoMigrationsNewerThan(ctx.dataSource, 'AuditImmutability1700000002900');
    await ctx.dataSource.undoLastMigration();
    const afterDown = await countAudit();
    assert.equal(afterDown, before, 'down must not delete audit rows');
    const downTriggers = await ctx.dataSource.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'audit_events'::regclass AND NOT tgisinternal`
    );
    assert.equal(downTriggers.length, 0, 'down removes exactly its triggers');

    await ctx.dataSource.runMigrations();
    const afterUp = await countAudit();
    assert.equal(afterUp, before, 'up must not rewrite audit rows');
    const upTriggers = await ctx.dataSource.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'audit_events'::regclass AND NOT tgisinternal`
    );
    assert.equal(upTriggers.length, 2);
  });

  await t.test('sessions list active devices without token hashes and flag the current one', async () => {
    const list = await api(ctx, 'GET', '/admin/sessions?pageSize=100', undefined, state.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(list.body.total >= 2);

    for (const item of list.body.items) {
      assert.equal('accessHash' in item, false);
      assert.equal('refreshHash' in item, false);
      assert.equal('access_hash' in item, false);
      assert.equal('refresh_hash' in item, false);
      assert.ok(item.device && typeof item.device.label === 'string');
      assert.ok(item.account && item.account.kind);
    }

    const current = list.body.items.filter((item: any) => item.current === true);
    assert.equal(current.length, 1, 'exactly one session is the caller’s own');
    assert.equal(current[0].account.id, state.adminId);

    const mine = await api(
      ctx,
      'GET',
      '/admin/sessions?kind=user&q=' + encodeURIComponent(teacher.email) + '&pageSize=100',
      undefined,
      state.token
    );
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.ok(mine.body.items.length >= 1);
    assert.equal(mine.body.items[0].account.email, teacher.email);
    assert.equal(mine.body.items[0].current, false);
  });

  await t.test('session revocation requires re-auth and a reason, and takes effect immediately', async () => {
    const list = await api(
      ctx,
      'GET',
      '/admin/sessions?q=' + encodeURIComponent(teacher.email) + '&pageSize=100',
      undefined,
      state.token
    );
    const target = list.body.items[0];
    assert.ok(target && target.id);

    const withoutReauth = await api(
      ctx,
      'POST',
      `/admin/sessions/${target.id}/revoke`,
      { reason: 'ابطال آزمایشی' },
      state.token
    );
    assert.equal(withoutReauth.status, 403, JSON.stringify(withoutReauth.body));
    assert.equal(withoutReauth.body.error.code, 'REAUTH_REQUIRED');

    const wrongPassword = await grant('session.revoke', 'definitely-not-the-password');
    assert.equal(wrongPassword.status, 403, JSON.stringify(wrongPassword.body));

    const goodGrant = await grant('session.revoke');
    assert.equal(goodGrant.status, 201, JSON.stringify(goodGrant.body));
    const reauthToken = goodGrant.body.token;
    assert.ok(reauthToken);

    const noReason = await api(
      ctx,
      'POST',
      `/admin/sessions/${target.id}/revoke`,
      {},
      state.token,
      { 'x-admin-reauth': reauthToken }
    );
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));

    const reason = 'ابطال آزمایشی نشست معلم';
    const revoked = await api(
      ctx,
      'POST',
      `/admin/sessions/${target.id}/revoke`,
      { reason },
      state.token,
      { 'x-admin-reauth': reauthToken }
    );
    assert.equal(revoked.status, 201, JSON.stringify(revoked.body));
    assert.equal(revoked.body.revoked, 1);

    // The revoked token is refused on its very next request: the guard re-reads
    // the row, so nothing depends on the browser hiding the session.
    const after = await api(ctx, 'GET', '/auth/me', undefined, teacher.token);
    assert.equal(after.status, 401, JSON.stringify(after.body));

    const again = await api(
      ctx,
      'POST',
      `/admin/sessions/${target.id}/revoke`,
      { reason },
      state.token,
      { 'x-admin-reauth': reauthToken }
    );
    assert.equal(again.status, 409, JSON.stringify(again.body));

    // The decision is in the immutable audit trail with its reason.
    const audit = await api(
      ctx,
      'GET',
      '/admin/audit-events?action=admin.session.revoked&pageSize=100',
      undefined,
      state.token
    );
    const row = audit.body.items.find((item: any) => item.entityId === target.id);
    assert.ok(row, 'the revocation must be audited');
    assert.equal(row.reason, reason);
    const detail = await api(ctx, 'GET', `/admin/audit-events/${row.id}`, undefined, state.token);
    assert.equal(detail.body.actor.id, state.adminId);
    assert.equal(detail.body.metadata.reason, reason);

    // The account's own authentication history sees the revocation too.
    const events = await api(
      ctx,
      'GET',
      '/admin/auth-events?type=session.revoked&q=' + encodeURIComponent(teacher.email) + '&pageSize=100',
      undefined,
      state.token
    );
    assert.equal(events.status, 200, JSON.stringify(events.body));
    assert.ok(events.body.items.some((item: any) => item.reason === 'admin.revoked'));
  });

  await t.test('revoke-all for an account invalidates every live session', async () => {
    const goodGrant = await grant('session.revoke');
    const reauthToken = goodGrant.body.token;
    const reason = 'پاک‌سازی نشست‌های حساب دانش‌آموز';

    const result = await api(
      ctx,
      'POST',
      `/admin/accounts/student/${student.id}/sessions/revoke-all`,
      { reason },
      state.token,
      { 'x-admin-reauth': reauthToken }
    );
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.ok(result.body.revoked >= 1);

    const after = await api(ctx, 'GET', '/auth/me', undefined, student.token);
    assert.equal(after.status, 401, JSON.stringify(after.body));

    const again = await api(
      ctx,
      'POST',
      `/admin/accounts/student/${student.id}/sessions/revoke-all`,
      { reason },
      state.token,
      { 'x-admin-reauth': reauthToken }
    );
    assert.equal(again.status, 409, JSON.stringify(again.body));

    const audit = await api(
      ctx,
      'GET',
      '/admin/audit-events?action=admin.session.revoked_all&entity=student&entityId=' + encodeURIComponent(student.id),
      undefined,
      state.token
    );
    assert.equal(audit.body.total, 1);
    assert.equal(audit.body.items[0].reason, reason);
  });

  await t.test('an existing sensitive teacher action still enforces scoped re-auth and reason', async () => {
    const noToken = await api(ctx, 'POST', `/admin/teachers/${teacher.id}/suspend`, { reason: 'تعلیق آزمایشی' }, state.token);
    assert.equal(noToken.status, 403, JSON.stringify(noToken.body));
    assert.equal(noToken.body.error.code, 'REAUTH_REQUIRED');

    const goodGrant = await grant('teacher.suspend');
    const reauthToken = goodGrant.body.token;
    const suspended = await api(
      ctx,
      'POST',
      `/admin/teachers/${teacher.id}/suspend`,
      { reason: 'تعلیق آزمایشی برای بررسی امنیتی' },
      state.token,
      { 'x-admin-reauth': reauthToken }
    );
    assert.equal(suspended.status, 201, JSON.stringify(suspended.body));

    const audit = await api(
      ctx,
      'GET',
      '/admin/audit-events?action=admin.teacher.suspended&entityId=' + encodeURIComponent(teacher.id),
      undefined,
      state.token
    );
    assert.equal(audit.body.total, 1);
    assert.equal(audit.body.items[0].reason, 'تعلیق آزمایشی برای بررسی امنیتی');
  });

  await t.test('authentication events stay visible and retention never touches audit rows', async () => {
    const events = await api(ctx, 'GET', '/admin/auth-events?pageSize=100', undefined, state.token);
    assert.equal(events.status, 200, JSON.stringify(events.body));
    assert.ok(events.body.items.some((item: any) => item.eventType === 'login.success'));
    for (const item of events.body.items) {
      assert.equal('accessToken' in item, false);
      assert.equal('refreshToken' in item, false);
      assert.equal('password' in item, false);
    }

    const beforeAudit = await countAudit();
    const oldEvent = await ctx.dataSource.query(
      `INSERT INTO auth_events (user_id, event_type, outcome, reason, created_at)
       VALUES ($1, 'login.failed', 'failure', 'invalid_credentials', now() - interval '200 days')
       RETURNING id`,
      [state.adminId]
    );
    const oldId = oldEvent[0].id as string;

    const { AuthEventsService } = await import('../modules/auth/auth-events.service');
    const service = ctx.app.get(AuthEventsService);
    const purge = await service.purgeExpired(new Date(), 90);
    assert.ok(purge.deleted >= 1);
    assert.equal(purge.failed, false);

    const remaining = await ctx.dataSource.query(`SELECT id FROM auth_events WHERE id = $1`, [oldId]);
    assert.equal(remaining.length, 0, 'the expired authentication event is gone');
    const afterAudit = await countAudit();
    assert.equal(afterAudit, beforeAudit + 1, 'the purge writes one audit row and deletes none');
  });
});
