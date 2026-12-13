/*
 * R10 — the student sign-in contract.
 *
 * A student signs in with a national code and a password, and with nothing
 * else. The teacher-chosen username and the pre-username workspace+code+PIN
 * shapes were removed from the code (not switched off by a setting), so:
 *
 *   - both retired shapes answer exactly like a wrong password (401, the same
 *     generic body) and never issue a session;
 *   - the retired STUDENT_LEGACY_LOGIN setting is inert: this file sets it to
 *     "1" for the whole run and the username sign-in is still refused;
 *   - the national-code path still signs a student in;
 *   - no other route turns a username into a student session.
 *
 * Everything is asserted through the real HTTP routes, not the service.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { config } from '../config';

// Deliberately set: the point of this suite is that the retired setting no
// longer changes anything, because the code that read it is gone.
process.env.STUDENT_LEGACY_LOGIN = '1';
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'student-login-contract-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'student-login-contract-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_login_contract_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('R10 — a student signs in only with a national code and password', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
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
    await admin.query('DROP DATABASE IF EXISTS ' + DB_NAME + ' WITH (FORCE)');
    await admin.end();
  });

  // A teacher with an active workspace and one class, through the public routes.
  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('login-contract');
  const teacherPassword = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'معلم قرارداد ورود',
    email,
    password: teacherPassword,
    workspaceName: 'Login Contract Workspace'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  const teacherLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password: teacherPassword });
  assert.equal(teacherLogin.status, 201, JSON.stringify(teacherLogin.body));
  const teacherToken = teacherLogin.body.accessToken as string;
  const workspaceId = registered.body.workspace.id as string;
  const workspaceSlug = registered.body.workspace.slug as string;
  const room = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name: 'کلاس قرارداد' }, teacherToken);
  assert.equal(room.status, 201, JSON.stringify(room.body));

  // An account in the shape the retired sign-in used to accept: a username and
  // no national code. Its data stays intact; only the sign-in shape is gone.
  const legacyUsername = helpers.uniqueUsername('contract-legacy');
  const legacyPassword = 'Student123';
  const legacy = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${workspaceId}/students`,
    { fullName: 'دانش‌آموز قدیمی', classId: room.body.id, username: legacyUsername, password: legacyPassword },
    teacherToken
  );
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  assert.equal(legacy.body.hasNationalCode, false);

  await t.test('the retired setting exists nowhere in the configuration', () => {
    assert.equal('studentLegacyLogin' in config, false);
  });

  await t.test('a username and the correct password never issue a session', async () => {
    await helpers.resetAuthLimits(ctx);
    const refused = await helpers.api(ctx, 'POST', '/auth/student/login', {
      username: legacyUsername,
      password: legacyPassword
    });
    assert.equal(refused.status, 401, JSON.stringify(refused.body));
    assert.equal(refused.body.accessToken, undefined, 'no access token for a username');
    assert.equal(refused.body.refreshToken, undefined, 'no refresh token for a username');
    assert.equal(refused.body.student, undefined);

    // The refusal is the national-code refusal: an unknown code answers with
    // exactly the same body, so the answer reveals nothing about the account.
    const byCode = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: helpers.fixtureNationalCode(640001),
      password: legacyPassword
    });
    assert.equal(byCode.status, 401);
    assert.deepEqual(refused.body, byCode.body);
  });

  await t.test('workspace + code + PIN never issue a session', async () => {
    await helpers.resetAuthLimits(ctx);
    const refused = await helpers.api(ctx, 'POST', '/auth/student/login', {
      workspace: workspaceSlug,
      code: legacy.body.code,
      pin: legacyPassword
    });
    assert.equal(refused.status, 401, JSON.stringify(refused.body));
    assert.equal(refused.body.accessToken, undefined, 'no access token for workspace + code + PIN');
  });

  await t.test('a national code and the correct password sign the student in', async () => {
    await helpers.resetAuthLimits(ctx);
    const nationalCode = helpers.uniqueNationalCode();
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${workspaceId}/students`,
      { fullName: 'دانش‌آموز کد ملی', classId: room.body.id, nationalCode, password: 'Student123' },
      teacherToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    assert.ok(login.body.accessToken);
    assert.equal(login.body.student.id, created.body.id);

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
    assert.equal(me.status, 200);
    assert.equal(me.body.kind, 'student');
    assert.equal(me.body.role, 'student');
  });

  await t.test('every retired shape stays refused while the old setting is set', async () => {
    await helpers.resetAuthLimits(ctx);
    assert.equal(process.env.STUDENT_LEGACY_LOGIN, '1');
    const attempts = [
      { username: legacyUsername, password: legacyPassword },
      { username: legacyUsername.toUpperCase(), password: legacyPassword },
      { workspace: workspaceSlug, code: legacy.body.code, pin: legacyPassword },
      { password: legacyPassword }
    ];
    for (const body of attempts) {
      const res = await helpers.api(ctx, 'POST', '/auth/student/login', body);
      assert.equal(res.status, 401, `${JSON.stringify(body)} must be refused: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.accessToken, undefined);
    }
  });

  await t.test('no other route turns a username into a student session', async () => {
    await helpers.resetAuthLimits(ctx);
    const attempts: Array<[string, string, any]> = [
      ['GET', '/auth/me', undefined],
      ['POST', '/auth/student/national-code', { nationalCode: helpers.uniqueNationalCode(), password: legacyPassword }],
      ['POST', '/auth/student/password', { username: legacyUsername, currentPassword: legacyPassword, newPassword: 'NewPass456' }],
      ['POST', '/auth/refresh', { username: legacyUsername, password: legacyPassword, refreshToken: 'retired-shape' }]
    ];
    for (const [method, path, body] of attempts) {
      const res = await helpers.api(ctx, method, path, body);
      assert.notEqual(res.status, 201, `${method} ${path} must not sign a student in`);
      assert.equal(res.body?.accessToken, undefined, `${method} ${path} issued an access token`);
    }
  });
});
