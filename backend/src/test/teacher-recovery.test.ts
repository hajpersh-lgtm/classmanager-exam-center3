import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { sha256 } from '../modules/auth/password';

/**
 * Super-admin teacher password recovery, end to end against real PostgreSQL on
 * its own throwaway database.
 *
 * Covered here:
 *  - the two routes' authorization: anonymous reset is public but the issue
 *    route needs a super-admin session AND a scoped re-authentication;
 *  - issuing stores only the token hash, revokes the previous token, and keeps
 *    the plaintext out of the audit log;
 *  - the public reset route: happy path, expiration, single use, concurrent
 *    consumption, superseded tokens, wrong purpose and wrong account;
 *  - the password policy, session revocation and the forced-change flag;
 *  - one generic error for every invalid token, so nothing about a token or an
 *    account leaks;
 *  - the migration rolls back and re-applies.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'teacher-recovery-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'teacher-recovery-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'teacher-recovery-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_recovery_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('teacher password recovery — issue, reset, security and migration', async (t) => {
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

  const state: { token: string; adminId: string; password: string } = { token: '', adminId: '', password: 'AdminRecovery123!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر بازیابی', email: helpers.uniqueEmail('recovery-admin'), password: 'BootstrapSecret12345!' },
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
    const email = helpers.uniqueEmail('recovery-teacher');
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

  function login(email: string, password: string) {
    return helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
  }

  /** Confirms the admin password for the recovery scope and returns the grant. */
  async function reauth(scope = 'teacher.recovery') {
    const grant = await helpers.api(ctx, 'POST', '/admin/reauth', { password: state.password, scope }, state.token);
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    return grant.body.token as string;
  }

  async function issue(teacherId: string) {
    const grant = await reauth();
    const issued = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${teacherId}/recovery`,
      {},
      state.token,
      { 'x-admin-reauth': grant }
    );
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    return issued.body;
  }

  function reset(token: string, newPassword: string) {
    return helpers.api(ctx, 'POST', '/auth/teacher/recovery/reset', { token, newPassword });
  }

  const audit = (action: string) =>
    ctx.dataSource.query(
      'SELECT actor_user_id, entity, entity_id, metadata::text AS metadata FROM audit_events WHERE action = $1 ORDER BY created_at DESC LIMIT 1',
      [action]
    );

  await t.test('bootstrap creates the super admin', async () => {
    await bootstrapAdmin();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, state.token);
    assert.equal(me.status, 200);
    assert.equal(me.body.role, 'super_admin');
  });

  // ------------------------------------------------------------ authorization

  await t.test('the public reset route needs no session and answers generically', async () => {
    const unknown = await reset('not-a-real-token-value', 'AnotherSecret123');
    assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
    assert.equal(unknown.body.error.code, 'RECOVERY_INVALID');

    const failed = await audit('admin.teacher.recovery.failed');
    assert.equal(failed.length, 1, 'a rejected attempt is audited');
    assert.equal(failed[0].metadata.includes('not-a-real-token-value'), false, 'the token never reaches the audit log');
  });

  await t.test('a token is accepted only in the POST body, never in the URL', async () => {
    const teacher = await createTeacher('Recovery Url Transport');
    const issued = await issue(teacher.id);
    const inQuery = `/auth/teacher/recovery/reset?token=${encodeURIComponent(issued.token)}`;

    // The reset route is POST-only: a link with the token in the query string
    // is not a way to spend it.
    const viaGet = await helpers.api(ctx, 'GET', inQuery);
    assert.equal(viaGet.status, 404, JSON.stringify(viaGet.body));

    // A POST that carries the token only in the query string has no body
    // token, so it is refused — and the token stays unspent.
    const viaQuery = await helpers.api(ctx, 'POST', inQuery, {});
    assert.equal(viaQuery.status, 400, JSON.stringify(viaQuery.body));

    const done = await reset(issued.token, 'BodyOnlyPass123');
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal((await login(teacher.email, 'BodyOnlyPass123')).status, 201);
  });

  await t.test('issuing requires a session, the role and a scoped re-auth', async () => {
    const teacher = await createTeacher('Recovery Auth');

    const anonymous = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/recovery`, {});
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));
    assert.equal(anonymous.body.error.code, 'UNAUTHORIZED');

    const teacherLogin = await login(teacher.email, teacher.password);
    assert.equal(teacherLogin.status, 201, JSON.stringify(teacherLogin.body));
    const asTeacher = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${teacher.id}/recovery`,
      {},
      teacherLogin.body.accessToken
    );
    assert.equal(asTeacher.status, 403, JSON.stringify(asTeacher.body));
    assert.equal(asTeacher.body.error.code, 'FORBIDDEN');

    const missingGrant = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/recovery`, {}, state.token);
    assert.equal(missingGrant.status, 403, JSON.stringify(missingGrant.body));
    assert.equal(missingGrant.body.error.code, 'REAUTH_REQUIRED');

    // A confirmation for another operation must not unlock recovery.
    const wrongScope = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${teacher.id}/recovery`,
      {},
      state.token,
      { 'x-admin-reauth': await reauth('teacher.suspend') }
    );
    assert.equal(wrongScope.status, 403, JSON.stringify(wrongScope.body));
    assert.equal(wrongScope.body.error.code, 'REAUTH_REQUIRED');
  });

  await t.test('recovery is refused for a non-teacher and a non-signable account', async () => {
    const adminTarget = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${state.adminId}/recovery`,
      {},
      state.token,
      { 'x-admin-reauth': await reauth() }
    );
    assert.equal(adminTarget.status, 404, 'a platform admin is not a teacher account');

    const unknownTarget = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${randomUUID()}/recovery`,
      {},
      state.token,
      { 'x-admin-reauth': await reauth() }
    );
    assert.equal(unknownTarget.status, 404);

    const pending = await createTeacher('Recovery Pending', { activate: false });
    const refused = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${pending.id}/recovery`,
      {},
      state.token,
      { 'x-admin-reauth': await reauth() }
    );
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, 'CONFLICT');
  });

  // ------------------------------------------------------------- happy path

  await t.test('issue + reset: the teacher signs in with the new password only', async () => {
    const teacher = await createTeacher('Recovery Happy');
    const before = await login(teacher.email, teacher.password);
    assert.equal(before.status, 201, JSON.stringify(before.body));

    const issued = await issue(teacher.id);
    assert.ok(issued.token && issued.token.length >= 32, 'the plaintext token is returned once');
    assert.equal(issued.purpose, 'teacher.password_reset');
    assert.equal(issued.ttlSeconds, 1800);
    assert.equal(issued.teacher.id, teacher.id);

    // Only the hash is stored.
    const stored = await ctx.dataSource.query(
      'SELECT token_hash, purpose, used_at FROM teacher_recovery_tokens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [teacher.id]
    );
    assert.equal(stored[0].token_hash, sha256(issued.token));
    assert.notEqual(stored[0].token_hash, issued.token);
    assert.equal(stored[0].purpose, 'teacher.password_reset');
    assert.equal(stored[0].used_at, null);

    const issuedAudit = await audit('admin.teacher.recovery.issued');
    assert.equal(issuedAudit.length, 1);
    assert.equal(issuedAudit[0].entity_id, teacher.id);
    assert.equal(issuedAudit[0].actor_user_id, state.adminId);
    assert.equal(issuedAudit[0].metadata.includes(issued.token), false, 'the token is never audited');

    const done = await reset(issued.token, 'BrandNewPass123');
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.deepEqual(done.body, { ok: true });

    assert.equal((await login(teacher.email, teacher.password)).status, 401, 'the old password stops working');
    assert.equal((await login(teacher.email, 'BrandNewPass123')).status, 201);

    // The open session from before the reset is gone.
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, before.body.accessToken);
    assert.equal(me.status, 401, 'every refresh session of the teacher is revoked');

    const changed = await ctx.dataSource.query('SELECT must_change_password FROM users WHERE id = $1', [teacher.id]);
    assert.equal(changed[0].must_change_password, false);

    const resetAudit = await audit('auth.teacher.password.reset');
    assert.equal(resetAudit.length, 1);
    assert.equal(resetAudit[0].entity_id, teacher.id);
    assert.equal(resetAudit[0].metadata.includes(issued.token), false);
    assert.equal(resetAudit[0].metadata.includes('BrandNewPass123'), false, 'the password is never audited');
    assert.equal((await audit('admin.teacher.recovery.reset')).length, 1);
    assert.equal((await audit('auth.sessions.revoked')).length, 1);
  });

  // ------------------------------------------------------------ token rules

  await t.test('an expired token is refused and leaves the password untouched', async () => {
    const teacher = await createTeacher('Recovery Expired');
    const issued = await issue(teacher.id);
    await ctx.dataSource.query(
      "UPDATE teacher_recovery_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1",
      [sha256(issued.token)]
    );

    const expired = await reset(issued.token, 'ExpiredPass123');
    assert.equal(expired.status, 400, JSON.stringify(expired.body));
    assert.equal(expired.body.error.code, 'RECOVERY_INVALID');
    assert.equal((await login(teacher.email, teacher.password)).status, 201, 'the old password still works');
    assert.equal((await login(teacher.email, 'ExpiredPass123')).status, 401);

    // The same generic text as an unknown token: nothing distinguishes the two.
    const unknown = await reset('another-unknown-token', 'ExpiredPass123');
    assert.equal(unknown.body.error.message, expired.body.error.message);
  });

  await t.test('a token can be spent only once', async () => {
    const teacher = await createTeacher('Recovery Single Use');
    const issued = await issue(teacher.id);
    assert.equal((await reset(issued.token, 'FirstUsePass123')).status, 201);

    const replay = await reset(issued.token, 'SecondUsePass123');
    assert.equal(replay.status, 400, JSON.stringify(replay.body));
    assert.equal(replay.body.error.code, 'RECOVERY_INVALID');
    assert.equal((await login(teacher.email, 'SecondUsePass123')).status, 401);
    assert.equal((await login(teacher.email, 'FirstUsePass123')).status, 201);
  });

  await t.test('two concurrent requests cannot both spend one token', async () => {
    const teacher = await createTeacher('Recovery Concurrent');
    const issued = await issue(teacher.id);

    const [first, second] = await Promise.all([
      reset(issued.token, 'ConcurrentPassA1'),
      reset(issued.token, 'ConcurrentPassB1')
    ]);
    const results = [first, second];
    const accepted = results.filter((result) => result.status === 201);
    const refused = results.filter((result) => result.status === 400);
    assert.equal(accepted.length, 1, JSON.stringify(results.map((r) => r.status)));
    assert.equal(refused.length, 1);
    assert.equal(refused[0].body.error.code, 'RECOVERY_INVALID');

    const winner = first.status === 201 ? 'ConcurrentPassA1' : 'ConcurrentPassB1';
    const loser = first.status === 201 ? 'ConcurrentPassB1' : 'ConcurrentPassA1';
    assert.equal((await login(teacher.email, winner)).status, 201, 'the winning password is stored');
    assert.equal((await login(teacher.email, loser)).status, 401, 'the losing password never reached the account');
  });

  await t.test('issuing a new token revokes the previous outstanding one', async () => {
    const teacher = await createTeacher('Recovery Superseded');
    const first = await issue(teacher.id);
    const second = await issue(teacher.id);

    const stale = await reset(first.token, 'SupersededPassA1');
    assert.equal(stale.status, 400, JSON.stringify(stale.body));
    assert.equal(stale.body.error.code, 'RECOVERY_INVALID');

    assert.equal((await reset(second.token, 'SupersededPassB1')).status, 201);
    assert.equal((await login(teacher.email, 'SupersededPassB1')).status, 201);
  });

  await t.test('a token is bound to its purpose and its account', async () => {
    const teacher = await createTeacher('Recovery Purpose');
    const other = await createTeacher('Recovery Other');
    const issued = await issue(teacher.id);

    // Same secret, different purpose: the row must not be spendable.
    await ctx.dataSource.query(
      `INSERT INTO teacher_recovery_tokens (user_id, purpose, token_hash, expires_at)
       VALUES ($1, 'something.else', $2, now() + interval '30 minutes')`,
      [teacher.id, sha256('purpose-bound-token')]
    );
    const wrongPurpose = await reset('purpose-bound-token', 'PurposePass123');
    assert.equal(wrongPurpose.status, 400, JSON.stringify(wrongPurpose.body));
    assert.equal(wrongPurpose.body.error.code, 'RECOVERY_INVALID');

    // The teacher's own token never resets another account.
    assert.equal((await reset(issued.token, 'PurposePass456')).status, 201);
    assert.equal((await login(other.email, other.password)).status, 201, 'the other teacher keeps their password');
    assert.equal((await login(other.email, 'PurposePass456')).status, 401);
  });

  // ------------------------------------------------------------ password rules

  await t.test('the teacher password policy still applies and does not burn the token', async () => {
    const teacher = await createTeacher('Recovery Policy');
    const issued = await issue(teacher.id);

    const short = await reset(issued.token, 'short12');
    assert.equal(short.status, 422, JSON.stringify(short.body));
    assert.equal(short.body.error.code, 'VALIDATION_FAILED');

    const same = await reset(issued.token, teacher.password);
    assert.equal(same.status, 422, JSON.stringify(same.body));
    assert.equal(same.body.error.code, 'VALIDATION_FAILED');

    // Neither rejection consumed the token.
    const stored = await ctx.dataSource.query(
      'SELECT used_at FROM teacher_recovery_tokens WHERE token_hash = $1',
      [sha256(issued.token)]
    );
    assert.equal(stored[0].used_at, null);
    assert.equal((await reset(issued.token, 'PolicyPass123')).status, 201);
    assert.equal((await login(teacher.email, 'PolicyPass123')).status, 201);
  });

  // --------------------------------------------------------------- rollback

  await t.test('the TeacherRecovery migration rolls back and re-applies', async () => {
    const table = () =>
      ctx.dataSource.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'teacher_recovery_tokens'"
      );
    const indexes = async () =>
      (await ctx.dataSource.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'teacher_recovery_tokens'")).map(
        (row: any) => row.indexname
      );

    assert.equal((await table()).length, 1);
    const names = await indexes();
    assert.ok(names.includes('teacher_recovery_tokens_hash_uq'));
    assert.ok(names.includes('teacher_recovery_tokens_lookup_idx'));

    const usersBefore = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');

    // A newer migration may be registered after this one, so roll back until
    // this migration's own table is gone (bounded, so a broken `down` fails the
    // assertion instead of spinning).
    // The bound is generous enough for the migrations registered after this one
    // (it grows with the schema) while still failing on a `down` that never
    // drops the table.
    const migrationCount = await ctx.dataSource.query('SELECT count(*)::int AS n FROM migrations');
    const rollbackLimit = Number(migrationCount[0]?.n || 0) + 1;
    for (let attempt = 0; attempt < rollbackLimit && (await table()).length > 0; attempt += 1) {
      await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    }
    assert.equal((await table()).length, 0, 'down drops the recovery table and its indexes');

    await ctx.dataSource.runMigrations({ transaction: 'each' });
    assert.equal((await table()).length, 1, 'the migration re-applies');
    const reapplied = await indexes();
    assert.ok(reapplied.includes('teacher_recovery_tokens_hash_uq'));
    assert.ok(reapplied.includes('teacher_recovery_tokens_lookup_idx'));

    const usersAfter = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');
    assert.equal(usersAfter[0].n, usersBefore[0].n, 'rollback never deletes user rows');
  });
});
