import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { sha256 } from '../modules/auth/password';
import { AuthEventRetention } from '../modules/auth/auth-events-retention.service';

/**
 * Phase 2 — authentication events and retention, end to end against real
 * PostgreSQL on its own throwaway database.
 *
 * Covered here:
 *  - a successful sign-in (teacher and student) is recorded with the request
 *    address and user agent;
 *  - a refused sign-in is recorded for an unknown account and a wrong password
 *    alike, with the same API answer and no account id on either row;
 *  - the account state (pending / suspended) is recorded only after the
 *    password proved ownership;
 *  - sign-out, an expired refresh session and a password change that revokes
 *    sessions are recorded;
 *  - no password, token or national code ever reaches the table;
 *  - a signed-in account reads only its own history, and cannot widen the
 *    scope with a query parameter; anonymous and teacher callers cannot read
 *    the platform log;
 *  - the admin list paginates and filters by type, outcome, account, search
 *    and date range; the summary counts real rows and flags repeated failures;
 *  - retention deletes rows older than 90 days, keeps newer ones, and never
 *    touches `audit_events` (the purge itself is audited);
 *  - the migration rolls back and re-applies.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'auth-events-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'auth-events-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'auth-events-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';
const DB_NAME = `cmec_auth_events_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('authentication events — recording, access control, filters and retention', async (t) => {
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

  const state: { token: string; adminId: string; password: string; tokens: string[] } = {
    token: '',
    adminId: '',
    password: 'AuthEventsAdmin123!',
    tokens: []
  };
  /** Distinctive values that must never appear in the log. */
  const SECRETS = ['NeverStoreMe2026', 'ChangedPass2026', 'StudentSecret2026'];

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر رویدادها', email: helpers.uniqueEmail('auth-events-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.adminId = created.body.user.id;
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  async function createTeacher(name: string, options: { activate?: boolean } = {}) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('auth-events-teacher');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    if (options.activate !== false) {
      await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    }
    return { id: registered.body.user.id as string, email, password, workspaceId: registered.body.workspace.id as string };
  }

  function login(email: string, password: string, headers: Record<string, string> = {}) {
    return helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password }, undefined, headers);
  }

  const rowsOf = (where: string, params: unknown[] = []) =>
    ctx.dataSource.query(`SELECT * FROM auth_events WHERE ${where} ORDER BY created_at DESC`, params);

  const audit = (action: string) =>
    ctx.dataSource.query(
      'SELECT actor_user_id, entity, entity_id, metadata::text AS metadata FROM audit_events WHERE action = $1 ORDER BY created_at DESC LIMIT 1',
      [action]
    );

  /** A teacher workspace with one imported student who has signed in once. */
  async function createStudentAccount(name: string, codeIndex: number) {
    const teacher = await createTeacher(name);
    const teacherLogin = await login(teacher.email, teacher.password);
    assert.equal(teacherLogin.status, 201, JSON.stringify(teacherLogin.body));
    const nationalCode = helpers.fixtureNationalCode(codeIndex);
    const password = 'StudentSecret2026';
    const classroom = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/classes`,
      { name: 'کلاس ' + name, grade: 'ششم' },
      teacherLogin.body.accessToken
    );
    assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
    const imported = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/students/import`,
      { students: [{ fullName: 'دانش‌آموز ' + name, nationalCode, password, classId: classroom.body.id }] },
      teacherLogin.body.accessToken
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const studentId = imported.body.students[0].id as string;
    const session = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password });
    assert.equal(session.status, 201, JSON.stringify(session.body));
    state.tokens.push(session.body.accessToken, session.body.refreshToken);
    return { teacher, studentId, nationalCode, token: session.body.accessToken as string };
  }

  await t.test('bootstrap creates the super admin', async () => {
    await bootstrapAdmin();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, state.token);
    assert.equal(me.status, 200);
    assert.equal(me.body.role, 'super_admin');
    assert.ok(me.body.permissions.includes('admin.auth_events.view'), 'the panel permission is granted to the role');
  });

  // ------------------------------------------------------- successful sign-in

  await t.test('a successful teacher sign-in is recorded with address and agent', async () => {
    const teacher = await createTeacher('Auth Events Success');
    const ok = await login(teacher.email, teacher.password, { 'user-agent': 'AuthEventsTest/1.0' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    state.tokens.push(ok.body.accessToken, ok.body.refreshToken);

    const rows = await rowsOf(`user_id = $1 AND event_type = 'login.success'`, [teacher.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'success');
    assert.equal(rows[0].reason, '');
    assert.equal(rows[0].user_agent, 'AuthEventsTest/1.0');
    assert.ok(String(rows[0].ip).length > 0, 'the request address is stored');
    assert.deepEqual(rows[0].metadata, { method: 'password' });
  });

  await t.test('a successful student sign-in is recorded against the student', async () => {
    const teacher = await createTeacher('Auth Events Student Owner');
    const teacherLogin = await login(teacher.email, teacher.password);
    assert.equal(teacherLogin.status, 201, JSON.stringify(teacherLogin.body));

    const nationalCode = helpers.fixtureNationalCode(910001);
    const classroom = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/classes`,
      { name: 'کلاس رویداد', grade: 'ششم' },
      teacherLogin.body.accessToken
    );
    assert.equal(classroom.status, 201, JSON.stringify(classroom.body));

    const imported = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/students/import`,
      { students: [{ fullName: 'دانش‌آموز رویداد', nationalCode, password: SECRETS[2], classId: classroom.body.id }] },
      teacherLogin.body.accessToken
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1, JSON.stringify(imported.body));
    const studentId = imported.body.students[0].id as string;

    const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode,
      password: SECRETS[2]
    });
    assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
    assert.equal(studentLogin.body.student.id, studentId);
    state.tokens.push(studentLogin.body.accessToken, studentLogin.body.refreshToken);

    const rows = await rowsOf(`student_id = $1 AND event_type = 'login.success'`, [studentId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'success');
    assert.deepEqual(rows[0].metadata, { method: 'national_code' });

    // A refused student sign-in is recorded too, without an account id.
    const refused = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode,
      password: 'NeverStoreMe2026'
    });
    assert.equal(refused.status, 401);
    const failures = await rowsOf(`event_type = 'login.failed' AND reason = 'invalid_credentials'`, []);
    assert.ok(failures.length >= 1);
    assert.equal(failures[0].student_id, null, 'a wrong password is not attributed to the account');
  });

  // ---------------------------------------------------------- refused sign-in

  await t.test('a refused sign-in is recorded without any identity, identically', async () => {
    const teacher = await createTeacher('Auth Events Refused');
    const unknown = await login('nobody.' + helpers.uniqueEmail('x'), 'NeverStoreMe2026');
    const wrongPassword = await login(teacher.email, 'NeverStoreMe2026');
    assert.equal(unknown.status, 401, JSON.stringify(unknown.body));
    assert.equal(wrongPassword.status, 401, JSON.stringify(wrongPassword.body));
    assert.deepEqual(unknown.body, wrongPassword.body, 'the API answer never distinguishes an unknown account');

    const rows = await rowsOf(`event_type = 'login.failed' AND reason = 'invalid_credentials'`);
    assert.ok(rows.length >= 2);
    for (const row of rows.slice(0, 2)) {
      assert.equal(row.user_id, null, 'a refused attempt carries no account id');
      assert.equal(row.outcome, 'failure');
      assert.ok(String(row.ip).length > 0);
    }
  });

  await t.test('the account state is recorded only after the password proves ownership', async () => {
    const pending = await createTeacher('Auth Events Pending', { activate: false });
    const refused = await login(pending.email, pending.password);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const pendingRows = await rowsOf(`user_id = $1 AND event_type = 'login.failed'`, [pending.id]);
    assert.equal(pendingRows.length, 1);
    assert.equal(pendingRows[0].reason, 'account_pending');

    const suspended = await createTeacher('Auth Events Suspended');
    await ctx.dataSource.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [suspended.id]);
    const blocked = await login(suspended.email, suspended.password);
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    const suspendedRows = await rowsOf(`user_id = $1 AND event_type = 'login.failed'`, [suspended.id]);
    assert.equal(suspendedRows.length, 1);
    assert.equal(suspendedRows[0].reason, 'account_suspended');
  });

  // ------------------------------------------------ sign-out, expiry, revocation

  await t.test('signing out is recorded', async () => {
    const teacher = await createTeacher('Auth Events Logout');
    const session = await login(teacher.email, teacher.password);
    assert.equal(session.status, 201, JSON.stringify(session.body));
    const out = await helpers.api(ctx, 'POST', '/auth/logout', undefined, session.body.accessToken);
    assert.equal(out.status, 201, JSON.stringify(out.body));

    const rows = await rowsOf(`user_id = $1 AND event_type = 'logout'`, [teacher.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'success');

    const after = await helpers.api(ctx, 'GET', '/auth/me', undefined, session.body.accessToken);
    assert.equal(after.status, 401, 'the session really ended');
  });

  await t.test('an expired refresh session is recorded as an expiry', async () => {
    const teacher = await createTeacher('Auth Events Expired');
    const session = await login(teacher.email, teacher.password);
    assert.equal(session.status, 201, JSON.stringify(session.body));
    await ctx.dataSource.query(
      `UPDATE refresh_sessions SET refresh_expires_at = now() - interval '1 minute' WHERE refresh_hash = $1`,
      [sha256(session.body.refreshToken)]
    );

    const refreshed = await helpers.api(ctx, 'POST', '/auth/refresh', { refreshToken: session.body.refreshToken });
    assert.equal(refreshed.status, 401, JSON.stringify(refreshed.body));

    const rows = await rowsOf(`user_id = $1 AND event_type = 'session.expired'`, [teacher.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'refresh_expired');
    assert.equal(rows[0].outcome, 'failure');
  });

  await t.test('a password change records the sessions it revoked', async () => {
    const teacher = await createTeacher('Auth Events Password');
    const first = await login(teacher.email, teacher.password);
    const second = await login(teacher.email, teacher.password);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);

    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: teacher.password, newPassword: SECRETS[1] },
      first.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));

    const rows = await rowsOf(`user_id = $1 AND event_type = 'session.revoked' AND reason = 'password.changed'`, [
      teacher.id
    ]);
    assert.equal(rows.length, 1);
    assert.ok(Number(rows[0].metadata.count) >= 1, 'the revoked session count is recorded');
  });

  await t.test('revoking every session from a security action is recorded', async () => {
    const teacher = await createTeacher('Auth Events Logout All');
    const session = await login(teacher.email, teacher.password);
    const out = await helpers.api(ctx, 'POST', '/auth/logout-all', undefined, session.body.accessToken);
    assert.equal(out.status, 201, JSON.stringify(out.body));

    const rows = await rowsOf(`user_id = $1 AND event_type = 'session.revoked' AND reason = 'logout_all'`, [
      teacher.id
    ]);
    assert.equal(rows.length, 1);
    assert.ok(Number(rows[0].metadata.count) >= 1);
  });

  // ------------------------------------------------------------ no secrets

  await t.test('no password, token or national code ever reaches the log', async () => {
    const dump = await ctx.dataSource.query(
      `SELECT coalesce(string_agg(concat_ws('|', event_type, reason, ip, user_agent, metadata::text), E'\n'), '') AS text
         FROM auth_events`
    );
    const text = String(dump?.[0]?.text || '');
    assert.ok(text.length > 0, 'the log has content to inspect');
    for (const secret of SECRETS) {
      assert.equal(text.includes(secret), false, `a secret (${secret.length} chars) leaked into auth_events`);
    }
    for (const token of state.tokens) {
      if (token && token.length > 12) assert.equal(text.includes(token), false, 'a session token leaked into auth_events');
    }
    const code = helpers.fixtureNationalCode(910001);
    assert.equal(text.includes(code), false, 'a national code leaked into auth_events');

    // The schema itself has nowhere to put a credential.
    const columns = await ctx.dataSource.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'auth_events'`
    );
    const names = columns.map((row: any) => String(row.column_name));
    for (const forbidden of ['password', 'token', 'national_code', 'secret']) {
      assert.equal(names.some((name) => name.includes(forbidden)), false, `auth_events must not have a ${forbidden} column`);
    }
  });

  // ------------------------------------------------------- access control

  await t.test('a signed-in account reads only its own history', async () => {
    const mine = await createTeacher('Auth Events Mine');
    const other = await createTeacher('Auth Events Other');
    const mineSession = await login(mine.email, mine.password);
    const otherSession = await login(other.email, other.password);
    assert.equal(mineSession.status, 201);
    assert.equal(otherSession.status, 201);

    const anonymous = await helpers.api(ctx, 'GET', '/auth/events');
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

    const own = await helpers.api(ctx, 'GET', '/auth/events?pageSize=50', undefined, mineSession.body.accessToken);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    const counted = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM auth_events WHERE user_id = $1`, [mine.id]);
    assert.equal(own.body.total, counted[0].n, 'the total is exactly this account’s rows');
    assert.ok(own.body.items.length >= 1);
    assert.ok(own.body.items.every((item: any) => item.eventType && item.outcome && item.createdAt));

    // A query parameter cannot widen the scope.
    const widened = await helpers.api(
      ctx,
      'GET',
      `/auth/events?userId=${other.id}&pageSize=50`,
      undefined,
      mineSession.body.accessToken
    );
    assert.equal(widened.status, 200);
    assert.equal(widened.body.total, own.body.total, 'the identity always comes from the session');
  });

  await t.test('a student reads only their own history, never another account’s', async () => {
    const mine = await createStudentAccount('Auth Events Student Mine', 920001);
    const other = await createStudentAccount('Auth Events Student Other', 920002);

    // A second sign-in gives the first student more than one row to page over.
    const again = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: mine.nationalCode,
      password: 'StudentSecret2026'
    });
    assert.equal(again.status, 201, JSON.stringify(again.body));

    const anonymous = await helpers.api(ctx, 'GET', '/auth/events');
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

    const own = await helpers.api(ctx, 'GET', '/auth/events?pageSize=50', undefined, mine.token);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    const counted = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM auth_events WHERE student_id = $1`, [
      mine.studentId
    ]);
    assert.equal(own.body.total, counted[0].n, 'the total is exactly this student’s rows');
    assert.ok(own.body.items.length >= 2);
    assert.ok(own.body.items.every((item: any) => item.eventType === 'login.success'));

    const otherCount = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM auth_events WHERE student_id = $1`, [
      other.studentId
    ]);
    assert.equal(Number(otherCount[0].n), 1, 'the other student has a history of their own');
    assert.notEqual(own.body.total, Number(otherCount[0].n), 'the two histories are not the same set');

    // No query parameter reaches another account, student or teacher.
    const widened = await helpers.api(
      ctx,
      'GET',
      `/auth/events?studentId=${other.studentId}&userId=${other.teacher.id}&pageSize=50`,
      undefined,
      mine.token
    );
    assert.equal(widened.status, 200);
    assert.equal(widened.body.total, own.body.total, 'the identity always comes from the session');
  });

  await t.test('the personal history pages with the documented page/pageSize contract', async () => {
    const teacher = await createTeacher('Auth Events Paging');
    let token = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await helpers.resetAuthLimits(ctx);
      const session = await login(teacher.email, teacher.password);
      assert.equal(session.status, 201, JSON.stringify(session.body));
      token = session.body.accessToken;
      state.tokens.push(token);
    }
    const counted = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM auth_events WHERE user_id = $1`, [
      teacher.id
    ]);
    const total = Number(counted[0].n);
    assert.ok(total >= 3);

    const first = await helpers.api(ctx, 'GET', '/auth/events?page=1&pageSize=2', undefined, token);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.page, 1);
    assert.equal(first.body.pageSize, 2);
    assert.equal(first.body.items.length, 2);
    assert.equal(first.body.total, total);
    assert.equal(first.body.totalPages, Math.max(1, Math.ceil(total / 2)));

    const second = await helpers.api(ctx, 'GET', '/auth/events?page=2&pageSize=2', undefined, token);
    assert.equal(second.status, 200);
    assert.equal(second.body.page, 2);
    assert.notEqual(second.body.items[0].id, first.body.items[0].id, 'the second page is a different slice');

    const capped = await helpers.api(ctx, 'GET', '/auth/events?page=1&pageSize=500', undefined, token);
    assert.equal(capped.status, 200);
    assert.equal(capped.body.pageSize, 50, 'the server enforces the row cap');
    assert.ok(capped.body.items.length <= 50);

    const invalid = await helpers.api(ctx, 'GET', '/auth/events?page=0&pageSize=-4', undefined, token);
    assert.equal(invalid.status, 200);
    assert.equal(invalid.body.page, 1, 'an invalid page falls back to the first one');
    assert.equal(invalid.body.pageSize, 20, 'an invalid page size falls back to the default');
  });

  await t.test('an account with no recorded events gets an empty page, not an error', async () => {
    const teacher = await createTeacher('Auth Events Empty');
    const session = await login(teacher.email, teacher.password);
    assert.equal(session.status, 201, JSON.stringify(session.body));
    // Remove only the rows this test just created for its own account.
    await ctx.dataSource.query('DELETE FROM auth_events WHERE user_id = $1', [teacher.id]);

    const empty = await helpers.api(ctx, 'GET', '/auth/events', undefined, session.body.accessToken);
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.deepEqual(empty.body.items, []);
    assert.equal(empty.body.total, 0);
    assert.equal(empty.body.page, 1);
    assert.equal(empty.body.totalPages, 1, 'an empty history still reports one page');
  });

  await t.test('the personal row exposes only non-sensitive fields', async () => {
    const teacher = await createTeacher('Auth Events Payload');
    const session = await login(teacher.email, teacher.password);
    assert.equal(session.status, 201, JSON.stringify(session.body));
    const own = await helpers.api(ctx, 'GET', '/auth/events?pageSize=50', undefined, session.body.accessToken);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.ok(own.body.items.length >= 1);

    const allowed = ['createdAt', 'eventType', 'id', 'ip', 'outcome', 'reason', 'userAgent'];
    for (const item of own.body.items) {
      assert.deepEqual(Object.keys(item).sort(), allowed, 'a personal row carries no account id and no metadata');
    }
    const text = JSON.stringify(own.body);
    assert.equal(text.includes(teacher.password), false, 'no password reaches the personal list');
    assert.equal(text.includes(teacher.email), false, 'the list does not repeat the account identity');
  });

  await t.test('only the super admin can read the platform log', async () => {
    const teacher = await createTeacher('Auth Events Forbidden');
    const session = await login(teacher.email, teacher.password);
    assert.equal(session.status, 201);

    const anonymous = await helpers.api(ctx, 'GET', '/admin/auth-events');
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

    const asTeacher = await helpers.api(ctx, 'GET', '/admin/auth-events', undefined, session.body.accessToken);
    assert.equal(asTeacher.status, 403, JSON.stringify(asTeacher.body));
    assert.equal(asTeacher.body.error.code, 'FORBIDDEN');

    const summaryAsTeacher = await helpers.api(ctx, 'GET', '/admin/auth-events/summary', undefined, session.body.accessToken);
    assert.equal(summaryAsTeacher.status, 403);

    const asAdmin = await helpers.api(ctx, 'GET', '/admin/auth-events?pageSize=1', undefined, state.token);
    assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.body));
  });

  // ---------------------------------------------------- filters and paging

  await t.test('the admin list paginates and filters by every documented field', async () => {
    const target = await createTeacher('Auth Events Filtered');
    await login(target.email, 'NeverStoreMe2026');
    const good = await login(target.email, target.password);
    assert.equal(good.status, 201);

    const all = await helpers.api(ctx, 'GET', '/admin/auth-events?page=1&pageSize=2', undefined, state.token);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.equal(all.body.page, 1);
    assert.equal(all.body.pageSize, 2);
    assert.equal(all.body.items.length, 2);
    assert.ok(all.body.total > 2);
    assert.ok(all.body.totalPages >= 2);
    const page2 = await helpers.api(ctx, 'GET', '/admin/auth-events?page=2&pageSize=2', undefined, state.token);
    assert.equal(page2.body.page, 2);
    assert.notEqual(page2.body.items[0].id, all.body.items[0].id, 'the second page is a different slice');

    const failures = await helpers.api(
      ctx,
      'GET',
      '/admin/auth-events?type=login.failed&outcome=failure&pageSize=100',
      undefined,
      state.token
    );
    assert.equal(failures.status, 200);
    assert.ok(failures.body.items.length > 0);
    assert.ok(failures.body.items.every((item: any) => item.eventType === 'login.failed' && item.outcome === 'failure'));

    const byAccount = await helpers.api(
      ctx,
      'GET',
      `/admin/auth-events?userId=${target.id}&pageSize=100`,
      undefined,
      state.token
    );
    assert.equal(byAccount.status, 200);
    assert.ok(byAccount.body.items.length >= 1);
    assert.ok(byAccount.body.items.every((item: any) => item.user && item.user.id === target.id));
    assert.ok(byAccount.body.items.every((item: any) => item.user.email === target.email));

    const bySearch = await helpers.api(
      ctx,
      'GET',
      `/admin/auth-events?q=${encodeURIComponent(target.email)}&pageSize=100`,
      undefined,
      state.token
    );
    assert.equal(bySearch.status, 200);
    assert.ok(bySearch.body.items.length >= 1);
    assert.ok(bySearch.body.items.every((item: any) => item.user && item.user.email === target.email));

    const today = new Date().toISOString().slice(0, 10);
    const inRange = await helpers.api(
      ctx,
      'GET',
      `/admin/auth-events?from=${today}&to=${today}&pageSize=100`,
      undefined,
      state.token
    );
    assert.equal(inRange.status, 200);
    assert.ok(inRange.body.total >= 1, 'today’s events are inside today’s range');

    const future = await helpers.api(
      ctx,
      'GET',
      '/admin/auth-events?from=2999-01-01&pageSize=10',
      undefined,
      state.token
    );
    assert.equal(future.status, 200);
    assert.equal(future.body.total, 0, 'a future range matches nothing');
    assert.deepEqual(future.body.items, []);

    // A sort key outside the allowlist is ignored rather than reaching SQL.
    const injected = await helpers.api(
      ctx,
      'GET',
      '/admin/auth-events?sort=' + encodeURIComponent('created_at; DROP TABLE auth_events') + '&pageSize=2',
      undefined,
      state.token
    );
    assert.equal(injected.status, 200);
    assert.equal(injected.body.items.length, 2);
  });

  await t.test('the summary counts real rows and flags repeated failures', async () => {
    const summary = await helpers.api(ctx, 'GET', '/admin/auth-events/summary', undefined, state.token);
    assert.equal(summary.status, 200, JSON.stringify(summary.body));

    const counted = await ctx.dataSource.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE outcome = 'failure')::int AS failures
         FROM auth_events
        WHERE created_at >= now() - interval '24 hours'`
    );
    assert.equal(summary.body.total, counted[0].total);
    assert.equal(summary.body.failures, counted[0].failures);
    assert.ok(summary.body.failedByReason.some((item: any) => item.reason === 'invalid_credentials'));
    // Every request in this suite comes from one address, which produced
    // several refusals — exactly the shape the panel should flag.
    assert.ok(summary.body.suspiciousIps.length >= 1);
    assert.ok(summary.body.suspiciousIps[0].failures >= 3);
  });

  // ------------------------------------------------------------- retention

  await t.test('retention deletes only events older than the window and keeps audit rows', async () => {
    const retention = ctx.app.get(AuthEventRetention);
    const teacher = await createTeacher('Auth Events Retention');

    const old = await ctx.dataSource.query(
      `INSERT INTO auth_events (user_id, event_type, outcome, reason, created_at)
       VALUES ($1, 'login.success', 'success', '', now() - interval '91 days') RETURNING id`,
      [teacher.id]
    );
    const fresh = await ctx.dataSource.query(
      `INSERT INTO auth_events (user_id, event_type, outcome, reason, created_at)
       VALUES ($1, 'login.success', 'success', '', now()) RETURNING id`,
      [teacher.id]
    );
    const auditBefore = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');

    const outcome = await retention.runOnce();
    assert.equal(outcome.failed, false);
    assert.ok(outcome.deleted >= 1);

    const stillOld = await ctx.dataSource.query(`SELECT id FROM auth_events WHERE id = $1`, [old[0].id]);
    assert.equal(stillOld.length, 0, 'the 91-day-old event is gone');
    const stillFresh = await ctx.dataSource.query(`SELECT id FROM auth_events WHERE id = $1`, [fresh[0].id]);
    assert.equal(stillFresh.length, 1, 'the fresh event is kept');

    const auditAfter = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');
    assert.equal(auditAfter[0].n, auditBefore[0].n + 1, 'only the purge itself was audited');
    const purge = await audit('auth.events.purged');
    assert.equal(purge.length, 1);
    assert.ok(Number(JSON.parse(purge[0].metadata).deleted) >= 1);
    assert.equal(JSON.parse(purge[0].metadata).retentionDays, 90);

    // A second run with nothing to delete writes no audit row.
    const second = await retention.runOnce();
    assert.equal(second.deleted, 0);
    const auditUnchanged = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');
    assert.equal(auditUnchanged[0].n, auditAfter[0].n);
  });

  await t.test('a failed purge is reported instead of escaping as an unhandled rejection', async () => {
    const retention = ctx.app.get(AuthEventRetention);
    const original = (retention as any).events;
    (retention as any).events = {
      purgeExpired: async () => {
        throw new Error('connection terminated unexpectedly');
      }
    };
    try {
      // The timer ticks discard this promise, so a throw here would end the
      // process under Node's default unhandled-rejection policy.
      const outcome = await retention.runOnce();
      assert.deepEqual(outcome, { skipped: false, deleted: 0, failed: true });

      // The in-flight lock is released even on failure, so the next tick runs
      // instead of reporting `skipped` forever.
      const next = await retention.runOnce();
      assert.equal(next.skipped, false, 'the lock is released after a failure');
      assert.equal(next.failed, true);
    } finally {
      (retention as any).events = original;
    }

    // With the real service back, retention keeps working.
    const recovered = await retention.runOnce();
    assert.equal(recovered.skipped, false);
    assert.equal(recovered.failed, false);
  });

  // --------------------------------------------------------------- rollback

  await t.test('the AuthEvents migration rolls back and re-applies', async () => {
    const table = () =>
      ctx.dataSource.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'auth_events'"
      );
    const indexes = async () =>
      (
        await ctx.dataSource.query(
          "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'auth_events'"
        )
      ).map((row: any) => row.indexname);

    assert.equal((await table()).length, 1);
    const names = await indexes();
    for (const name of [
      'auth_events_created_idx',
      'auth_events_type_idx',
      'auth_events_user_idx',
      'auth_events_student_idx',
      'auth_events_failure_idx'
    ]) {
      assert.ok(names.includes(name), `${name} exists`);
    }

    const auditBefore = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');
    // AuthEvents is no longer the newest migration (StudentManagement and then
    // ContentModeration follow it), so the rollback first unwinds each newer,
    // additive migration and then AuthEvents itself. Every step is exercised,
    // not skipped.
    const column = async () =>
      ctx.dataSource.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'student_enrollments' AND column_name = 'decided_by'"
      );
    const moderationColumn = async () =>
      ctx.dataSource.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'shared_exams' AND column_name = 'moderation_status'"
      );
    // Step the chain back past every migration newer than ContentModeration
    // (CentralReports, AuditImmutability, PlatformOperations, ...) so this test
    // never hardcodes how many additive migrations happen to follow it, then
    // revert ContentModeration itself.
    await helpers.undoMigrationsNewerThan(ctx.dataSource, 'ContentModeration1700000002700');
    await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    assert.equal((await moderationColumn()).length, 0, 'the content-moderation columns are removed');
    await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    assert.equal((await column()).length, 0, 'the student-management columns are removed');
    await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    assert.equal((await table()).length, 0, 'down drops the event table');

    await ctx.dataSource.runMigrations({ transaction: 'each' });
    assert.equal((await table()).length, 1, 'the migration re-applies');
    assert.equal((await column()).length, 1, 'the student-management columns re-apply');
    assert.equal((await moderationColumn()).length, 1, 'the content-moderation columns re-apply');
    const reapplied = await indexes();
    assert.ok(reapplied.includes('auth_events_failure_idx'));

    const auditAfter = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');
    assert.equal(auditAfter[0].n, auditBefore[0].n, 'rollback and re-apply never touch audit rows');
  });
});
