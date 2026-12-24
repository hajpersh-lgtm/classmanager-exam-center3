import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The teacher's own password change (`POST /auth/password`), end to end on a
 * throwaway database.
 *
 * The card in the teacher workspace is presentation only; everything that
 * decides whether a password changes is here:
 *
 *  - the current password must be right, and a refused attempt changes nothing;
 *  - the eight-character floor is the server's, not the form's;
 *  - the route has no target, so an account can only change its own password:
 *    a second teacher, a student session or a body field naming another account
 *    never reaches that account;
 *  - the new password signs in and the old one stops working;
 *  - a teacher's change leaves the platform admin's sign-in and panel, and a
 *    student's sign-in, untouched.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'teacher-password-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'teacher-password-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'teacher-password-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_teacher_password_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/**
 * A connection to the server (not to the suite's own database), used only to
 * create and drop this run's database. CI's service creates the configured test
 * database; on a developer's own server it may not exist yet, and the
 * maintenance connection then uses the server's `postgres` database instead.
 */
async function connectMaintenance(): Promise<Client> {
  const primary = new Client({ connectionString: BASE_URL });
  try {
    await primary.connect();
    return primary;
  } catch (error: any) {
    await primary.end().catch(() => undefined);
    if (error?.code !== '3D000') throw error;
    const fallback = new Client({ connectionString: withDatabase(BASE_URL, 'postgres') });
    await fallback.connect();
    return fallback;
  }
}

test('teacher password change — validation, isolation and neighbours', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = await connectMaintenance();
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

  async function registerTeacher(name: string, password: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('password-change');
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      email,
      password,
      userId: registered.body.user.id as string,
      workspaceId: registered.body.workspace.id as string,
      accessToken: login.body.accessToken as string
    };
  }

  const teacher = await registerTeacher('معلم تغییر رمز', 'TeacherSecret1');
  const other = await registerTeacher('معلم دوم', 'OtherSecret12');

  await t.test('a correct current password changes it: the new one signs in and the old one does not', async () => {
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: teacher.password, newPassword: 'TeacherSecret2' },
      teacher.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    assert.equal(JSON.stringify(changed.body).includes('TeacherSecret2'), false, 'the response never echoes the password');
    assert.equal(
      (await helpers.api(ctx, 'GET', '/auth/me', undefined, teacher.accessToken)).status,
      200,
      'the session that made the change stays usable'
    );

    await helpers.resetAuthLimits(ctx);
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: 'TeacherSecret2' })).status,
      201,
      'the new password signs in'
    );
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password })).status,
      401,
      'the old password no longer signs in'
    );
    teacher.password = 'TeacherSecret2';
  });

  await t.test('a wrong current password is refused and changes nothing', async () => {
    const refused = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'NotThePassword1', newPassword: 'TeacherSecret3' },
      teacher.accessToken
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /نادرست/);
    assert.equal(
      JSON.stringify(refused.body).includes('NotThePassword1'),
      false,
      'a refused attempt never echoes the submitted password'
    );

    await helpers.resetAuthLimits(ctx);
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password })).status,
      201,
      'the stored password is unchanged'
    );
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: 'TeacherSecret3' })).status,
      401,
      'the refused password was not stored'
    );
  });

  await t.test('a new password shorter than eight characters is refused by the server', async () => {
    const seven = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: teacher.password, newPassword: 'Short7!' },
      teacher.accessToken
    );
    assert.equal(seven.status, 400, JSON.stringify(seven.body));
    assert.equal(JSON.stringify(seven.body).includes('Short7!'), false, 'the refused value is not echoed');

    await helpers.resetAuthLimits(ctx);
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password })).status,
      201,
      'a refused length leaves the old password in place'
    );
  });

  await t.test('an account cannot aim the change at another account', async () => {
    // The route has no target: an account id in the body is refused outright.
    const aimed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { userId: teacher.userId, email: teacher.email, currentPassword: other.password, newPassword: 'OtherSecret99' },
      other.accessToken
    );
    assert.equal(aimed.status, 400, JSON.stringify(aimed.body));

    await helpers.resetAuthLimits(ctx);
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password })).status,
      201,
      "the other teacher's attempt left this password untouched"
    );

    // Even the other account's own successful change touches only itself.
    const own = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: other.password, newPassword: 'OtherSecret99' },
      other.accessToken
    );
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password })).status,
      201,
      'the teacher keeps their password'
    );
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: other.email, password: 'OtherSecret99' })).status,
      201
    );
    other.password = 'OtherSecret99';
  });

  await t.test('a teacher change leaves a student sign-in and the platform admin untouched', async () => {
    // A student in the teacher's own workspace, signed in by national code.
    const cls = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/classes`,
      { name: 'کلاس رمز' },
      teacher.accessToken
    );
    assert.equal(cls.status, 201, JSON.stringify(cls.body));
    const nationalCode = helpers.uniqueNationalCode();
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/students`,
      { fullName: 'دانش‌آموز رمز', classId: cls.body.id, nationalCode, password: 'StudentSecret1' },
      teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));

    // The platform admin signs in with its own password and keeps the panel.
    const bootstrapPassword = 'BootstrapSecret12345!';
    const adminEmail = helpers.uniqueEmail('password-admin');
    const bootstrapped = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر کل رمز', email: adminEmail, password: bootstrapPassword },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(bootstrapped.status, 201, JSON.stringify(bootstrapped.body));
    const adminLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: adminEmail, password: bootstrapPassword });
    assert.equal(adminLogin.status, 201, JSON.stringify(adminLogin.body));
    const adminPassword = 'AdminPanelSecret123!';
    const adminChanged = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: bootstrapPassword, newPassword: adminPassword },
      adminLogin.body.accessToken
    );
    assert.equal(adminChanged.status, 201, JSON.stringify(adminChanged.body));

    // A student session may not reach the account route at all.
    const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'StudentSecret1' });
    assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
    const studentAttempt = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: teacher.password, newPassword: 'StudentTried1' },
      studentLogin.body.accessToken
    );
    assert.equal(studentAttempt.status, 403, JSON.stringify(studentAttempt.body));

    // One more teacher change, then every neighbouring sign-in is checked again.
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: teacher.password, newPassword: 'TeacherSecret4' },
      teacher.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    teacher.password = 'TeacherSecret4';

    await helpers.resetAuthLimits(ctx);
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'StudentSecret1' })).status,
      201,
      'the student still signs in with the same password'
    );
    const adminAgain = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: adminEmail, password: adminPassword });
    assert.equal(adminAgain.status, 201, 'the platform admin still signs in');
    assert.equal(
      (await helpers.api(ctx, 'GET', '/admin/overview', undefined, adminAgain.body.accessToken)).status,
      200,
      'the admin panel still opens'
    );
    assert.equal(
      (await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password })).status,
      201,
      'the teacher signs in with the new password'
    );
  });
});
