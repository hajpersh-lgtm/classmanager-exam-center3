import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config';
import { GameContentTokenCleanup } from '../modules/games/game-content-token-cleanup.service';
import { GamePackagesService } from '../modules/games/game-packages.service';
import {
  prepareDatabase,
  startApp,
  api,
  apiRaw,
  apiChunked,
  uniqueEmail,
  uniqueUsername,
  uniqueNationalCode,
  activateTeacherFixture,
  resetAuthLimits,
  TestContext
} from './helpers';
import { studentLoginRateLimitKey } from '../modules/auth/auth.controller';
import { nationalCodeHmac } from '../modules/auth/national-code';
import { AiQuotaService } from '../modules/ai/ai-quota.service';
import { AiUsageService } from '../modules/ai/ai-usage.service';
import { AiProviderRegistry } from '../modules/ai/providers/registry';
import { AiProvider, AiProviderError, AiProviderRequest, AiProviderResponse } from '../modules/ai/providers/ai-provider';

// The ZIP writer is shared with the frontend tests (stored + deflated entries).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildZip, entry } = require(path.resolve(__dirname, '../../../tests/support/zip.js'));
/** Repository root, three levels above backend/dist/test. */
const repoRoot = path.resolve(__dirname, '../../..');

/** UTF-16BE with a BOM, the encoding a PDF uses for non-Latin text runs. */
function utf16Hex(text: string): string {
  const bytes: number[] = [0xfe, 0xff];
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    bytes.push((code >> 8) & 0xff, code & 0xff);
  }
  return Buffer.from(bytes).toString('hex');
}

/**
 * A one-page PDF whose single text run carries `persianText`.
 *
 * The CMQ import route only accepts a question the server itself found in the
 * document the teacher uploaded, so a fixture that imports a question has to
 * upload the file that contains it.
 */
function textPdf(persianText: string): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td <${utf16Hex(persianText)}> Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`
  ];
  return Buffer.from(`%PDF-1.4\n${objects.join('')}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

// The bootstrap endpoint reads the secret at call time, so setting it here is
// enough even though the config module was imported above.
const BOOTSTRAP_SECRET = 'integration-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

// National-code keys are read on access, so the suite only needs them present.
process.env.NATIONAL_CODE_HMAC_KEY = 'integration-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = 'integration-national-code-encryption-key-2026';

// AI gateway configuration for the suite. The mock adapter is registered only
// because NODE_ENV is "test"; no external provider is contacted anywhere.
const AI_TEST_KEY = 'sk-test-ai-credential-sentinel';
process.env.NODE_ENV = 'test';
process.env.AI_PROVIDER = 'mock';
process.env.AI_MODEL = 'mock-model-1';
process.env.AI_API_KEY = AI_TEST_KEY;
process.env.AI_TIMEOUT_MS = '2000';
process.env.AI_DAILY_REQUEST_LIMIT = '50';

/**
 * Test-only adapter that fails on demand (`fail:AI_TIMEOUT` in the prompt).
 * It is registered on the running app's registry by the tests that need it and
 * never exists in the production registry, so the real gateway, quota and
 * ledger path is what gets exercised.
 */
class FailingProvider implements AiProvider {
  readonly id = 'test-fail';
  readonly requiresApiKey = false;

  async generate(request: AiProviderRequest): Promise<AiProviderResponse> {
    const match = request.prompt.match(/fail:([A-Z_]+)/);
    throw new AiProviderError((match ? match[1] : 'AI_UNAVAILABLE') as any);
  }
}

/** A deterministic valid Iranian national code built from a numeric seed. */
function validNationalCode(seed: number): string {
  const digits = String(seed).padStart(9, '0').slice(-9);
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(digits[i]) * (10 - i);
  const remainder = sum % 11;
  return digits + String(remainder < 2 ? remainder : 11 - remainder);
}

/**
 * Integration suite against a real PostgreSQL database (DATABASE_URL_TEST).
 * Nothing here is mocked: every request goes through the HTTP API and the
 * assertions read what the database actually stored.
 */
test('Xdars API — integration', async (t) => {
  await prepareDatabase();
  const ctx: TestContext = await startApp();
  t.after(async () => {
    await ctx.app.close();
  });

  const state: any = {};

  /**
   * Registers a teacher through the public route, then activates the account as
   * a fixture and signs in. The real approval workflow is asserted separately;
   * tests that are about other features use this to get a working teacher.
   */
  async function registerApprovedTeacher(options: { name: string; email: string; password: string; workspaceName: string }) {
    await resetAuthLimits(ctx);
    const registered = await api(ctx, 'POST', '/auth/teacher/register', options);
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', {
      email: options.email,
      password: options.password
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { ...login.body, registration: registered.body, workspace: registered.body.workspace };
  }

  await t.test('teacher registration is pending until a platform admin approves it', async () => {
    await resetAuthLimits(ctx);
    const email = uniqueEmail('owner');
    const res = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Teacher One',
      email,
      password: 'Secret12345',
      workspaceName: 'Workspace One'
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.pending, true, 'public registration never activates the account');
    assert.equal(res.body.accessToken, undefined, 'no session is issued before approval');
    assert.equal(res.body.refreshToken, undefined);
    assert.match(res.body.message, /تأیید/);
    assert.ok(res.body.workspace.id);

    const rows = await ctx.dataSource.query('SELECT status FROM users WHERE id = $1', [res.body.user.id]);
    assert.equal(rows[0].status, 'pending');
    const blocked = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.error.message, /تأیید/);

    // The approval workflow itself is covered by the identity suite below;
    // this fixture gives the rest of the API one working teacher.
    await activateTeacherFixture(ctx, res.body.user.id, res.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    state.teacher = login.body;
    state.pendingTeacher = { email, password: 'Secret12345', user: res.body.user, workspace: res.body.workspace };
    state.workspaceId = res.body.workspace.id;
    state.slug = res.body.workspace.slug;
  });

  await t.test('login failures are generic and never enumerate accounts', async () => {
    const res = await api(ctx, 'POST', '/auth/teacher/login', { email: state.teacher.user.email, password: 'wrong-password' });
    assert.equal(res.status, 401);
    assert.match(res.body.error.message, /نادرست/);
    const unknown = await api(ctx, 'POST', '/auth/teacher/login', { email: 'nobody@example.com', password: 'whatever' });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error.message, res.body.error.message);
  });

  await t.test('refresh tokens rotate and a reused token revokes the family', async () => {
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email: state.teacher.user.email, password: 'Secret12345' });
    assert.equal(login.status, 201);
    const rotated = await api(ctx, 'POST', '/auth/refresh', { refreshToken: login.body.refreshToken });
    assert.equal(rotated.status, 201);
    assert.notEqual(rotated.body.refreshToken, login.body.refreshToken);
    const reused = await api(ctx, 'POST', '/auth/refresh', { refreshToken: login.body.refreshToken });
    assert.equal(reused.status, 401);
    const afterFamilyKill = await api(ctx, 'POST', '/auth/refresh', { refreshToken: rotated.body.refreshToken });
    assert.equal(afterFamilyKill.status, 401, 'reuse detection must revoke the whole family');
  });

  await t.test('logout revokes the access token', async () => {
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email: state.teacher.user.email, password: 'Secret12345' });
    const me = await api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
    assert.equal(me.status, 200);
    await api(ctx, 'POST', '/auth/logout', {}, login.body.accessToken);
    const after = await api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
    assert.equal(after.status, 401);
  });

  await t.test('login attempts are rate limited', async () => {
    const email = uniqueEmail('bruteforce');
    let limited = false;
    for (let i = 0; i < 12; i += 1) {
      const res = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'bad-password' });
      if (res.status === 429) {
        limited = true;
        break;
      }
    }
    assert.equal(limited, true);
  });

  await t.test('workspace, class and student creation', async () => {
    const cls = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/classes`, { name: 'Class A' }, state.teacher.accessToken);
    assert.equal(cls.status, 201);
    state.classA = cls.body;

    const clsB = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/classes`, { name: 'Class B' }, state.teacher.accessToken);
    state.classB = clsB.body;

    const studentOneCode = uniqueNationalCode();
    const studentTwoCode = uniqueNationalCode();

    const student = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'Student One', classId: cls.body.id, nationalCode: studentOneCode, username: uniqueUsername('one'), password: 'Student123' },
      state.teacher.accessToken
    );
    assert.equal(student.status, 201);
    assert.ok(student.body.username, 'the teacher-chosen username is stored');
    assert.equal(student.body.password, undefined, 'no password is ever returned');
    assert.equal(student.body.pin, undefined, 'the server no longer mints a PIN');
    state.student = { ...student.body, password: 'Student123', nationalCode: studentOneCode };

    const studentB = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'Student Two', classId: clsB.body.id, nationalCode: studentTwoCode, username: uniqueUsername('two'), password: 'Student456' },
      state.teacher.accessToken
    );
    assert.equal(studentB.status, 201);
    state.studentB = { ...studentB.body, password: 'Student456', nationalCode: studentTwoCode };

    const dupUsername = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'Duplicate User', classId: cls.body.id, username: state.student.username.toUpperCase(), password: 'Student789' },
      state.teacher.accessToken
    );
    assert.equal(dupUsername.status, 409, 'usernames are unique regardless of case');

    const dupCode = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'Duplicate', classId: cls.body.id, code: student.body.code, username: uniqueUsername('code'), password: 'Student789' },
      state.teacher.accessToken
    );
    assert.equal(dupCode.status, 409, 'student codes are unique inside the workspace');

    const missingCredentials = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'No Credentials', classId: cls.body.id },
      state.teacher.accessToken
    );
    assert.equal(missingCredentials.status, 422, 'the teacher must choose the credentials');
  });

  await t.test('a student is always registered in a class', async () => {
    // Own workspaces keep the shared fixture counts of the other tests intact.
    const multi = await registerApprovedTeacher({
      name: 'Multi Class',
      email: uniqueEmail('class-multi'),
      password: 'Secret12345',
      workspaceName: 'Multi Class Workspace'
    });
    const multiA = await api(ctx, 'POST', `/workspaces/${multi.workspace.id}/classes`, { name: 'Multi A' }, multi.accessToken);
    await api(ctx, 'POST', `/workspaces/${multi.workspace.id}/classes`, { name: 'Multi B' }, multi.accessToken);
    assert.equal(multiA.status, 201);
    const base = `/workspaces/${multi.workspace.id}/students`;

    // Two classes mean the teacher has to choose one.
    const missing = await api(
      ctx,
      'POST',
      base,
      { fullName: 'No Class Student', username: uniqueUsername('noclass'), password: 'Student123' },
      multi.accessToken
    );
    assert.equal(missing.status, 422, 'a request without a class is refused');
    assert.match(missing.body.error.message, /کلاس/);

    // A class id from another workspace is never accepted, even when it exists.
    const foreignClass = await api(
      ctx,
      'POST',
      base,
      { fullName: 'Foreign Class Student', classId: state.classA.id, username: uniqueUsername('foreignclass'), password: 'Student123' },
      multi.accessToken
    );
    assert.equal(foreignClass.status, 422, 'a class of another workspace is rejected');

    // Bulk import applies the same rule row by row.
    const bulk = await api(
      ctx,
      'POST',
      `${base}/import`,
      {
        students: [
          { fullName: 'Bulk With Class', nationalCode: '0499370899', password: 'Student123', classId: multiA.body.id, code: 'BULK-1' },
          { fullName: 'Bulk No Class', nationalCode: '0084575948', password: 'Student123', code: 'BULK-2' }
        ]
      },
      multi.accessToken
    );
    assert.equal(bulk.body.created, 1, JSON.stringify(bulk.body));
    assert.equal(bulk.body.errors.length, 1, 'the row without a class is reported, not created');
    assert.match(bulk.body.errors[0].message, /کلاس/);
    assert.equal(bulk.body.students[0].classId, multiA.body.id);

    // With exactly one class the server infers it instead of asking.
    const single = await registerApprovedTeacher({
      name: 'Single Class',
      email: uniqueEmail('class-single'),
      password: 'Secret12345',
      workspaceName: 'Single Class Workspace'
    });
    const onlyClass = await api(ctx, 'POST', `/workspaces/${single.workspace.id}/classes`, { name: 'Only Class' }, single.accessToken);
    const solo = await api(
      ctx,
      'POST',
      `/workspaces/${single.workspace.id}/students`,
      { fullName: 'Solo Student', username: uniqueUsername('solo'), password: 'Student123' },
      single.accessToken
    );
    assert.equal(solo.status, 201, JSON.stringify(solo.body));
    assert.equal(solo.body.classId, onlyClass.body.id, 'the only class of the workspace is assigned');

    // Editing may replace the class but never clear it.
    const cleared = await api(
      ctx,
      'PATCH',
      `/students/${solo.body.id}`,
      { fullName: 'Solo Student', classId: null },
      single.accessToken
    );
    assert.equal(cleared.status, 422, 'a student cannot be left without a class');
    const afterClear = await api(ctx, 'GET', `/workspaces/${single.workspace.id}/students`, undefined, single.accessToken);
    assert.equal(afterClear.body.find((row: any) => row.id === solo.body.id).classId, onlyClass.body.id, 'the class is unchanged');
  });

  await t.test('validation rejects fields the DTO does not declare', async () => {
    const name = uniqueUsername('rejected-class');
    const rejected = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/classes`,
      { name, injectedField: 'must be rejected' },
      state.teacher.accessToken
    );
    assert.equal(rejected.status, 400, 'an undeclared field is refused, not silently dropped');
    assert.equal(rejected.body.error.code, 'REQUEST_FAILED');
    const classes = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/classes`, undefined, state.teacher.accessToken);
    assert.equal(classes.status, 200);
    assert.equal(classes.body.some((row: any) => row.name === name), false, 'the rejected class was never created');
  });

  await t.test('a student signs in only with the national code and password', async () => {
    // The teacher-chosen username stays on the roster, but it is not a
    // credential: the retired shape answers exactly like a wrong password and
    // never issues a session.
    const byUsername = await api(ctx, 'POST', '/auth/student/login', {
      username: state.student.username,
      password: state.student.password
    });
    assert.equal(byUsername.status, 401, JSON.stringify(byUsername.body));
    assert.equal(byUsername.body.accessToken, undefined, 'no session is issued for a username');

    const unknown = await api(ctx, 'POST', '/auth/student/login', { username: 'nobody.here', password: 'whatever' });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error.message, byUsername.body.error.message, 'failures never reveal which username exists');

    const ok = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.student.nationalCode,
      password: state.student.password
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.ok(ok.body.student.id);
    assert.equal(ok.body.student.username, state.student.username);
    state.studentToken = ok.body.accessToken;
    const me = await api(ctx, 'GET', '/auth/me', undefined, state.studentToken);
    assert.equal(me.status, 200);
    assert.equal(me.body.kind, 'student');
    assert.equal(me.body.role, 'student');
    assert.deepEqual(me.body.permissions, []);
  });

  await t.test('super admin bootstrap: the secret is mandatory and wrong secrets are rejected', async () => {
    const missing = await api(ctx, 'POST', '/admin/bootstrap', {
      email: uniqueEmail('admin'),
      password: 'SuperSecret12345!'
    });
    assert.equal(missing.status, 403);

    const wrong = await api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { email: uniqueEmail('admin'), password: 'SuperSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': 'not-the-configured-secret' }
    );
    assert.equal(wrong.status, 403);
    assert.equal(JSON.stringify(wrong.body).includes('not-the-configured-secret'), false);

    const short = await api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { email: uniqueEmail('admin'), password: 'short' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(short.status, 422);
    assert.equal(JSON.stringify(short.body).includes(BOOTSTRAP_SECRET), false);
  });

  await t.test('super admin bootstrap: creates exactly one account and cannot run twice', async () => {
    const email = uniqueEmail('superadmin');
    const password = 'SuperSecret12345!';
    // Three simultaneous calls holding the same valid secret: the advisory lock
    // must let exactly one of them create the account.
    const attempts = await Promise.all(
      [0, 1, 2].map(() =>
        api(
          ctx,
          'POST',
          '/admin/bootstrap',
          { name: 'مدیر کل آزمون', email, password },
          undefined,
          { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
        )
      )
    );
    const created = attempts.filter((attempt) => attempt.status === 201);
    assert.equal(
      created.length,
      1,
      'concurrent bootstrap calls create exactly one admin: ' + JSON.stringify(attempts.map((a) => a.status))
    );
    assert.equal(attempts.filter((attempt) => attempt.status === 409).length, 2);
    const res = created[0];
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.user.role, 'super_admin');
    assert.equal(res.body.user.isPlatformAdmin, true);
    assert.equal(res.body.user.mustChangePassword, true);
    assert.equal(res.body.user.passwordHash, undefined);
    const serialized = JSON.stringify(res.body);
    assert.equal(serialized.includes(password), false, 'the password is never returned');
    assert.equal(serialized.includes(BOOTSTRAP_SECRET), false, 'the secret is never returned');

    const rows = await ctx.dataSource.query(
      'SELECT is_platform_admin, must_change_password, password_hash FROM users WHERE lower(email) = lower($1)',
      [email]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].is_platform_admin, true);
    assert.equal(rows[0].must_change_password, true);
    assert.notEqual(rows[0].password_hash, password);
    assert.match(rows[0].password_hash, /^scrypt\$/);

    state.superAdmin = { email, password };

    const second = await api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { email: uniqueEmail('second-admin'), password: 'AnotherSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(second.status, 409, 'a second initial admin can never be created');
    const admins = await ctx.dataSource.query('SELECT count(*)::int AS count FROM users WHERE is_platform_admin = true');
    assert.equal(admins[0].count, 1);

    const audit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'admin.bootstrap.created' ORDER BY created_at DESC LIMIT 1"
    );
    assert.equal(audit.length, 1);
    assert.equal(JSON.stringify(audit).includes(password), false);
    assert.equal(JSON.stringify(audit).includes(BOOTSTRAP_SECRET), false);
  });

  await t.test('removing the bootstrap secret closes the endpoint completely', async () => {
    const previous = process.env.SUPER_ADMIN_BOOTSTRAP_SECRET;
    delete process.env.SUPER_ADMIN_BOOTSTRAP_SECRET;
    try {
      // Even someone who kept the old secret gains nothing once it is gone.
      const res = await api(
        ctx,
        'POST',
        '/admin/bootstrap',
        { email: uniqueEmail('late-admin'), password: 'AnotherSecret12345!' },
        undefined,
        { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
      );
      assert.equal(res.status, 403);
      assert.equal(JSON.stringify(res.body).includes(BOOTSTRAP_SECRET), false);
      const admins = await ctx.dataSource.query('SELECT count(*)::int AS count FROM users WHERE is_platform_admin = true');
      assert.equal(admins[0].count, 1, 'no second admin path opens when the secret is removed');
    } finally {
      if (previous === undefined) delete process.env.SUPER_ADMIN_BOOTSTRAP_SECRET;
      else process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = previous;
    }
  });

  await t.test('public registration cannot create or claim a super admin role', async () => {
    await resetAuthLimits(ctx);
    // A client-supplied platform role is an undeclared field: the request is
    // refused outright instead of being silently stripped.
    const refused = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Sneaky Teacher',
      email: uniqueEmail('sneaky'),
      password: 'Secret12345',
      workspaceName: 'Sneaky Workspace',
      role: 'super_admin',
      isPlatformAdmin: true
    });
    assert.equal(refused.status, 400, 'undeclared role fields never reach the handler');
    assert.equal(refused.body.error.code, 'REQUEST_FAILED');

    const res = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Sneaky Teacher',
      email: uniqueEmail('sneaky'),
      password: 'Secret12345',
      workspaceName: 'Sneaky Workspace'
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.pending, true, 'a public registration is always pending');
    assert.equal(res.body.accessToken, undefined);
    assert.equal(res.body.user.role, 'teacher');
    assert.equal(res.body.user.isPlatformAdmin, false);
    const stored = await ctx.dataSource.query('SELECT is_platform_admin, status FROM users WHERE id = $1', [res.body.user.id]);
    assert.equal(stored[0].is_platform_admin, false, 'a client field can never set the platform role');
    assert.equal(stored[0].status, 'pending');

    // Even after approval the account stays an ordinary teacher.
    await activateTeacherFixture(ctx, res.body.user.id, res.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email: res.body.user.email, password: 'Secret12345' });
    assert.equal(login.status, 201);
    const me = await api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
    assert.equal(me.body.role, 'teacher');
    assert.deepEqual(me.body.permissions, []);
    state.sneaky = { ...res.body, accessToken: login.body.accessToken };
  });

  await t.test('super admin signs in and reads the platform overview without a workspace', async () => {
    const login = await api(ctx, 'POST', '/auth/teacher/login', {
      email: state.superAdmin.email,
      password: state.superAdmin.password
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    assert.equal(login.body.user.role, 'super_admin');
    state.superToken = login.body.accessToken;

    const me = await api(ctx, 'GET', '/auth/me', undefined, state.superToken);
    assert.equal(me.status, 200);
    assert.equal(me.body.role, 'super_admin');
    assert.equal(me.body.mustChangePassword, true);
    assert.ok(me.body.permissions.includes('admin.content.manage'));
    assert.ok(me.body.permissions.includes('admin.settings.manage'));

    const workspaces = await api(ctx, 'GET', '/workspaces', undefined, state.superToken);
    assert.equal(workspaces.status, 200);
    assert.deepEqual(workspaces.body, [], 'the role does not depend on workspace membership');

    // The initial password is still in place, so the server refuses every admin
    // operation — not only the screen the browser happens to render.
    const blockedOverview = await api(ctx, 'GET', '/admin/overview', undefined, state.superToken);
    assert.equal(blockedOverview.status, 403, JSON.stringify(blockedOverview.body));
    assert.equal(blockedOverview.body.error.code, 'PASSWORD_CHANGE_REQUIRED');
    const blockedReports = await api(ctx, 'GET', '/questions/reports', undefined, state.superToken);
    assert.equal(blockedReports.status, 403, 'moderation is blocked too, not just the overview route');
    assert.equal(blockedReports.body.error.code, 'PASSWORD_CHANGE_REQUIRED');
  });

  await t.test('admin routes reject anonymous, teacher and student callers', async () => {
    assert.equal((await api(ctx, 'GET', '/admin/overview')).status, 401);
    assert.equal((await api(ctx, 'GET', '/admin/overview', undefined, state.teacher.accessToken)).status, 403);
    assert.equal((await api(ctx, 'GET', '/admin/overview', undefined, state.studentToken)).status, 403);

    // A forged role in a header or query string is ignored; only the stored
    // account decides.
    assert.equal(
      (await api(ctx, 'GET', '/admin/overview', undefined, state.teacher.accessToken, { 'x-role': 'super_admin' })).status,
      403
    );
    assert.equal(
      (await api(ctx, 'GET', '/admin/overview?role=super_admin', undefined, state.teacher.accessToken)).status,
      403
    );
    assert.equal(
      (await api(ctx, 'GET', '/questions/reports', undefined, state.teacher.accessToken)).status,
      403
    );
    assert.equal(
      (await api(ctx, 'GET', '/questions/reports', undefined, state.studentToken)).status,
      403
    );
    // A real super admin is still refused here because the initial password has
    // not been replaced yet (see the password-change test for the allowed case).
    const reportsWhileFlagged = await api(ctx, 'GET', '/questions/reports', undefined, state.superToken);
    assert.equal(reportsWhileFlagged.status, 403);
    assert.equal(reportsWhileFlagged.body.error.code, 'PASSWORD_CHANGE_REQUIRED');
  });

  await t.test('membership roles cannot be used to escalate to super admin', async () => {
    const invite = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/members`,
      { email: state.sneaky.user.email, role: 'super_admin' },
      state.teacher.accessToken
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    assert.equal(invite.body.role, 'teacher', 'the platform role is never granted by a workspace invitation');
    const me = await api(ctx, 'GET', '/auth/me', undefined, state.sneaky.accessToken);
    assert.equal(me.body.role, 'teacher');
    assert.equal(me.body.user.isPlatformAdmin, false);
  });

  await t.test('super admin changes the bootstrap password and keeps the current session', async () => {
    // A second signed-in session of the same account, to prove the change keeps
    // only the session that performed it.
    const otherSession = await api(ctx, 'POST', '/auth/teacher/login', {
      email: state.superAdmin.email,
      password: state.superAdmin.password
    });
    assert.equal(otherSession.status, 201);
    assert.equal((await api(ctx, 'GET', '/auth/me', undefined, otherSession.body.accessToken)).status, 200);

    const changed = await api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: state.superAdmin.password, newPassword: 'BrandNewSuperSecret123!' },
      state.superToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));

    const me = await api(ctx, 'GET', '/auth/me', undefined, state.superToken);
    assert.equal(me.status, 200, 'the session that changed the password stays valid');
    assert.equal(me.body.mustChangePassword, false);

    assert.equal(
      (await api(ctx, 'GET', '/auth/me', undefined, otherSession.body.accessToken)).status,
      401,
      'every other session of the account is revoked'
    );
    assert.equal(
      (await api(ctx, 'POST', '/auth/refresh', { refreshToken: otherSession.body.refreshToken })).status,
      401,
      'a revoked session cannot be refreshed'
    );

    const overview = await api(ctx, 'GET', '/admin/overview', undefined, state.superToken);
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    assert.equal(overview.body.role, 'super_admin');
    assert.ok(overview.body.stats.teachers >= 1);
    assert.ok(overview.body.permissions.includes('admin.overview.view'));
    assert.equal(
      (await api(ctx, 'GET', '/questions/reports', undefined, state.superToken)).status,
      200,
      'admin operations open up once the password has been changed'
    );

    const oldLogin = await api(ctx, 'POST', '/auth/teacher/login', {
      email: state.superAdmin.email,
      password: state.superAdmin.password
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await api(ctx, 'POST', '/auth/teacher/login', {
      email: state.superAdmin.email,
      password: 'BrandNewSuperSecret123!'
    });
    assert.equal(newLogin.status, 201);
    assert.equal(newLogin.body.user.mustChangePassword, false);
    state.superToken = newLogin.body.accessToken;
    state.superAdmin.password = 'BrandNewSuperSecret123!';
  });

  await t.test('super admin password changes require at least twelve characters', async () => {
    const currentPassword = 'BrandNewSuperSecret123!';
    // 8 to 11 characters: rejected by the server, not only by the screen.
    for (const shortPassword of ['Admin123', 'Admin1234', 'Admin12345', 'Admin123456']) {
      const res = await api(
        ctx,
        'POST',
        '/auth/password',
        { currentPassword, newPassword: shortPassword },
        state.superToken
      );
      assert.equal(
        res.status,
        422,
        `${shortPassword.length} characters must be rejected for a super admin: ${JSON.stringify(res.body)}`
      );
      assert.match(res.body.error.message, /۱۲/);
    }

    // A rejected attempt changes nothing: the old password still signs in and
    // the current session stays usable.
    assert.equal(
      (await api(ctx, 'POST', '/auth/teacher/login', { email: state.superAdmin.email, password: currentPassword })).status,
      201
    );
    assert.equal((await api(ctx, 'GET', '/auth/me', undefined, state.superToken)).status, 200);

    // Exactly twelve characters is accepted.
    const twelveCharacterPassword = 'Admin12345!?';
    assert.equal(twelveCharacterPassword.length, 12);
    const accepted = await api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword, newPassword: twelveCharacterPassword },
      state.superToken
    );
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(
      (await api(ctx, 'POST', '/auth/teacher/login', { email: state.superAdmin.email, password: twelveCharacterPassword })).status,
      201
    );
    state.superAdmin.password = twelveCharacterPassword;
  });

  await t.test('ordinary accounts keep the eight-character password policy', async () => {
    await resetAuthLimits(ctx);
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Password Policy Teacher',
      email: uniqueEmail('password-policy'),
      password: 'Secret12345',
      workspaceName: 'Password Policy Workspace'
    });
    assert.equal(registered.status, 201);
    await activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const signIn = await api(ctx, 'POST', '/auth/teacher/login', {
      email: registered.body.user.email,
      password: 'Secret12345'
    });
    assert.equal(signIn.status, 201);
    const token = signIn.body.accessToken;

    const seven = await api(ctx, 'POST', '/auth/password', { currentPassword: 'Secret12345', newPassword: 'Short7!' }, token);
    assert.equal(seven.status, 400, 'seven characters stays invalid');

    const eight = await api(ctx, 'POST', '/auth/password', { currentPassword: 'Secret12345', newPassword: 'Teacher8' }, token);
    assert.equal(eight.status, 201, JSON.stringify(eight.body));
    assert.equal(
      (await api(ctx, 'POST', '/auth/teacher/login', { email: registered.body.user.email, password: 'Teacher8' })).status,
      201
    );
  });

  await t.test('the retired workspace + code + PIN sign-in is refused', async () => {
    const legacy = await api(ctx, 'POST', '/auth/student/login', {
      workspace: state.slug,
      code: state.studentB.code,
      pin: state.studentB.password
    });
    assert.equal(legacy.status, 401, JSON.stringify(legacy.body));
    assert.equal(legacy.body.accessToken, undefined, 'no session is issued for workspace + code + PIN');
  });

  await t.test('teacher resets a password and the old session stops working', async () => {
    const login = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: state.studentB.password
    });
    assert.equal(login.status, 201);
    const oldToken = login.body.accessToken;
    assert.equal((await api(ctx, 'GET', '/auth/me', undefined, oldToken)).status, 200);

    const reset = await api(
      ctx,
      'POST',
      `/students/${state.studentB.id}/credentials/reset`,
      { password: 'NewPass456' },
      state.teacher.accessToken
    );
    assert.equal(reset.status, 201);
    assert.equal(reset.body.password, undefined);
    assert.equal(reset.body.pin, undefined);

    assert.equal((await api(ctx, 'GET', '/auth/me', undefined, oldToken)).status, 401, 'old sessions are revoked');
    const oldPassword = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: state.studentB.password
    });
    assert.equal(oldPassword.status, 401);
    const newPassword = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: 'NewPass456'
    });
    assert.equal(newPassword.status, 201);
    state.studentB.password = 'NewPass456';
    state.studentBToken = newPassword.body.accessToken;
  });

  await t.test('a deactivated account cannot sign in and loses its open session', async () => {
    const disabled = await api(
      ctx,
      'PATCH',
      `/students/${state.studentB.id}`,
      { fullName: state.studentB.fullName, classId: state.studentB.classId || null, status: 'inactive' },
      state.teacher.accessToken
    );
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    assert.equal(disabled.body.status, 'inactive');

    // The membership survives the deactivation, so the teacher still sees the
    // student and can turn the account back on.
    const listedWhileDisabled = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, state.teacher.accessToken);
    const disabledRow = listedWhileDisabled.body.find((row: any) => row.id === state.studentB.id);
    assert.ok(disabledRow, 'a deactivated student stays in the teacher list');
    assert.equal(disabledRow.status, 'inactive');
    assert.equal(disabledRow.classId, state.studentB.classId, 'the class is kept while the account is off');
    assert.equal(
      (await api(ctx, 'GET', `/students/${state.studentB.id}/profile`, undefined, state.teacher.accessToken)).status,
      200,
      'the teacher still opens the profile of a deactivated student'
    );

    assert.equal((await api(ctx, 'GET', '/auth/me', undefined, state.studentBToken)).status, 401, 'open session is revoked');

    const blocked = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: state.studentB.password
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.error.message, /غیرفعال/);

    const wrong = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: 'not-the-password'
    });
    assert.equal(wrong.status, 401, 'a wrong password never reveals the account state');

    const enabled = await api(
      ctx,
      'PATCH',
      `/students/${state.studentB.id}`,
      { fullName: state.studentB.fullName, classId: state.studentB.classId || null, status: 'active' },
      state.teacher.accessToken
    );
    assert.equal(enabled.status, 200);
    // Reactivation restores the membership itself, not only the global account:
    // the roster row comes back as active and the enrollment grants access again.
    const relisted = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, state.teacher.accessToken);
    const enabledRow = relisted.body.find((row: any) => row.id === state.studentB.id);
    assert.equal(enabledRow.status, 'active', 'the reactivated account returns to the roster');
    const reactivatedEnrollment = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2',
      [state.studentB.id, state.workspaceId]
    );
    assert.equal(reactivatedEnrollment[0].status, 'active', 'reactivation restores the membership');
    assert.equal(
      (await api(ctx, 'POST', '/auth/student/login', { nationalCode: state.studentB.nationalCode, password: state.studentB.password })).status,
      201
    );
  });

  await t.test('teacher accounts cannot be created without a strong password', async () => {
    await resetAuthLimits(ctx);
    const res = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Weak',
      email: uniqueEmail('weak'),
      password: 'short',
      workspaceName: 'Weak WS'
    });
    assert.equal(res.status, 400);
  });

  await t.test('cross-workspace access is refused even with valid ids', async () => {
    const other = await registerApprovedTeacher({
      name: 'Teacher Two',
      email: uniqueEmail('other'),
      password: 'Secret12345',
      workspaceName: 'Workspace Two'
    });
    state.other = other;
    const peek = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/classes`, undefined, other.accessToken);
    assert.equal(peek.status, 403);
    const peekStudents = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, other.accessToken);
    assert.equal(peekStudents.status, 403);
    const own = await api(ctx, 'GET', '/workspaces', undefined, other.accessToken);
    assert.equal(own.body.length, 1);
    assert.notEqual(own.body[0].id, state.workspaceId);
  });

  await t.test('question bank and exam publishing build an immutable snapshot', async () => {
    const mcq = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'mcq',
      text: '2 + 2 = ?',
      options: ['3', '4'],
      correct: 1,
      // The exam holds a single question, so that question carries the whole
      // 20-point total a published exam must have.
      points: 20,
      explanation: 'basic arithmetic'
    }, state.teacher.accessToken);
    assert.equal(mcq.status, 201);
    state.question = mcq.body;

    const invalid = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, { type: 'mcq', text: 'bad', options: ['a'], correct: 0 }, state.teacher.accessToken);
    assert.equal(invalid.status, 422);

    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Snapshot Exam',
      durationMinutes: 30,
      questions: [{ questionId: mcq.body.id, points: 20 }]
    }, state.teacher.accessToken);
    assert.equal(exam.status, 201);
    state.exam = exam.body;

    const published = await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
    assert.equal(published.status, 201);
    assert.equal(published.body.status, 'published');

    const assign = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
      examId: exam.body.id,
      classId: state.classA.id
    }, state.teacher.accessToken);
    assert.equal(assign.status, 201);
    state.assignment = assign.body;
  });

  await t.test('student snapshot never contains answer keys or explanations', async () => {
    const list = await api(ctx, 'GET', '/student/assignments', undefined, state.studentToken);
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    const start = await api(ctx, 'POST', `/student/assignments/${state.assignment.id}/start`, {}, state.studentToken);
    assert.equal(start.status, 201);
    state.attempt = start.body.attempt;
    const raw = JSON.stringify(state.attempt);
    for (const secret of ['correct', 'correctIndexes', 'acceptedAnswers', 'numericAnswer', 'explanation', 'tolerance']) {
      assert.equal(raw.includes(`"${secret}"`), false, `student payload leaked ${secret}`);
    }
    assert.equal(state.attempt.exam.questions[0].text, '2 + 2 = ?');
  });

  await t.test('resume returns the same server-side attempt', async () => {
    const resumed = await api(ctx, 'POST', `/student/assignments/${state.assignment.id}/start`, {}, state.studentToken);
    assert.equal(resumed.status, 201);
    assert.equal(resumed.body.resumed, true);
    assert.equal(resumed.body.attempt.id, state.attempt.id);
    const again = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}`, undefined, state.studentToken);
    assert.equal(again.body.id, state.attempt.id);
    assert.ok(again.body.remainingSeconds > 0 && again.body.remainingSeconds <= 30 * 60);
  });

  await t.test('a student cannot read or answer another student’s attempt', async () => {
    const otherLogin = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: state.studentB.password
    });
    state.studentBToken = otherLogin.body.accessToken;
    const read = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}`, undefined, state.studentBToken);
    assert.equal(read.status, 403);
    const write = await api(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/${state.question.id}`, { answer: 1 }, state.studentBToken);
    assert.equal(write.status, 403);
  });

  await t.test('assignments for another class are not visible and cannot be started', async () => {
    const list = await api(ctx, 'GET', '/student/assignments', undefined, state.studentBToken);
    assert.equal(list.body.length, 0);
    const start = await api(ctx, 'POST', `/student/assignments/${state.assignment.id}/start`, {}, state.studentBToken);
    assert.equal(start.status, 403);
  });

  await t.test('answers are validated against the question snapshot', async () => {
    const bad = await api(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/${state.question.id}`, { answer: 99 }, state.studentToken);
    assert.equal(bad.status, 422);
    const good = await api(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/${state.question.id}`, { answer: 1 }, state.studentToken);
    assert.equal(good.status, 200);
    const unknownQuestion = await api(ctx, 'PUT', `/student/attempts/${state.attempt.id}/answers/00000000-0000-0000-0000-000000000000`, { answer: 1 }, state.studentToken);
    assert.equal(unknownQuestion.status, 422);
  });

  await t.test('submission is server-graded and idempotent', async () => {
    const submitted = await api(ctx, 'POST', `/student/attempts/${state.attempt.id}/submit`, { score: 999 }, state.studentToken);
    assert.equal(submitted.status, 201);
    assert.equal(submitted.body.status, 'graded');
    const duplicate = await api(ctx, 'POST', `/student/attempts/${state.attempt.id}/submit`, {}, state.studentToken);
    assert.equal(duplicate.body.duplicate, true);
    const record = await ctx.dataSource.query('SELECT total, max_score, status FROM grading_records WHERE attempt_id = $1', [state.attempt.id]);
    assert.equal(Number(record[0].total), 20, 'client-supplied score is ignored');
    assert.equal(Number(record[0].max_score), 20);
  });

  await t.test('teacher dashboard aggregates real workspace data and stays tenant-scoped', async () => {
    // Anonymous, student and foreign-workspace callers never reach the aggregate.
    assert.equal((await api(ctx, 'GET', `/workspaces/${state.workspaceId}/dashboard`)).status, 401);
    assert.equal((await api(ctx, 'GET', `/workspaces/${state.workspaceId}/dashboard`, undefined, state.studentToken)).status, 403);
    assert.equal((await api(ctx, 'GET', `/workspaces/${state.workspaceId}/dashboard`, undefined, state.other.accessToken)).status, 403);
    // A malformed or unknown id is indistinguishable from a missing workspace.
    assert.equal((await api(ctx, 'GET', '/workspaces/not-a-uuid/dashboard', undefined, state.teacher.accessToken)).status, 404);
    assert.equal((await api(ctx, 'GET', '/workspaces/00000000-0000-0000-0000-000000000000/dashboard', undefined, state.teacher.accessToken)).status, 404);

    const res = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/dashboard`, undefined, state.teacher.accessToken);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.counts, {
      classes: 2,
      students: 2,
      questions: 1,
      exams: 1,
      assignments: 1,
      attempts: 1,
      publishedExams: 1,
      pendingGrading: 0
    });
    assert.equal(res.body.recentExams.length, 1);
    assert.equal(res.body.recentExams[0].title, 'Snapshot Exam');
    assert.equal(res.body.recentExams[0].questionCount, 1);
    assert.equal(res.body.recentExams[0].attemptCount, 1);
    assert.equal(res.body.recentSubmissions.length, 1);
    assert.equal(res.body.recentSubmissions[0].studentName, 'Student One');
    assert.equal(res.body.recentSubmissions[0].examTitle, 'Snapshot Exam');
    assert.equal(res.body.recentSubmissions[0].pendingManual, false);
    assert.equal(res.body.recentSubmissions[0].score, 20);
    assert.equal(res.body.recentSubmissions[0].total, 20);
    assert.equal(res.body.recentSubmissions[0].answer, undefined, 'no answer payload leaves the aggregate');

    // The aggregate is read-only: there is no write route behind it.
    assert.equal((await api(ctx, 'POST', `/workspaces/${state.workspaceId}/dashboard`, {}, state.teacher.accessToken)).status, 404);

    // A brand-new workspace gets truthful zeros, never sample data.
    const fresh = await registerApprovedTeacher({
      name: 'Teacher Three',
      email: uniqueEmail('fresh'),
      password: 'Secret12345',
      workspaceName: 'Workspace Three'
    });
    const empty = await api(ctx, 'GET', `/workspaces/${fresh.workspace.id}/dashboard`, undefined, fresh.accessToken);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.counts, {
      classes: 0,
      students: 0,
      questions: 0,
      exams: 0,
      assignments: 0,
      attempts: 0,
      publishedExams: 0,
      pendingGrading: 0
    });
    assert.deepEqual(empty.body.recentExams, []);
    assert.deepEqual(empty.body.recentSubmissions, []);
  });

  await t.test('teacher dashboard counts real pending_manual work per workspace', async () => {
    // A real essay submission that the server leaves in `pending_manual`, built
    // through the public API so the row the dashboard counts is the one the
    // grading pipeline wrote — not a hand-inserted fixture.
    async function pendingWorkspace(label: string) {
      const teacher = await registerApprovedTeacher({
        name: 'Pending ' + label,
        email: uniqueEmail('pending-' + label),
        password: 'Secret12345',
        workspaceName: 'Pending Workspace ' + label
      });
      const ws = teacher.workspace.id;
      const cls = await api(ctx, 'POST', `/workspaces/${ws}/classes`, { name: 'Class ' + label }, teacher.accessToken);
      assert.equal(cls.status, 201, JSON.stringify(cls.body));
      const code = uniqueNationalCode();
      const student = await api(ctx, 'POST', `/workspaces/${ws}/students`, {
        fullName: 'Pending Student ' + label,
        classId: cls.body.id,
        nationalCode: code,
        username: uniqueUsername('pending-' + label),
        password: 'Student123'
      }, teacher.accessToken);
      assert.equal(student.status, 201, JSON.stringify(student.body));
      const login = await api(ctx, 'POST', '/auth/student/login', { nationalCode: code, password: 'Student123' });
      assert.equal(login.status, 201, JSON.stringify(login.body));
      const studentToken = login.body.accessToken;

      const question = await api(ctx, 'POST', `/workspaces/${ws}/questions`, {
        type: 'essay', text: 'پاسخ تشریحی ' + label, points: 20
      }, teacher.accessToken);
      assert.equal(question.status, 201, JSON.stringify(question.body));
      const exam = await api(ctx, 'POST', `/workspaces/${ws}/exams`, {
        title: 'Essay Exam ' + label,
        durationMinutes: 60,
        questions: [{ questionId: question.body.id, points: 20 }]
      }, teacher.accessToken);
      assert.equal(exam.status, 201, JSON.stringify(exam.body));
      const published = await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, teacher.accessToken);
      assert.equal(published.status, 201, JSON.stringify(published.body));
      const assignment = await api(ctx, 'POST', `/workspaces/${ws}/assignments`, {
        examId: exam.body.id,
        classId: cls.body.id
      }, teacher.accessToken);
      assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
      const start = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
      assert.equal(start.status, 201, JSON.stringify(start.body));
      const attemptId = start.body.attempt.id;
      const questionId = start.body.attempt.exam.questions[0].id;
      const saved = await api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${questionId}`, { answer: 'متن پاسخ' }, studentToken);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const submit = await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
      assert.equal(submit.body.status, 'pending_manual', JSON.stringify(submit.body));
      const [record] = await ctx.dataSource.query(
        'SELECT status FROM grading_records WHERE attempt_id = $1 AND workspace_id = $2',
        [attemptId, ws]
      );
      assert.equal(record.status, 'pending_manual');
      return { teacher, workspaceId: ws, classId: cls.body.id, studentId: student.body.id, attemptId, studentToken };
    }

    const first = await pendingWorkspace('one');
    const second = await pendingWorkspace('two');

    const res = await api(ctx, 'GET', `/workspaces/${first.workspaceId}/dashboard`, undefined, first.teacher.accessToken);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.counts.pendingGrading, 1, 'only this workspace\'s pending essay is counted');

    // Compare every count with the eight separate queries the aggregate replaced:
    // the one statement must have the exact same semantics, not merely a zero.
    const [legacy] = await ctx.dataSource.query(
      `SELECT
         (SELECT count(*)::int FROM classes WHERE workspace_id = $1) AS classes,
         (SELECT count(*)::int FROM student_enrollments WHERE workspace_id = $1 AND status = 'active') AS students,
         (SELECT count(*)::int FROM questions WHERE workspace_id = $1) AS questions,
         (SELECT count(*)::int FROM exams WHERE workspace_id = $1) AS exams,
         (SELECT count(*)::int FROM exam_assignments WHERE workspace_id = $1) AS assignments,
         (SELECT count(*)::int FROM exam_attempts WHERE workspace_id = $1) AS attempts,
         (SELECT count(*)::int FROM exams WHERE workspace_id = $1 AND status = 'published') AS "publishedExams",
         (SELECT count(*)::int FROM grading_records WHERE workspace_id = $1 AND status = 'pending_manual') AS "pendingGrading"`,
      [first.workspaceId]
    );
    assert.deepEqual(res.body.counts, legacy, 'the aggregate matches the legacy per-table counts');
    assert.equal(res.body.counts.classes, 1);
    assert.equal(res.body.counts.students, 1);
    assert.equal(res.body.counts.questions, 1);
    assert.equal(res.body.counts.exams, 1);
    assert.equal(res.body.counts.assignments, 1);
    assert.equal(res.body.counts.attempts, 1);
    assert.equal(res.body.counts.publishedExams, 1);
    assert.equal(res.body.counts.pendingGrading, 1);
    assert.equal(res.body.recentSubmissions.length, 1);
    assert.equal(res.body.recentSubmissions[0].pendingManual, true);

    // The second workspace has its own pending essay; it never leaks into the
    // first workspace's count, and each workspace sees exactly its own.
    const secondRes = await api(ctx, 'GET', `/workspaces/${second.workspaceId}/dashboard`, undefined, second.teacher.accessToken);
    assert.equal(secondRes.status, 200, JSON.stringify(secondRes.body));
    assert.equal(secondRes.body.counts.pendingGrading, 1);
    const [totals] = await ctx.dataSource.query(
      `SELECT count(*)::int AS pending FROM grading_records WHERE status = 'pending_manual' AND workspace_id = ANY($1::uuid[])`,
      [[first.workspaceId, second.workspaceId]]
    );
    assert.equal(totals.pending, 2, 'both pending rows exist, one per workspace');

    // Membership still gates every read of the aggregate.
    assert.equal((await api(ctx, 'GET', `/workspaces/${first.workspaceId}/dashboard`, undefined, first.studentToken)).status, 403);
    assert.equal((await api(ctx, 'GET', `/workspaces/${first.workspaceId}/dashboard`, undefined, second.teacher.accessToken)).status, 403);
    assert.equal((await api(ctx, 'GET', `/workspaces/${first.workspaceId}/dashboard`)).status, 401);

    // The query is parameterised: the workspace id is bound, never interpolated.
    const controllerSource = fs.readFileSync(
      path.join(repoRoot, 'backend', 'src', 'modules', 'workspaces', 'workspaces.controller.ts'),
      'utf8'
    );
    const dashboardSql = controllerSource.slice(controllerSource.indexOf('@Get(\'workspaces/:id/dashboard\')'));
    assert.match(dashboardSql, /workspace_id = \$1/);
    assert.match(dashboardSql, /,\s*\[id\]\s*\)/);
    assert.doesNotMatch(dashboardSql, /\$\{id\}/);
  });

  await t.test('results stay hidden until a teacher releases them', async () => {
    const before = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
    assert.equal(before.body.released, false);
    assert.equal(before.body.score, undefined);

    const subs = await api(ctx, 'GET', `/exams/${state.exam.id}/submissions`, undefined, state.teacher.accessToken);
    assert.equal(subs.status, 200);
    assert.equal(subs.body[0].score, 20);

    const finalize = await api(ctx, 'POST', `/submissions/${state.attempt.id}/finalize`, {}, state.teacher.accessToken);
    assert.equal(finalize.status, 201);
    const release = await api(ctx, 'POST', `/submissions/${state.attempt.id}/release`, {}, state.teacher.accessToken);
    assert.equal(release.body.released, true);

    const after = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
    assert.equal(after.body.released, true);
    assert.equal(after.body.result.score, 20);
    assert.equal(after.body.result.answers[0].correctAnswer, '4');
  });

  await t.test('exam report aggregates real per-question analytics', async () => {
    const report = await api(ctx, 'GET', `/exams/${state.exam.id}/report`, undefined, state.teacher.accessToken);
    assert.equal(report.status, 200);
    assert.ok(Array.isArray(report.body.questions), 'the report carries per-question rows');
    const row = report.body.questions.find((item: any) => item.questionId === state.question.id);
    assert.ok(row, 'the answered question appears in the analytics');
    assert.equal(row.answered, 1, 'answered count comes from persisted grading records');
    assert.equal(row.correct, 1);
    assert.equal(row.incorrect, 0);
    assert.equal(row.accuracy, 100);
    assert.equal(report.body.mostCorrect[0].questionId, state.question.id);
    assert.equal(report.body.mostMissed.length, 0);
    const foreign = await api(ctx, 'GET', `/exams/${state.exam.id}/report`, undefined, state.other.accessToken);
    assert.equal(foreign.status, 403, 'analytics are workspace-isolated');
  });

  await t.test('a teacher from another workspace cannot grade or release', async () => {
    const subs = await api(ctx, 'GET', `/exams/${state.exam.id}/submissions`, undefined, state.other.accessToken);
    assert.equal(subs.status, 403);
    const release = await api(ctx, 'POST', `/submissions/${state.attempt.id}/release`, {}, state.other.accessToken);
    assert.equal(release.status, 403);
  });

  await t.test('bulk student import creates national-code accounts and reports the rest', async () => {
    const codeA = validNationalCode(200000001);
    const codeB = validNationalCode(200000002);
    const res = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/students/import`, {
      students: [
        { fullName: 'Imported One', nationalCode: codeA, password: 'Student123', classId: state.classA.id, code: 'IMP-1' },
        { fullName: '', nationalCode: codeB, password: 'Student123' },
        { fullName: 'Duplicate National Code', nationalCode: codeA, password: 'Student123' },
        { fullName: 'Invalid National Code', nationalCode: '0012345678', password: 'Student123' },
        { fullName: 'Missing National Code', username: uniqueUsername('legacy'), password: 'Student123' },
        { fullName: 'Short Password', nationalCode: validNationalCode(200000003), password: '123' }
      ]
    }, state.teacher.accessToken);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 1);
    assert.equal(res.body.skipped, 5);
    assert.deepEqual(res.body.errors.map((entry: any) => entry.row), [2, 3, 4, 5, 6]);
    assert.equal(res.body.students[0].fullName, 'Imported One');
    assert.equal(res.body.students[0].username, null, 'no legacy username account is created for a new student');
    assert.equal(res.body.students[0].hasNationalCode, true);
    assert.equal(res.body.students[0].password, undefined, 'the import never echoes a password');
    assert.equal(JSON.stringify(res.body).includes(codeA), false, 'the raw national code never comes back');

    const listed = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, state.teacher.accessToken);
    assert.ok(listed.body.some((row: any) => row.fullName === 'Imported One' && row.hasNationalCode === true), 'the imported student is in the workspace');

    // The created account signs in exactly like any other global student.
    const login = await api(ctx, 'POST', '/auth/student/login', { nationalCode: codeA, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    assert.equal(login.body.student.id, res.body.students[0].id);

    // A second workspace cannot import a national code that already exists.
    const rival = await registerApprovedTeacher({
      name: 'Import Rival',
      email: uniqueEmail('import-rival'),
      password: 'Secret12345',
      workspaceName: 'Import Rival Workspace'
    });
    const duplicate = await api(ctx, 'POST', `/workspaces/${rival.workspace.id}/students/import`, {
      students: [{ fullName: 'Copy', nationalCode: codeA, password: 'Student123' }]
    }, rival.accessToken);
    assert.equal(duplicate.body.created, 0);
    assert.match(duplicate.body.errors[0].message, /کد ملی/);

    const empty = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/students/import`, { students: [] }, state.teacher.accessToken);
    assert.equal(empty.status, 422);
    const foreign = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/students/import`, {
      students: [{ fullName: 'Intruder', username: uniqueUsername('intruder'), password: 'Student123' }]
    }, state.other.accessToken);
    assert.equal(foreign.status, 403, 'import is scoped to the workspace manager');
  });

  await t.test('all eight question types validate and grade server-side', async () => {
    const make = async (body: any) => (await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, body, state.teacher.accessToken)).body;
    const questions = [
      await make({ type: 'mcq', text: 'mcq', options: ['a', 'b'], correct: 1, points: 2 }),
      await make({ type: 'multi', text: 'multi', options: ['a', 'b', 'c'], correctIndexes: [0, 2], points: 2 }),
      await make({ type: 'tf', text: 'tf', correct: true, points: 2 }),
      await make({ type: 'essay', text: 'essay', points: 6 }),
      await make({ type: 'fill', text: 'fill', acceptedAnswers: ['تهران'], points: 2 }),
      await make({ type: 'matching', text: 'matching', points: 2, pairs: [{ left: 'A', right: '1' }, { left: 'B', right: '2' }] }),
      await make({ type: 'numeric', text: 'numeric', numericAnswer: 10, tolerance: 0.5, points: 2 }),
      await make({ type: 'short', text: 'short', acceptedAnswers: ['پایتخت'], points: 2 })
    ];
    // 7 × 2 + 6 = 20: the exact total a published exam must have. The matching
    // question's 2 points still give one point for its one correct pair, and the
    // essay keeps room for the partial 3/6 and corrected 4/6 marks below.
    const points = [2, 2, 2, 6, 2, 2, 2, 2];
    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'All Types',
      durationMinutes: 60,
      questions: questions.map((q, index) => ({ questionId: q.id, points: points[index] }))
    }, state.teacher.accessToken);
    await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
    const assignment = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
      examId: exam.body.id,
      classId: state.classA.id
    }, state.teacher.accessToken);
    const start = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, state.studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const attemptId = start.body.attempt.id;
    const snapshotQuestions = start.body.attempt.exam.questions;

    const matchingQuestion = snapshotQuestions.find((q: any) => q.type === 'matching');
    const pairId = matchingQuestion.pairs[0].id;
    // The correct pairing lives in the teacher's snapshot only; the student
    // payload lists both columns and never says which right item completes a
    // left item.
    const preview = await api(ctx, 'GET', `/exams/${exam.body.id}/preview`, undefined, state.teacher.accessToken);
    const keyQuestion = preview.body.keys.find((q: any) => q.type === 'matching');
    const rightId = keyQuestion.pairs[0].rightId;
    assert.ok(rightId && rightId !== pairId, 'the right column has its own id');
    const studentPairIds = new Set(matchingQuestion.pairs.map((pair: any) => pair.id));
    for (const option of matchingQuestion.rightOptions) {
      assert.equal(studentPairIds.has(option.id), false, 'no right option is keyed by a pair id');
    }
    assert.equal(JSON.stringify(matchingQuestion).includes('rightId'), false);

    const answers: any = {
      mcq: 1,
      multi: [2, 0],
      tf: true,
      essay: 'متن تشریحی',
      fill: 'تهران',
      matching: { [pairId]: rightId },
      numeric: '10.4',
      short: 'پایتخت'
    };

    for (const question of snapshotQuestions) {
      const res = await api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${question.id}`, { answer: answers[question.type] }, state.studentToken);
      assert.equal(res.status, 200, `${question.type} rejected: ${JSON.stringify(res.body)}`);
    }

    const invalidCases: Array<[string, any]> = [
      ['multi', 'not-an-array'],
      ['tf', 'true'],
      ['matching', { bogus: 'x' }],
      ['matching', { [pairId]: pairId }],
      ['numeric', 'abc'],
      ['essay', { not: 'text' }],
      ['short', 12]
    ];
    for (const [type, value] of invalidCases) {
      const question = snapshotQuestions.find((q: any) => q.type === type);
      const res = await api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${question.id}`, { answer: value }, state.studentToken);
      assert.equal(res.status, 422, `${type} should reject ${JSON.stringify(value)}`);
    }

    const submit = await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, state.studentToken);
    assert.equal(submit.body.status, 'pending_manual', 'essay keeps the submission pending');

    const submission = await api(ctx, 'GET', `/submissions/${attemptId}`, undefined, state.teacher.accessToken);
    assert.equal(submission.status, 200);
    const essayIndex = submission.body.questions.findIndex((q: any) => q.type === 'essay');
    assert.ok(essayIndex >= 0);
    const outOfRange = await api(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores: { [essayIndex]: 99 } }, state.teacher.accessToken);
    assert.equal(outOfRange.status, 422);
    const prematureFinalize = await api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, state.teacher.accessToken);
    assert.equal(prematureFinalize.status, 409);
    const graded = await api(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores: { [essayIndex]: 3 }, feedback: 'خوب' }, state.teacher.accessToken);
    assert.equal(graded.status, 200);
    assert.equal(graded.body.gradingStatus, 'graded');
    const finalized = await api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, state.teacher.accessToken);
    assert.equal(finalized.body.gradingStatus, 'finalized');
    assert.ok(finalized.body.score <= finalized.body.total);
    state.allTypes = { examId: exam.body.id, attemptId };
  });

  await t.test('the correct option is stored, displayed and graded as the same option', async () => {
    const options = ['گزینه یک', 'گزینه دو', 'گزینه سه', 'گزینه چهار'];
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/questions`,
      // A single-question exam must total 20, so this question carries 20.
      { type: 'mcq', text: 'گزینه دوم درست است', options, correct: 1, points: 20 },
      state.teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.correct, 1);
    assert.equal(created.body.options[created.body.correct], 'گزینه دو', 'the stored index points at the second option');

    // An index the question does not have is refused, never stored silently.
    const outOfRange = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/questions`,
      { type: 'mcq', text: 'شماره گزینه بیرون از محدوده', options, correct: 4, points: 1 },
      state.teacher.accessToken
    );
    assert.equal(outOfRange.status, 422);

    const exam = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/exams`,
      { title: 'Option Index', durationMinutes: 30, questions: [{ questionId: created.body.id, points: 20 }] },
      state.teacher.accessToken
    );
    await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
    const assignment = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/assignments`,
      { examId: exam.body.id, classId: state.classA.id },
      state.teacher.accessToken
    );
    const start = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, state.studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const attemptId = start.body.attempt.id;
    const snapshot = start.body.attempt.exam.questions[0];
    assert.equal(snapshot.correct, undefined, 'the answer key never reaches the student');
    assert.deepEqual(snapshot.options, options, 'the student sees the options in the authored order');

    const answered = await api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${snapshot.id}`,
      { answer: 1 },
      state.studentToken
    );
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, state.studentToken);
    const sheet = await api(ctx, 'GET', `/submissions/${attemptId}`, undefined, state.teacher.accessToken);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.body.score, 20, 'answering the second option earns the full mark');
  });

  await t.test('a finalized sheet can be reopened, corrected and finalized again', async () => {
    const attemptId = state.allTypes.attemptId;
    const before = await api(ctx, 'GET', `/submissions/${attemptId}`, undefined, state.teacher.accessToken);
    assert.equal(before.body.gradingStatus, 'finalized');
    const previousScore = before.body.score;

    const foreign = await api(ctx, 'POST', `/submissions/${attemptId}/reopen`, {}, state.other.accessToken);
    assert.equal(foreign.status, 403, 'another workspace can never reopen the sheet');

    const reopened = await api(ctx, 'POST', `/submissions/${attemptId}/reopen`, {}, state.teacher.accessToken);
    assert.equal(reopened.status, 201, JSON.stringify(reopened.body));
    assert.equal(reopened.body.gradingStatus, 'graded');
    assert.equal(reopened.body.released, false);

    const twice = await api(ctx, 'POST', `/submissions/${attemptId}/reopen`, {}, state.teacher.accessToken);
    assert.equal(twice.status, 409, 'an already-open sheet cannot be reopened again');

    // Editing is allowed again after reopening.
    const essayIndex = reopened.body.questions.findIndex((row: any) => row.type === 'essay');
    const corrected = await api(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores: { [essayIndex]: 4 } }, state.teacher.accessToken);
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.equal(corrected.body.gradingStatus, 'graded');

    const finalized = await api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, state.teacher.accessToken);
    assert.equal(finalized.body.gradingStatus, 'finalized');
    assert.equal(finalized.body.score, before.body.score + 1, 'the corrected score is applied');

    const released = await api(ctx, 'POST', `/submissions/${attemptId}/release`, {}, state.teacher.accessToken);
    assert.equal(released.body.released, true);
    const visible = await api(ctx, 'GET', `/student/attempts/${attemptId}/result`, undefined, state.studentToken);
    assert.equal(released.body.result.score, finalized.body.score);
  });

  await t.test('reopening a released sheet withdraws the result until it is published again', async () => {
    const before = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
    assert.equal(before.body.released, true);

    const reopened = await api(ctx, 'POST', `/submissions/${state.attempt.id}/reopen`, {}, state.teacher.accessToken);
    assert.equal(reopened.status, 201);
    assert.equal(reopened.body.released, false, 'the withdrawn snapshot is not active');

    const hidden = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
    assert.equal(hidden.body.released, false, 'the student stops seeing the old marks');
    const listed = await api(ctx, 'GET', `/exams/${state.exam.id}/submissions`, undefined, state.teacher.accessToken);
    assert.equal(listed.body[0].released, false);
    assert.equal(listed.body[0].gradingStatus, 'graded');

    const finalized = await api(ctx, 'POST', `/submissions/${state.attempt.id}/finalize`, {}, state.teacher.accessToken);
    assert.equal(finalized.body.gradingStatus, 'finalized');
    const republished = await api(ctx, 'POST', `/submissions/${state.attempt.id}/release`, {}, state.teacher.accessToken);
    assert.equal(republished.body.released, true);

    const visible = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}/result`, undefined, state.studentToken);
    assert.equal(visible.body.released, true);
    assert.equal(visible.body.result.score, 20);

    // The published row is reused, not duplicated, and the release is active.
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS count, bool_or(withdrawn_at IS NOT NULL) AS withdrawn FROM published_results WHERE attempt_id = $1', [state.attempt.id]);
    assert.equal(rows[0].count, 1, 'the release history stays on one row');
    assert.equal(rows[0].withdrawn, false);
  });

  await t.test('server timing: expiry is authoritative and late entry is rejected', async () => {
    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Timing Exam',
      durationMinutes: 5,
      questions: [{ questionId: state.question.id, points: 20 }]
    }, state.teacher.accessToken);
    await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);

    const late = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
      examId: exam.body.id,
      classId: state.classA.id,
      dueAt: new Date(Date.now() - 60_000).toISOString()
    }, state.teacher.accessToken);
    const lateStart = await api(ctx, 'POST', `/student/assignments/${late.body.id}/start`, {}, state.studentToken);
    assert.equal(lateStart.status, 409);
    assert.equal(lateStart.body.error.code, 'EXPIRED');

    const open = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
      examId: exam.body.id,
      classId: state.classA.id,
      dueAt: new Date(Date.now() + 10 * 60_000).toISOString()
    }, state.teacher.accessToken);
    const started = await api(ctx, 'POST', `/student/assignments/${open.body.id}/start`, {}, state.studentToken);
    assert.equal(started.status, 201);
    const attemptId = started.body.attempt.id;

    // Admission deadline passes while the attempt runs: resume must still work.
    await ctx.dataSource.query('UPDATE exam_assignments SET due_at = now() - interval \'1 minute\' WHERE id = $1', [open.body.id]);
    const resume = await api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, state.studentToken);
    assert.equal(resume.status, 200);
    assert.equal(resume.body.status, 'in_progress');

    // The browser clock cannot extend the authoritative deadline.
    await ctx.dataSource.query('UPDATE exam_attempts SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [attemptId]);
    const expiredSubmit = await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, state.studentToken);
    assert.equal(expiredSubmit.body.expired, true, JSON.stringify(expiredSubmit.body));
    const afterExpiry = await api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, state.studentToken);
    assert.equal(afterExpiry.body.status, 'expired');
    const lateAnswer = await api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${state.question.id}`, { answer: 1 }, state.studentToken);
    assert.equal(lateAnswer.status, 409);
  });

  await t.test('historical snapshots survive edits to the question bank', async () => {
    const before = await api(ctx, 'GET', `/student/attempts/${state.attempt.id}`, undefined, state.studentToken);
    await api(ctx, 'PATCH', `/questions/${state.question.id}`, { text: 'EDITED AFTER PUBLISH' }, state.teacher.accessToken);
    const after = await api(ctx, 'GET', `/submissions/${state.attempt.id}`, undefined, state.teacher.accessToken);
    assert.equal(after.body.questions[0].text, '2 + 2 = ?');
    assert.notEqual(after.body.questions[0].text, 'EDITED AFTER PUBLISH');
  });

  await t.test('workspace export and import are validated and idempotent', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
    assert.equal(exported.status, 200);
    assert.equal(exported.body.format, 'cmec-server-backup');
    assert.ok(exported.body.students.length >= 2);
    assert.equal(JSON.stringify(exported.body).includes('password_hash'), false);
    assert.equal(JSON.stringify(exported.body).includes('pin_hash'), false);

    const unconfirmed = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body }, state.teacher.accessToken);
    assert.equal(unconfirmed.status, 422);

    const first = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body, confirm: true }, state.teacher.accessToken);
    assert.equal(first.status, 201);
    const second = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body, confirm: true }, state.teacher.accessToken);
    assert.equal(second.status, 201);
    const students = await ctx.dataSource.query('SELECT count(*)::int AS n FROM students WHERE workspace_id = $1', [state.workspaceId]);
    assert.equal(students[0].n, exported.body.students.length, 'importing twice must not duplicate students');

    const invalid = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: { format: 'nope' }, confirm: true }, state.teacher.accessToken);
    assert.equal(invalid.status, 422);
  });

  await t.test('workspace backup includes membership-only students and no national-code secrets', async () => {
    // A student created by another teacher joins this workspace only through an
    // invitation: their legacy `students.workspace_id` still points elsewhere,
    // so the previous export missed them and their membership entirely.
    const nationalCode = validNationalCode(314159);
    // Every student needs a class, so the owning workspace gets one first.
    const otherClass = await api(ctx, 'POST', `/workspaces/${state.other.workspace.id}/classes`, { name: 'Other Class' }, state.other.accessToken);
    assert.equal(otherClass.status, 201, JSON.stringify(otherClass.body));
    state.otherClass = otherClass.body;
    const created = await api(ctx, 'POST', `/workspaces/${state.other.workspace.id}/students`, {
      fullName: 'Enrollment Only',
      classId: otherClass.body.id,
      nationalCode,
      password: 'Student123'
    }, state.other.accessToken);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const studentId = created.body.id;

    const invite = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/invites`, { classId: state.classA.id }, state.teacher.accessToken);
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    const login = await api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const redeemed = await api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, login.body.accessToken);
    assert.equal(redeemed.status, 201, JSON.stringify(redeemed.body));
    const pending = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/enrollments?status=pending`, undefined, state.teacher.accessToken);
    const request = pending.body.find((row: any) => row.studentId === studentId);
    assert.ok(request, 'the join request is visible to the teacher');
    const approved = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/enrollments/${request.id}/approve`, {}, state.teacher.accessToken);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    const exported = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
    assert.equal(exported.status, 200);
    // A server with a signing key exports format 3, whose signed manifest the
    // restore verifies before it writes anything.
    assert.equal(exported.body.version, 3);
    assert.equal(exported.body.manifest.format, 'cmec-backup-manifest');
    const row = exported.body.students.find((item: any) => item.id === studentId);
    assert.ok(row, 'a membership-only student is part of the backup');
    assert.equal(row.workspaceId, state.other.workspace.id, 'the global identity keeps its original owner');
    const membership = exported.body.enrollments.find((item: any) => item.studentId === studentId);
    assert.ok(membership, 'the membership is part of the backup');
    assert.equal(membership.status, 'active');
    assert.equal(membership.classId, state.classA.id);

    const raw = JSON.stringify(exported.body);
    assert.equal(raw.includes(nationalCode), false, 'the raw national code never appears in a backup');
    assert.equal(raw.includes('nationalCodeHmac'), false, 'the identity lookup value is not exported');
    assert.equal(raw.includes('nationalCodeEnc'), false, 'the national-code ciphertext is not exported');
    assert.equal(raw.includes('integration-national-code-encryption-key-2026'), false, 'no key material is exported');
    assert.equal(row.nationalCodeLast4, nationalCode.slice(-4), 'only the masked digits are kept');
  });

  await t.test('restoring a backup rebuilds memberships without duplicating global students', async () => {
    const target = await registerApprovedTeacher({
      name: 'Restore Target',
      email: uniqueEmail('restore'),
      password: 'Secret12345',
      workspaceName: 'Restore WS'
    });
    state.restoreTarget = target;

    // Fixture: the source workspace holds memberships in every supported state.
    const fixtures: any[] = [];
    for (const status of ['pending', 'rejected', 'removed']) {
      const student = await api(ctx, 'POST', `/workspaces/${state.other.workspace.id}/students`, {
        fullName: `Member ${status}`,
        classId: state.otherClass.id,
        username: uniqueUsername(status),
        password: 'Student123'
      }, state.other.accessToken);
      assert.equal(student.status, 201, JSON.stringify(student.body));
      await ctx.dataSource.query(
        'INSERT INTO student_enrollments (student_id, workspace_id, status, requested_at) VALUES ($1, $2, $3, now())',
        [student.body.id, state.workspaceId, status]
      );
      fixtures.push({ id: student.body.id, status });
    }

    const snapshot = `SELECT (SELECT count(*)::int FROM students) AS students,
            (SELECT count(*)::int FROM student_enrollments WHERE workspace_id = $1) AS source,
            (SELECT count(*)::int FROM student_enrollments WHERE workspace_id = $2) AS other,
            (SELECT count(*)::int FROM exam_attempts WHERE workspace_id = $1) AS attempts,
            (SELECT count(*)::int FROM exam_answers a JOIN exam_attempts t ON t.id = a.attempt_id WHERE t.workspace_id = $1) AS answers,
            (SELECT count(*)::int FROM grading_records g JOIN exam_attempts t ON t.id = g.attempt_id WHERE t.workspace_id = $1) AS grading,
            (SELECT count(*)::int FROM published_results r JOIN exam_attempts t ON t.id = r.attempt_id WHERE t.workspace_id = $1) AS results,
            (SELECT count(*)::int FROM workspace_games WHERE workspace_id = $1) AS games`;
    const params = [state.workspaceId, state.other.workspace.id];
    const exported = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
    const before = (await ctx.dataSource.query(snapshot, params))[0];

    const imported = await api(ctx, 'POST', `/workspaces/${target.workspace.id}/import`, { backup: exported.body, confirm: true }, target.accessToken);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.imported.enrollments, exported.body.enrollments.length, 'every membership is restored');

    const restored = await ctx.dataSource.query('SELECT student_id, status, class_id FROM student_enrollments WHERE workspace_id = $1', [target.workspace.id]);
    assert.equal(restored.length, exported.body.enrollments.length);
    // A restore into a second workspace can not write the source workspace's
    // class ids (they are primary keys that workspace still owns), so the
    // restored classes take fresh ids and every membership is moved onto them.
    // The link is therefore checked by the class the restore wrote — same name,
    // same grade, same workspace — never by the source id.
    const exportedClasses = new Map<string, any>((exported.body.classes as any[]).map((row: any) => [row.id, row]));
    const restoredClasses = await ctx.dataSource.query('SELECT id, name, grade FROM classes WHERE workspace_id = $1', [target.workspace.id]);
    const restoredClassByName = new Map<string, any>(restoredClasses.map((row: any) => [row.name, row] as [string, any]));
    const byStudent = new Map<string, any>(restored.map((row: any) => [row.student_id, row] as [string, any]));
    for (const source of exported.body.enrollments) {
      const row: any = byStudent.get(source.studentId);
      assert.ok(row, 'the membership of every exported student is restored');
      assert.equal(row.status, source.status, 'membership status is preserved');
      const exportedClass = source.classId ? exportedClasses.get(source.classId) : null;
      const restoredClass = exportedClass ? restoredClassByName.get(exportedClass.name) : null;
      assert.equal(row.class_id, restoredClass ? restoredClass.id : null, 'the class link is preserved');
      if (restoredClass) assert.equal(restoredClass.grade, exportedClass.grade, 'the restored class keeps its grade');
    }
    for (const fixture of fixtures) assert.equal(byStudent.get(fixture.id).status, fixture.status);

    const after = (await ctx.dataSource.query(snapshot, params))[0];
    assert.equal(after.students, before.students, 'a shared student is never duplicated');
    assert.equal(after.source, before.source, 'the source workspace keeps its memberships');
    assert.equal(after.other, before.other, 'another workspace keeps its memberships');
    for (const key of ['attempts', 'answers', 'grading', 'results', 'games']) {
      assert.equal(after[key], before[key], `${key} history is untouched by a restore`);
    }

    // The rows a restore had to re-key keep the id they were written with, so a
    // repeated restore of the same file writes nothing new: no duplicate class,
    // question or game is left behind in the destination workspace.
    const restoreCounts = `SELECT (SELECT count(*)::int FROM classes WHERE workspace_id = $1) AS classes,
            (SELECT count(*)::int FROM questions WHERE workspace_id = $1) AS questions,
            (SELECT count(*)::int FROM workspace_games WHERE workspace_id = $1) AS games`;
    const writtenOnce = (await ctx.dataSource.query(restoreCounts, [target.workspace.id]))[0];
    assert.equal(writtenOnce.classes, exported.body.classes.length, 'every class is restored once');
    assert.equal(writtenOnce.questions, exported.body.questions.length, 'every question is restored once');

    const again = await api(ctx, 'POST', `/workspaces/${target.workspace.id}/import`, { backup: exported.body, confirm: true }, target.accessToken);
    assert.equal(again.status, 201);
    assert.equal(again.body.imported.enrollments, 0, 'a second import adds no duplicate membership');
    assert.equal(again.body.imported.classes, 0, 'a second import adds no duplicate class');
    assert.equal(again.body.imported.questions, 0, 'a second import adds no duplicate question');
    const writtenTwice = (await ctx.dataSource.query(restoreCounts, [target.workspace.id]))[0];
    assert.deepEqual(writtenTwice, writtenOnce, 'a repeated restore duplicates nothing');
    const counts = await ctx.dataSource.query(
      'SELECT count(*)::int AS n, count(DISTINCT student_id)::int AS people FROM student_enrollments WHERE workspace_id = $1',
      [target.workspace.id]
    );
    assert.equal(counts[0].n, exported.body.enrollments.length);
    assert.equal(counts[0].people, exported.body.enrollments.length, 'one membership per student');
  });

  await t.test('old backups import without identity secrets and a failed import rolls back', async () => {
    const target = state.restoreTarget;
    const legacyStudentId = randomUUID();
    const legacy = {
      format: 'cmec-server-backup',
      version: 1,
      applicationVersion: '2.1.0',
      exportedAt: new Date().toISOString(),
      workspace: { id: target.workspace.id, name: 'Legacy' },
      classes: [],
      students: [{
        id: legacyStudentId,
        workspaceId: 'another-workspace',
        fullName: 'Legacy Student',
        status: 'active',
        nationalCodeHmac: 'a'.repeat(64),
        nationalCodeEnc: 'v1-legacy-ciphertext',
        nationalCodeLast4: '4321'
      }],
      questions: [],
      exams: [],
      assignments: [],
      attempts: [],
      games: [],
      answers: [],
      grading: [],
      results: []
    };
    const imported = await api(ctx, 'POST', `/workspaces/${target.workspace.id}/import`, { backup: legacy, confirm: true }, target.accessToken);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const [row] = await ctx.dataSource.query(
      'SELECT workspace_id, national_code_hmac, national_code_enc, national_code_last4 FROM students WHERE id = $1',
      [legacyStudentId]
    );
    assert.equal(row.workspace_id, target.workspace.id);
    assert.equal(row.national_code_hmac, null, 'an old backup cannot restore an identity lookup value');
    assert.equal(row.national_code_enc, null, 'an old backup cannot restore ciphertext');
    assert.equal(row.national_code_last4, '4321');

    // A file that fails halfway leaves nothing behind: the class inserted
    // before the broken membership must be rolled back with it.
    const classId = randomUUID();
    const broken = {
      ...legacy,
      version: 2,
      classes: [{ id: classId, name: 'Should Roll Back', status: 'active' }],
      students: [],
      enrollments: [{ id: randomUUID(), studentId: randomUUID(), status: 'active' }]
    };
    const failed = await api(ctx, 'POST', `/workspaces/${target.workspace.id}/import`, { backup: broken, confirm: true }, target.accessToken);
    assert.ok(failed.status >= 400, 'an inconsistent file is rejected');
    const [rolledBack] = await ctx.dataSource.query('SELECT count(*)::int AS n FROM classes WHERE id = $1', [classId]);
    assert.equal(rolledBack.n, 0, 'the transaction leaves no partial rows behind');

    // Import and export are manager-only: neither a student nor an outsider works.
    const exported = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
    const asStudent = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body, confirm: true }, state.studentToken);
    assert.equal(asStudent.status, 403);
    const asOutsider = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup: exported.body, confirm: true }, state.other.accessToken);
    assert.equal(asOutsider.status, 403);
    const exportAsStudent = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.studentToken);
    assert.equal(exportAsStudent.status, 403);
  });

  await t.test('audit log records sensitive operations', async () => {
    const audit = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/audit`, undefined, state.teacher.accessToken);
    assert.equal(audit.status, 200);
    const actions = audit.body.map((row: any) => row.action);
    assert.ok(actions.includes('exam.published'));
    assert.ok(actions.includes('result.released'));
    assert.ok(actions.includes('auth.student.login'));
  });

  await t.test('workspace profile, subjects and auto-grading rules persist', async () => {
    const patch = await api(ctx, 'PATCH', `/workspaces/${state.workspaceId}`, {
      schoolName: 'دبیرستان نمونه',
      teacherName: 'Teacher One',
      academicYear: '۱۴۰۵-۱۴۰۶',
      subjects: [{ name: 'ریاضی' }, { name: 'علوم' }, { name: 'ریاضی' }],
      grading: { persian: false, diacritics: false }
    }, state.teacher.accessToken);
    assert.equal(patch.status, 200);
    assert.equal(patch.body.settings.schoolName, 'دبیرستان نمونه');
    assert.equal(patch.body.settings.subjects.length, 2, 'duplicate subjects are collapsed');

    const fetched = await api(ctx, 'GET', `/workspaces/${state.workspaceId}`, undefined, state.teacher.accessToken);
    assert.equal(fetched.body.settings.academicYear, '۱۴۰۵-۱۴۰۶');
    assert.equal(fetched.body.settings.grading.persian, false);
    assert.equal(fetched.body.settings.grading.whitespace, true, 'unspecified rules keep their default');

    const other = await api(ctx, 'GET', `/workspaces/${state.other.workspace.id}`, undefined, state.other.accessToken);
    assert.equal((other.body.settings || {}).schoolName, undefined, 'settings never leak across workspaces');

    const inUse = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'short',
      text: 'پایتخت ایران؟',
      acceptedAnswers: ['تهران'],
      subject: 'ریاضی'
    }, state.teacher.accessToken);
    assert.equal(inUse.status, 201);
    const removal = await api(ctx, 'PATCH', `/workspaces/${state.workspaceId}`, { subjects: [{ name: 'علوم' }] }, state.teacher.accessToken);
    assert.equal(removal.status, 409, 'a subject used by the question bank cannot be removed');
  });

  await t.test('published exams inherit the workspace auto-grading rules', async () => {
    const question = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'short',
      text: 'قواعد تصحیح',
      acceptedAnswers: ['سلام']
    }, state.teacher.accessToken);
    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Grading Rules Exam',
      durationMinutes: 10,
      // One question, so it carries the whole 20-point total.
      questions: [{ questionId: question.body.id, points: 20 }]
    }, state.teacher.accessToken);
    const published = await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
    assert.equal(published.status, 201);
    const rows = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.body.id]);
    const grading = rows[0].published_snapshot.gradingSettings;
    assert.equal(grading.persian, false);
    assert.equal(grading.diacritics, false);
    assert.equal(grading.whitespace, true);
  });

  await t.test('educational-game metadata is stored per workspace', async () => {
    const created = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/games`, {
      title: 'مسابقه سریع',
      subject: 'ریاضی',
      grade: 'ششم',
      description: 'فراداده'
    }, state.teacher.accessToken);
    assert.equal(created.status, 201);
    const list = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/games`, undefined, state.teacher.accessToken);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].title, 'مسابقه سریع');
    const foreign = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/games`, undefined, state.other.accessToken);
    assert.equal(foreign.status, 403);
    const exported = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
    assert.equal(exported.body.games.length, 1, 'the backup carries game metadata');
    const removed = await api(ctx, 'DELETE', `/games/${created.body.id}`, undefined, state.teacher.accessToken);
    assert.equal(removed.status, 200);
    const after = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/games`, undefined, state.teacher.accessToken);
    assert.equal(after.body.length, 0);
  });

  await t.test('duplicating a question copies every option and the answer key', async () => {
    const source = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'mcq',
      text: 'کدام گزینه درست است؟',
      options: ['یک', 'دو', 'سه'],
      correct: 2,
      explanation: 'کلید'
    }, state.teacher.accessToken);
    const copy = await api(ctx, 'POST', `/questions/${source.body.id}/duplicate`, {}, state.teacher.accessToken);
    assert.equal(copy.status, 201);
    assert.notEqual(copy.body.id, source.body.id);
    assert.deepEqual(copy.body.options, ['یک', 'دو', 'سه']);
    assert.equal(copy.body.correct, 2);
    assert.equal(copy.body.explanation, 'کلید');
    const foreign = await api(ctx, 'POST', `/questions/${source.body.id}/duplicate`, {}, state.other.accessToken);
    assert.equal(foreign.status, 403);
  });

  await t.test('exam question order is saved and an exam can be duplicated', async () => {
    const first = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, { type: 'mcq', text: 'اول', options: ['a', 'b'], correct: 0 }, state.teacher.accessToken);
    const second = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, { type: 'mcq', text: 'دوم', options: ['a', 'b'], correct: 1 }, state.teacher.accessToken);
    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Order Exam',
      durationMinutes: 20,
      questions: [{ questionId: first.body.id, points: 1 }, { questionId: second.body.id, points: 2 }]
    }, state.teacher.accessToken);
    const reordered = await api(ctx, 'PATCH', `/exams/${exam.body.id}`, {
      questions: [{ questionId: second.body.id, points: 2 }, { questionId: first.body.id, points: 1 }]
    }, state.teacher.accessToken);
    assert.equal(reordered.status, 200);
    const reloaded = await api(ctx, 'GET', `/exams/${exam.body.id}`, undefined, state.teacher.accessToken);
    assert.equal(reloaded.body.questions[0].questionId, second.body.id);
    assert.equal(reloaded.body.questions[1].questionId, first.body.id);

    const copy = await api(ctx, 'POST', `/exams/${exam.body.id}/duplicate`, {}, state.teacher.accessToken);
    assert.equal(copy.status, 201);
    assert.equal(copy.body.status, 'draft');
    assert.match(copy.body.title, /کپی/);
    const copyFull = await api(ctx, 'GET', `/exams/${copy.body.id}`, undefined, state.teacher.accessToken);
    assert.equal(copyFull.body.questions[0].questionId, second.body.id, 'the copy keeps the saved order');
    assert.equal(copyFull.body.questions[0].points, 2);
  });

  await t.test('exam points are stored as an unconstrained numeric without rounding', async () => {
    const question = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'mcq',
      text: 'بارم اعشاری',
      options: ['a', 'b'],
      correct: 0
    }, state.teacher.accessToken);
    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Decimal Points Exam',
      durationMinutes: 20,
      questions: [{ questionId: question.body.id, points: 1.333 }]
    }, state.teacher.accessToken);
    assert.equal(exam.status, 201);
    assert.equal(exam.body.questions[0].points, 1.333, 'the exact decimal score round-trips through the API');

    const [column] = await ctx.dataSource.query(
      `SELECT data_type, numeric_precision, numeric_scale
         FROM information_schema.columns
        WHERE table_name = 'exam_questions' AND column_name = 'points'`
    );
    assert.equal(column.data_type, 'numeric', 'points is a numeric column, not binary floating point');
    assert.equal(column.numeric_precision, null, 'numeric has no precision limit');
    assert.equal(column.numeric_scale, null, 'numeric has no scale limit');

    const [stored] = await ctx.dataSource.query(
      `SELECT points::text AS points FROM exam_questions WHERE exam_id = $1`,
      [exam.body.id]
    );
    assert.equal(stored.points, '1.333', 'the database keeps every decimal digit');
  });

  await t.test('a perfect paper with quarter-mark scores earns the full exam total', async () => {
    // A three-decimal mark is still stored exactly (the previous test proves it
    // on a draft), but publishing requires every mark to be a whole quarter and
    // the marks to add up to exactly 20. 6.75 and 13.25 are still decimals, so
    // a mark that was rounded on its way into the snapshot or the grading record
    // would be caught here.
    const makeQuestion = async (text: string) =>
      (await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
        type: 'mcq',
        text,
        options: ['a', 'b'],
        correct: 0
      }, state.teacher.accessToken)).body;
    const first = await makeQuestion('اعشاری یک');
    const second = await makeQuestion('اعشاری دو');
    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Decimal Grading Exam',
      durationMinutes: 20,
      questions: [
        { questionId: first.id, points: 6.75 },
        { questionId: second.id, points: 13.25 }
      ]
    }, state.teacher.accessToken);
    assert.equal(exam.status, 201);
    const published = await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.snapshot.totalScore, 20, 'the published total is the exact sum of the marks');

    const assignment = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
      examId: exam.body.id,
      classId: state.classA.id
    }, state.teacher.accessToken);
    const start = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, state.studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const attemptId = start.body.attempt.id;
    for (const question of start.body.attempt.exam.questions) {
      const answer = await api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${question.id}`, { answer: 0 }, state.studentToken);
      assert.equal(answer.status, 200);
    }
    const submit = await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, state.studentToken);
    assert.equal(submit.status, 201, JSON.stringify(submit.body));

    const submission = await api(ctx, 'GET', `/submissions/${attemptId}`, undefined, state.teacher.accessToken);
    assert.equal(submission.body.total, 20, 'the grading total is the published exam total');
    assert.equal(submission.body.score, 20, 'a perfect paper earns every quarter of the mark');
    assert.deepEqual(
      submission.body.questions.map((question: any) => question.points),
      [6.75, 13.25],
      'the per-question score keeps its exact value'
    );
  });

  await t.test('the student assignment list only flags released results', async () => {
    const list = await api(ctx, 'GET', '/student/assignments', undefined, state.studentToken);
    const row = list.body.find((item: any) => item.assignmentId === state.assignment.id);
    assert.equal(row.released, true, 'the released result is visible to its owner');
    const other = await api(ctx, 'GET', '/student/assignments', undefined, state.studentBToken);
    assert.equal(other.body.length, 0, 'another student never sees this assignment');
  });

  await t.test('ordinary question images travel with the question into the student snapshot', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const dataUrl = 'data:image/png;base64,' + png.toString('base64');
    const created = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'mcq',
      text: 'شکل زیر چه رنگی است؟',
      options: ['قرمز', 'آبی'],
      correct: 0,
      assets: [
        { path: 'assets/red.png', mime: 'image/png', size: png.length, dataUrl },
        { path: 'assets/red-2.png', mime: 'image/png', size: png.length, dataUrl }
      ]
    }, state.teacher.accessToken);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const question = created.body;
    assert.equal(question.assets[0].dataUrl, dataUrl, 'the question image is stored with the question');

    // A bank list row reports the image count and never carries the bytes, so
    // the card can show "۱ تصویر" without downloading the inline data URL.
    const listed = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?page=1&pageSize=20&q=${encodeURIComponent('شکل زیر چه رنگی')}`,
      undefined,
      state.teacher.accessToken
    );
    const listedRow = listed.body.items.find((row: any) => row.id === question.id);
    assert.ok(listedRow, 'the imported question is on the first page');
    assert.equal(listedRow.assetCount, 2, 'a list row reports how many images the question carries');
    assert.equal(listedRow.assets, undefined, 'a list row never carries the inline images');
    const detail = await api(ctx, 'GET', `/questions/${question.id}`, undefined, state.teacher.accessToken);
    assert.equal(detail.body.assets.length, 2, 'the detail route still returns the images themselves');

    const exam = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
      title: 'Image Exam',
      durationMinutes: 10,
      // 20 is the only publishable total: the image travels with a valid exam.
      questions: [{ questionId: question.id, points: 20 }]
    }, state.teacher.accessToken);
    await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken);
    const assignment = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/assignments`, {
      examId: exam.body.id,
      classId: state.classA.id
    }, state.teacher.accessToken);
    const start = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, state.studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    assert.equal(start.body.attempt.exam.questions[0].assets[0].dataUrl, dataUrl, 'the student snapshot carries the image');

    // The teacher's preview reads the same published snapshot; it must hand the
    // images to the builder preview instead of a text-only projection.
    const preview = await api(ctx, 'GET', `/exams/${exam.body.id}/preview`, undefined, state.teacher.accessToken);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.exam.questions[0].assets[0].dataUrl, dataUrl, 'the preview carries the question image');
    assert.equal(preview.body.keys[0].assets.length, 2, 'the preview answer key keeps every image');

    // A genuine PNG (valid signature) padded past the per-image budget: it is
    // not stored, but the response says so instead of dropping it silently.
    const padded = Buffer.concat([png, Buffer.alloc(300 * 1024, 0x20)]);
    const oversized = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'essay',
      text: 'تصویر بزرگ',
      assets: [{ path: 'assets/big.png', mime: 'image/png', size: padded.length, dataUrl: 'data:image/png;base64,' + padded.toString('base64') }]
    }, state.teacher.accessToken);
    assert.equal(oversized.status, 201);
    assert.equal(oversized.body.assets, undefined, 'an oversized image is not stored');
    assert.equal(oversized.body.warnings[0].code, 'ASSET_TOO_LARGE', 'the teacher is told the image did not travel');
    assert.equal(oversized.body.warnings[0].path, 'assets/big.png');
  });

  await t.test('an image whose bytes contradict its declared type is rejected', async () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const res = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'essay',
      text: 'تصویر جعلی',
      assets: [
        {
          path: 'assets/fake.png',
          mime: 'image/png',
          size: jpegBytes.length,
          dataUrl: 'data:image/png;base64,' + jpegBytes.toString('base64')
        }
      ]
    }, state.teacher.accessToken);
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(res.body.error.message, /هم‌خوان نیست/);
  });

  await t.test('a removed member loses access and the owner cannot be removed', async () => {
    const invitee = await registerApprovedTeacher({
      name: 'Invited Teacher',
      email: uniqueEmail('invitee'),
      password: 'Secret12345',
      workspaceName: 'Invitee Workspace'
    });
    const invite = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/members`, {
      email: invitee.user.email,
      role: 'teacher'
    }, state.teacher.accessToken);
    assert.equal(invite.status, 201, JSON.stringify(invite.body));

    const before = await api(ctx, 'GET', `/workspaces/${state.workspaceId}`, undefined, invitee.accessToken);
    assert.equal(before.status, 200, 'the invited member can read the workspace');

    const removed = await api(ctx, 'DELETE', `/workspaces/${state.workspaceId}/members/${invite.body.id}`, undefined, state.teacher.accessToken);
    assert.equal(removed.status, 200);

    const after = await api(ctx, 'GET', `/workspaces/${state.workspaceId}`, undefined, invitee.accessToken);
    assert.equal(after.status, 403, 'the removed member loses access immediately');
    const ownList = await api(ctx, 'GET', '/workspaces', undefined, invitee.accessToken);
    assert.equal(ownList.body.some((row: any) => row.id === state.workspaceId), false, 'the workspace disappears from their list');

    const members = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/members`, undefined, state.teacher.accessToken);
    const owner = members.body.find((row: any) => row.role === 'owner');
    assert.ok(owner);
    const ownerRemoval = await api(ctx, 'DELETE', `/workspaces/${state.workspaceId}/members/${owner.id}`, undefined, state.teacher.accessToken);
    assert.equal(ownerRemoval.status, 409, 'the owner can never be removed');

    const foreign = await api(ctx, 'DELETE', `/workspaces/${state.workspaceId}/members/${invite.body.id}`, undefined, state.other.accessToken);
    assert.equal(foreign.status, 403, 'a teacher from another workspace cannot remove members');

    const reinvite = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/members`, {
      email: invitee.user.email,
      role: 'teacher'
    }, state.teacher.accessToken);
    assert.equal(reinvite.status, 201, 'a removed member can be invited again');
    const restored = await api(ctx, 'GET', `/workspaces/${state.workspaceId}`, undefined, invitee.accessToken);
    assert.equal(restored.status, 200, 're-inviting restores access');
  });

  await t.test('restoring a backup can not carry a forged CMQ content approval', async () => {
    // A `needs_review` question whose only reason is the extractor's own
    // uncertainty is approvable but not approved: it may join an exam only
    // because the server recorded the teacher's explicit approval for exactly
    // this content. A workspace backup is editable JSON, so that record must be
    // signed over the question row and the content fingerprint — otherwise a
    // forged one would make the question exam-ready without any teacher review.
    const text = 'کدام گزینه دربارهٔ تأییدیه درست است؟';
    const draft = {
      type: 'mcq',
      text,
      options: ['تأییدیه امضاشده', 'تأییدیه جعلی'],
      correct: 0,
      // The mandatory package fields are required before any approval, and they
      // are not what this test is about: it pins the signature, not completeness.
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل اول',
      points: 1,
      cmq: {
        sourceFile: 'approval.pdf',
        questionId: 'q-approval',
        originalType: 'single_choice',
        page: 1,
        provenance: 'inferred'
      }
    };
    const uploaded = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/cmq-source-documents`,
      { fileName: 'approval.pdf', dataBase64: textPdf(`${text} تأییدیه امضاشده تأییدیه جعلی`).toString('base64') },
      state.teacher.accessToken
    );
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    const review = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/cmq-reviews`,
      { sourceFile: 'approval.pdf', sourceDocumentId: uploaded.body.document.id },
      state.teacher.accessToken
    );
    assert.equal(review.status, 201, JSON.stringify(review.body));
    const reviewId = review.body.review.id as string;
    const approved = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey: 'q-approval', question: draft },
      state.teacher.accessToken
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions/import`, {
      reviewId,
      questions: [{ draftKey: 'q-approval', question: draft }]
    }, state.teacher.accessToken);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const questionId = imported.body.questions[0].id as string;

    const stored = async (id: string) => {
      const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [id]);
      return rows[0] ? rows[0].payload : null;
    };
    const dropQuestion = (id: string) => ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [id]);
    const restore = (backup: any) =>
      api(ctx, 'POST', `/workspaces/${state.workspaceId}/import`, { backup, confirm: true }, state.teacher.accessToken);
    const attach = (id: string) =>
      api(ctx, 'POST', `/workspaces/${state.workspaceId}/exams`, {
        title: 'M1 approval gate',
        durationMinutes: 10,
        questions: [{ questionId: id, points: 20 }]
      }, state.teacher.accessToken);
    const approvalEvents = async () =>
      (await ctx.dataSource.query(
        "SELECT metadata FROM audit_events WHERE workspace_id = $1 AND action = 'cmq.question_source_approval_restored'",
        [state.workspaceId]
      )) as Array<{ metadata: any }>;
    // Earlier tests in this suite restore their own backups, so the audit trail
    // is compared against what this test found rather than against zero.
    const auditBaseline = (await approvalEvents()).length;

    // The imported row carries a signed approval for exactly this content.
    const fresh = await stored(questionId);
    assert.equal(fresh.cmq.sourceEvidence.verdict, 'needs_review', 'the document left the answer to the teacher');
    assert.match(fresh.cmq.sourceEvidence.approval.signature, /^[a-f0-9]{64}$/, 'the server signed the approval');
    assert.equal(fresh.cmq.sourceEvidence.approval.by, state.teacher.user.id);
    assert.equal((await approvalEvents()).length, auditBaseline, 'an import is not a restore');

    const exported = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/export`, undefined, state.teacher.accessToken);
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    // A minimal backup holding only this question, so the restore counters and
    // the audit trail describe exactly this row and nothing else in the bank.
    const exportedRow = exported.body.questions.find((item: any) => item.id === questionId);
    assert.ok(exportedRow, 'the question is part of the backup');
    assert.ok(exportedRow.payload.cmq.sourceEvidence.approval, 'the export carries the approval');
    const backup = { format: 'cmec-server-backup', version: 2, questions: [JSON.parse(JSON.stringify(exportedRow))] };
    const backupRow = (file: any) => file.questions[0];

    // ---- forged approvals are refused, and the database says so ----------
    const unsigned = JSON.parse(JSON.stringify(backup));
    delete backupRow(unsigned).payload.cmq.sourceEvidence.approval.signature;
    await dropQuestion(questionId);
    const unsignedRestore = await restore(unsigned);
    assert.equal(unsignedRestore.status, 201, JSON.stringify(unsignedRestore.body));
    assert.equal(unsignedRestore.body.imported.approvalsDropped, 1, 'an unsigned approval is dropped');
    assert.equal(unsignedRestore.body.imported.approvalsRestored, 0);
    assert.equal((await stored(questionId)).cmq.sourceEvidence.approval, null, 'the database holds no approval');
    assert.equal((await attach(questionId)).status, 422, 'a restored but unapproved question stays out of exams');

    const wrongSignature = JSON.parse(JSON.stringify(backup));
    backupRow(wrongSignature).payload.cmq.sourceEvidence.approval.signature = 'f'.repeat(64);
    await dropQuestion(questionId);
    const wrongRestore = await restore(wrongSignature);
    assert.equal(wrongRestore.body.imported.approvalsDropped, 1, 'an invalid signature is dropped');
    assert.equal((await stored(questionId)).cmq.sourceEvidence.approval, null);
    assert.equal((await attach(questionId)).status, 422);

    // The fingerprint is inside the signature, so editing it breaks the proof.
    const tampered = JSON.parse(JSON.stringify(backup));
    const tamperedFingerprint = 'd'.repeat(64);
    backupRow(tampered).payload.cmq.sourceEvidence.contentFingerprint = tamperedFingerprint;
    backupRow(tampered).payload.cmq.sourceEvidence.approval.contentFingerprint = tamperedFingerprint;
    await dropQuestion(questionId);
    const tamperedRestore = await restore(tampered);
    assert.equal(tamperedRestore.body.imported.approvalsDropped, 1, 'a hand-edited fingerprint is dropped');
    assert.equal((await stored(questionId)).cmq.sourceEvidence.approval, null);
    assert.equal((await attach(questionId)).status, 422);

    // A signed approval can not be moved onto another question row.
    const movedId = randomUUID();
    const moved = JSON.parse(JSON.stringify(backup));
    backupRow(moved).id = movedId;
    const movedRestore = await restore(moved);
    assert.equal(movedRestore.status, 201, JSON.stringify(movedRestore.body));
    assert.equal(movedRestore.body.imported.approvalsDropped, 1, 'a signature is bound to its own question row');
    assert.equal((await stored(movedId)).cmq.sourceEvidence.approval, null);
    assert.equal((await attach(movedId)).status, 422);
    await dropQuestion(movedId);

    // A backup with no approval restores the question as approvable only.
    const bare = JSON.parse(JSON.stringify(backup));
    delete backupRow(bare).payload.cmq.sourceEvidence.approval;
    await dropQuestion(questionId);
    const bareRestore = await restore(bare);
    assert.equal(bareRestore.status, 201, JSON.stringify(bareRestore.body));
    assert.equal(bareRestore.body.imported.approvalsRestored, 0);
    assert.equal(bareRestore.body.imported.approvalsDropped, 0);
    const bareStored = await stored(questionId);
    assert.equal(bareStored.cmq.sourceEvidence.approval, null);
    assert.equal(bareStored.cmq.sourceEvidence.verdict, 'needs_review', 'the evidence survives; only the approval does not');
    assert.equal((await attach(questionId)).status, 422, 'being approvable is not being approved');

    // No forged restore produced an approval event in the audit trail.
    assert.equal((await approvalEvents()).length, auditBaseline, 'a forged approval writes no audit event');

    // ---- a genuine approval restores, is audited, and works --------------
    await dropQuestion(questionId);
    const genuineRestore = await restore(backup);
    assert.equal(genuineRestore.status, 201, JSON.stringify(genuineRestore.body));
    assert.equal(genuineRestore.body.imported.approvalsRestored, 1, 'a signed approval is restored');
    assert.equal(genuineRestore.body.imported.approvalsDropped, 0);
    const genuine = await stored(questionId);
    assert.equal(genuine.cmq.sourceEvidence.approval.by, state.teacher.user.id);
    const events = await approvalEvents();
    assert.equal(events.length, auditBaseline + 1, 'the restored approval is audited exactly once');
    const restoredEvent = events[events.length - 1];
    assert.equal(restoredEvent.metadata.approvedBy, state.teacher.user.id);
    assert.equal(restoredEvent.metadata.contentFingerprint, genuine.cmq.sourceEvidence.contentFingerprint);
    const exam = await attach(questionId);
    assert.equal(exam.status, 201, JSON.stringify(exam.body));

    // Re-importing the same backup changes nothing and records nothing.
    const repeat = await restore(backup);
    assert.equal(repeat.status, 201, JSON.stringify(repeat.body));
    assert.equal((await approvalEvents()).length, auditBaseline + 1, 'an idempotent re-import records no second event');

    await ctx.dataSource.query('DELETE FROM exam_questions WHERE exam_id = $1', [exam.body.id]);
    await ctx.dataSource.query('DELETE FROM exams WHERE id = $1', [exam.body.id]);
  });

  await t.test('question bank: metadata, points and combined filters', async () => {
    const created = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/questions`, {
      type: 'short',
      text: 'کسرهای هم‌مخرج',
      subject: 'ریاضی',
      grade: 'ششم',
      chapter: 'کسر',
      topic: 'جمع',
      difficulty: 'دشوار',
      points: 2.5,
      tags: ['کسر', 'جمع'],
      acceptedAnswers: ['۵']
    }, state.teacher.accessToken);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.points, 2.5);
    assert.deepEqual(created.body.tags, ['کسر', 'جمع']);
    assert.equal(created.body.publishStatus, 'private');
    state.bankQuestion = created.body;

    const filtered = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?subject=${encodeURIComponent('ریاضی')}&grade=${encodeURIComponent('ششم')}&difficulty=${encodeURIComponent('دشوار')}&type=short&tag=${encodeURIComponent('جمع')}&q=${encodeURIComponent('کسر')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.length, 1);
    assert.equal(filtered.body[0].id, created.body.id);

    const none = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?tag=${encodeURIComponent('برچسب-ناموجود')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(none.body.length, 0);
  });

  await t.test('question bank: publishing exposes a sanitized shared question', async () => {
    const published = await api(ctx, 'POST', `/questions/${state.bankQuestion.id}/publish`, {}, state.teacher.accessToken);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.publishStatus, 'published');

    const shared = await api(
      ctx,
      'GET',
      `/questions/shared?workspaceId=${state.other.workspace.id}`,
      undefined,
      state.other.accessToken
    );
    assert.equal(shared.status, 200);
    const row = shared.body.find((item: any) => item.id === state.bankQuestion.id);
    assert.ok(row, 'another workspace sees the published question');
    assert.equal(row.text, 'کسرهای هم‌مخرج');
    assert.equal(row.points, 2.5);
    assert.equal(row.workspaceId, undefined, 'the owning workspace id never leaks');
    assert.equal(row.createdBy, undefined, 'the author id never leaks');
    assert.equal(row.imported, false);

    const personal = await api(ctx, 'GET', `/workspaces/${state.other.workspace.id}/questions`, undefined, state.other.accessToken);
    assert.equal(personal.body.some((item: any) => item.id === state.bankQuestion.id), false, 'sharing does not copy into another workspace');
  });

  await t.test('question bank: a shared question imports as a private copy', async () => {
    const imported = await api(
      ctx,
      'POST',
      `/workspaces/${state.other.workspace.id}/questions/from-shared/${state.bankQuestion.id}`,
      {},
      state.other.accessToken
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.alreadyImported, false);
    assert.equal(imported.body.workspaceId, state.other.workspace.id);
    assert.equal(imported.body.sourceQuestionId, state.bankQuestion.id);
    assert.equal(imported.body.publishStatus, 'private');
    assert.equal(imported.body.points, 2.5);
    assert.deepEqual(imported.body.acceptedAnswers, ['۵']);
    state.importedQuestion = imported.body;

    const again = await api(
      ctx,
      'POST',
      `/workspaces/${state.other.workspace.id}/questions/from-shared/${state.bankQuestion.id}`,
      {},
      state.other.accessToken
    );
    assert.equal(again.body.alreadyImported, true);
    assert.equal(again.body.id, imported.body.id, 'importing twice never duplicates the copy');

    const shared = await api(
      ctx,
      'GET',
      `/questions/shared?workspaceId=${state.other.workspace.id}`,
      undefined,
      state.other.accessToken
    );
    const row = shared.body.find((item: any) => item.id === state.bankQuestion.id);
    assert.equal(row.imported, true);
  });

  await t.test('question bank: a personal copy is independent of the shared source', async () => {
    await api(ctx, 'PATCH', `/questions/${state.importedQuestion.id}`, { text: 'نسخه ویرایش‌شده' }, state.other.accessToken);
    const source = await api(ctx, 'GET', `/questions/shared/${state.bankQuestion.id}`, undefined, state.other.accessToken);
    assert.equal(source.body.text, 'کسرهای هم‌مخرج');

    const removed = await api(ctx, 'DELETE', `/questions/${state.importedQuestion.id}`, undefined, state.other.accessToken);
    assert.equal(removed.status, 200);
    const stillThere = await api(ctx, 'GET', `/questions/shared/${state.bankQuestion.id}`, undefined, state.other.accessToken);
    assert.equal(stillThere.status, 200, 'deleting the copy leaves the shared source intact');
  });

  await t.test('question bank: another workspace cannot edit, delete or publish the question', async () => {
    const patch = await api(ctx, 'PATCH', `/questions/${state.bankQuestion.id}`, { text: 'hijack' }, state.other.accessToken);
    assert.equal(patch.status, 403);
    const del = await api(ctx, 'DELETE', `/questions/${state.bankQuestion.id}`, undefined, state.other.accessToken);
    assert.equal(del.status, 403);
    const publish = await api(ctx, 'POST', `/questions/${state.bankQuestion.id}/publish`, {}, state.other.accessToken);
    assert.equal(publish.status, 403);
  });

  await t.test('question bank: unpublishing withdraws the shared question', async () => {
    const unpub = await api(ctx, 'POST', `/questions/${state.bankQuestion.id}/unpublish`, {}, state.teacher.accessToken);
    assert.equal(unpub.body.publishStatus, 'private');
    const shared = await api(
      ctx,
      'GET',
      `/questions/shared?workspaceId=${state.other.workspace.id}`,
      undefined,
      state.other.accessToken
    );
    assert.equal(shared.body.some((item: any) => item.id === state.bankQuestion.id), false);
    await api(ctx, 'POST', `/questions/${state.bankQuestion.id}/publish`, {}, state.teacher.accessToken);
  });

  await t.test('question bank: reports are recorded once and teachers cannot moderate', async () => {
    const report = await api(
      ctx,
      'POST',
      `/questions/${state.bankQuestion.id}/report`,
      { reason: 'wrong_answer', note: 'کلید اشتباه است' },
      state.other.accessToken
    );
    assert.equal(report.status, 201, JSON.stringify(report.body));
    assert.equal(report.body.alreadyReported, false);
    assert.equal(report.body.reportCount, 1);

    const again = await api(ctx, 'POST', `/questions/${state.bankQuestion.id}/report`, { reason: 'other' }, state.other.accessToken);
    assert.equal(again.body.alreadyReported, true);
    assert.equal(again.body.reportCount, 1, 'a repeated report does not inflate the count');

    const queue = await api(ctx, 'GET', '/questions/reports', undefined, state.other.accessToken);
    assert.equal(queue.status, 403, 'a non-admin teacher cannot open the review queue');
    const moderate = await api(ctx, 'POST', `/questions/${state.bankQuestion.id}/moderate`, { action: 'reject' }, state.other.accessToken);
    assert.equal(moderate.status, 403);
  });

  await t.test('question bank: a platform admin can reject and restore shared content', async () => {
    const grant = await api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.superAdmin.password, scope: 'question.moderate' },
      state.superToken
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    const headers = { 'x-admin-reauth': grant.body.token };
    {
      const queue = await api(ctx, 'GET', '/questions/reports', undefined, state.superToken);
      assert.equal(queue.status, 200, JSON.stringify(queue.body));
      assert.ok(queue.body.some((row: any) => row.questionId === state.bankQuestion.id));

      // The legacy queue is not a way around the scoped confirmation: without
      // a fresh password grant the decision is refused, exactly like the
      // moderation centre.
      const unconfirmed = await api(
        ctx,
        'POST',
        `/questions/${state.bankQuestion.id}/moderate`,
        { action: 'reject', reason: 'نامناسب' },
        state.superToken
      );
      assert.equal(unconfirmed.status, 403, 'moderation needs the scoped re-authentication');

      const reasonless = await api(
        ctx,
        'POST',
        `/questions/${state.bankQuestion.id}/moderate`,
        { action: 'reject' },
        state.superToken,
        headers
      );
      assert.equal(reasonless.status, 422, 'a moderation decision must state its reason');

      const rejected = await api(
        ctx,
        'POST',
        `/questions/${state.bankQuestion.id}/moderate`,
        { action: 'reject', reason: 'نامناسب' },
        state.superToken,
        headers
      );
      assert.equal(rejected.status, 201);
      assert.equal(rejected.body.publishStatus, 'rejected');
      const hidden = await api(
        ctx,
        'GET',
        `/questions/shared?workspaceId=${state.workspaceId}`,
        undefined,
        state.teacher.accessToken
      );
      assert.equal(hidden.body.some((item: any) => item.id === state.bankQuestion.id), false, 'rejected content leaves the shared bank');

      const restored = await api(
        ctx,
        'POST',
        `/questions/${state.bankQuestion.id}/moderate`,
        { action: 'restore', reason: 'بازبینی دوباره و تأیید' },
        state.superToken,
        headers
      );
      assert.equal(restored.body.publishStatus, 'published');
      const visible = await api(
        ctx,
        'GET',
        `/questions/shared?workspaceId=${state.workspaceId}`,
        undefined,
        state.teacher.accessToken
      );
      assert.ok(visible.body.some((item: any) => item.id === state.bankQuestion.id));
    }
  });

  await t.test('taxonomy: catalog, dependent lists and topic dedupe', async () => {
    const catalog = await api(ctx, 'GET', '/taxonomy', undefined, state.teacher.accessToken);
    assert.equal(catalog.status, 200);
    assert.ok(catalog.body.grades.some((row: any) => row.name === 'ششم'));
    assert.ok(catalog.body.gradeSubjects.some((row: any) => row.grade === 'ششم' && row.subject === 'ریاضی'));
    assert.ok(catalog.body.chapters.some((row: any) => row.subject === 'ریاضی' && row.grade === 'ششم'));
    assert.ok(catalog.body.questionTypes.length >= 8, 'the project question types are all exposed');
    assert.ok(catalog.body.difficulties.includes('دشوار'));
    assert.equal(catalog.body.grades.some((row: any) => row.name === 'رياضي'), false, 'standard names are canonical');

    assert.equal((await api(ctx, 'GET', '/taxonomy', undefined, state.studentToken)).status, 403, 'students never read the teacher catalog');
    assert.equal((await api(ctx, 'POST', '/taxonomy/topics', { name: 'تست' }, state.studentToken)).status, 403);
    assert.equal(
      (await api(ctx, 'POST', '/taxonomy/grades', { name: 'پیش‌دانشگاهی' }, state.teacher.accessToken)).status,
      403,
      'a normal teacher cannot change the global lists'
    );

    // Topics are global and the test database survives between runs, so every run
    // registers its own names: a fixed name would already exist on the next run
    // and `created` would be false for reasons that have nothing to do with dedupe.
    const run = Date.now().toString(36);
    const first = await api(
      ctx,
      'POST',
      '/taxonomy/topics',
      { name: `  تفريق اعداد مرکب ${run} `, subject: 'رياضي' },
      state.teacher.accessToken
    );
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.created, true);
    const second = await api(
      ctx,
      'POST',
      '/taxonomy/topics',
      { name: `تفریق اعداد مرکب ${run}`, subject: 'ریاضی' },
      state.teacher.accessToken
    );
    assert.equal(second.body.created, false, 'spacing and Arabic-letter variants reuse the topic');
    assert.equal(second.body.topic.id, first.body.topic.id);
    const distinct = await api(
      ctx,
      'POST',
      '/taxonomy/topics',
      { name: `تفریق اعداد اعشاری ${run}`, subject: 'ریاضی' },
      state.teacher.accessToken
    );
    assert.equal(distinct.body.created, true, 'a genuinely different topic is never merged');
  });

  await t.test('question bank: server-side pagination, tolerant search and safe access', async () => {
    const created: any[] = [];
    for (let index = 0; index < 3; index += 1) {
      const res = await api(
        ctx,
        'POST',
        `/workspaces/${state.workspaceId}/questions`,
        {
          type: 'mcq',
          text: `صفحه‌بندی ${index}`,
          options: ['الف', 'ب'],
          correct: 0,
          grade: 'ششم',
          subject: 'رياضي',
          chapter: 'کسرها',
          topic: 'تفريق اعداد مرکب',
          difficulty: 'آسان'
        },
        state.teacher.accessToken
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      created.push(res.body);
    }
    // The legacy spellings were canonicalized against the catalog.
    assert.equal(created[0].grade, 'ششم');
    assert.equal(created[0].subject, 'ریاضی');
    assert.equal(created[0].assetCount, 0, 'a question without images reports zero, never undefined');

    const page1 = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?page=1&pageSize=2&grade=${encodeURIComponent('ششم')}&subject=${encodeURIComponent('ریاضی')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(page1.status, 200);
    assert.equal(page1.body.items.length, 2, 'a page never returns more than pageSize rows');
    assert.equal(page1.body.page, 1);
    assert.ok(page1.body.total >= 3);
    assert.equal(page1.body.totalPages, Math.ceil(page1.body.total / 2));

    const page2 = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?page=2&pageSize=2&grade=${encodeURIComponent('ششم')}&subject=${encodeURIComponent('ریاضی')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(page2.body.page, 2);
    assert.ok(page2.body.items.length >= 1);
    assert.notEqual(page1.body.items[0].id, page2.body.items[0].id, 'pages never repeat a row');

    const search = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?page=1&pageSize=20&q=${encodeURIComponent('صفحه بندي')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.ok(search.body.items.length >= 3, 'Arabic yeh and ZWNJ still match the Persian text');

    const topicFilter = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?page=1&pageSize=20&subject=${encodeURIComponent('ریاضی')}&topic=${encodeURIComponent('تفریق اعداد مرکب')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.ok(topicFilter.body.items.length >= 3, 'classification filters use the normalized key');

    const sharedPage = await api(
      ctx,
      'GET',
      `/questions/shared?workspaceId=${state.other.workspace.id}&page=1&pageSize=1`,
      undefined,
      state.other.accessToken
    );
    assert.equal(sharedPage.status, 200);
    assert.equal(sharedPage.body.items.length <= 1, true);
    assert.equal(typeof sharedPage.body.total, 'number');
    assert.equal(sharedPage.body.items[0].workspaceId, undefined, 'shared pages never leak the owner');

    assert.equal(
      (await api(ctx, 'GET', `/workspaces/${state.workspaceId}/questions?page=1`, undefined, state.other.accessToken)).status,
      403,
      'another workspace cannot read the personal bank'
    );
    assert.equal(
      (
        await api(
          ctx,
          'POST',
          `/workspaces/${state.workspaceId}/questions/lookup`,
          { ids: [state.bankQuestion.id] },
          state.other.accessToken
        )
      ).status,
      403,
      'another workspace cannot look questions up by id'
    );

    for (const row of created) {
      await api(ctx, 'DELETE', `/questions/${row.id}`, undefined, state.teacher.accessToken);
    }
  });

  await t.test('taxonomy: a platform admin can extend the global catalog', async () => {
    const suffix = Date.now().toString(36);
    const gradeName = 'پیش‌دانشگاهی ' + suffix;
    const subjectName = 'زمین‌شناسی ' + suffix;
    const chapterName = 'ساختار زمین ' + suffix;
    {
      const grade = await api(
        ctx,
        'POST',
        '/taxonomy/grades',
        { name: gradeName, level: 'متوسطه دوم' },
        state.superToken
      );
      assert.equal(grade.status, 201, JSON.stringify(grade.body));
      const subject = await api(
        ctx,
        'POST',
        '/taxonomy/subjects',
        { name: subjectName, gradeIds: [grade.body.id] },
        state.superToken
      );
      assert.equal(subject.status, 201, JSON.stringify(subject.body));
      const chapter = await api(
        ctx,
        'POST',
        '/taxonomy/chapters',
        { subjectId: subject.body.id, gradeId: grade.body.id, name: chapterName },
        state.superToken
      );
      assert.equal(chapter.status, 201, JSON.stringify(chapter.body));
      const duplicate = await api(
        ctx,
        'POST',
        '/taxonomy/chapters',
        { subjectId: subject.body.id, gradeId: grade.body.id, name: ' ' + chapterName + ' ' },
        state.superToken
      );
      assert.equal(duplicate.status, 409, 'a spacing variant is not a new chapter');

      const catalog = await api(ctx, 'GET', '/taxonomy', undefined, state.superToken);
      assert.ok(catalog.body.grades.some((row: any) => row.name === gradeName));
      assert.ok(catalog.body.gradeSubjects.some((row: any) => row.grade === gradeName && row.subject === subjectName));
      assert.ok(catalog.body.chapters.some((row: any) => row.subject === subjectName && row.name === chapterName));
    }
    {
      await ctx.dataSource.query('DELETE FROM taxonomy_chapters WHERE name = $1', [chapterName]);
      await ctx.dataSource.query('DELETE FROM taxonomy_subjects WHERE name = $1', [subjectName]);
      await ctx.dataSource.query('DELETE FROM taxonomy_grades WHERE name = $1', [gradeName]);
    }
  });

  await t.test('exam metadata carries the grade and subject used by the picker', async () => {
    const exam = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/exams`,
      { title: 'آزمون دسته‌بندی', grade: 'ششم', subject: 'ریاضی', questions: [] },
      state.teacher.accessToken
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    assert.equal(exam.body.grade, 'ششم');
    assert.equal(exam.body.subject, 'ریاضی');
    const removed = await api(ctx, 'DELETE', `/exams/${exam.body.id}`, undefined, state.teacher.accessToken);
    assert.equal(removed.status, 200);
  });

  await t.test('malformed ids are rejected as not found instead of a server error', async () => {
    const exam = await api(ctx, 'GET', '/exams/not-a-uuid', undefined, state.teacher.accessToken);
    assert.equal(exam.status, 404);
    assert.equal(exam.body.error.code, 'NOT_FOUND');

    const question = await api(ctx, 'PATCH', '/questions/not-a-uuid', { text: 'x' }, state.teacher.accessToken);
    assert.equal(question.status, 404);
    assert.equal(question.body.error.code, 'NOT_FOUND');
  });


  // ------------------------------------------------------- educational games

  await t.test('games: create, search, edit, duplicate, publish and share', async () => {
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/games`,
      {
        type: 'mcq',
        title: 'بازی جمع اعداد',
        description: 'تمرین جمع پایه ششم',
        grade: 'ششم',
        subject: 'ریاضی',
        chapter: 'فصل اول',
        topic: 'جمع',
        difficulty: 'آسان',
        instructions: 'پاسخ درست را انتخاب کنید.',
        estimatedMinutes: 5,
        settings: { timeLimitSeconds: 600, maxAttempts: 2, allowReplay: true, showScore: true },
        content: { stages: [{ prompt: '۲ + ۲ چند است؟', options: ['۳', '۴', '۵'], correctIndex: 1, points: 4 }] }
      },
      state.teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.status, 'draft');
    assert.equal(created.body.visibility, 'private');
    assert.equal(created.body.stageCount, 1);
    assert.equal(created.body.totalPoints, 4);
    assert.equal(created.body.content.stages[0].id, 'stg_1');
    assert.equal(created.body.isOwner, true);
    state.game = created.body;

    const invalid = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/games`, { type: 'mcq', title: 'ناقص' }, state.teacher.accessToken);
    assert.equal(invalid.status, 422, 'a game without stages is rejected');

    const search = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/games?scope=mine&search=${encodeURIComponent('جمع')}&type=mcq&grade=${encodeURIComponent('ششم')}&difficulty=${encodeURIComponent('آسان')}`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(search.status, 200);
    assert.equal(search.body.length, 1);
    assert.equal(search.body[0].id, state.game.id);

    const missed = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/games?search=zzz-nothing`, undefined, state.teacher.accessToken);
    assert.deepEqual(missed.body, []);

    const updated = await api(
      ctx,
      'PATCH',
      `/games/${state.game.id}`,
      { title: 'بازی جمع اعداد (ویرایش)', content: { stages: [{ prompt: '۳ + ۱ چند است؟', options: ['۳', '۴'], correctIndex: 1, points: 5 }] } },
      state.teacher.accessToken
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.title, 'بازی جمع اعداد (ویرایش)');
    assert.equal(updated.body.version, 2, 'a content change bumps the version');
    assert.equal(updated.body.totalPoints, 5);
    assert.equal(updated.body.status, 'draft');

    const duplicated = await api(ctx, 'POST', `/workspaces/${state.workspaceId}/games/${state.game.id}/duplicate`, {}, state.teacher.accessToken);
    assert.equal(duplicated.status, 201);
    assert.notEqual(duplicated.body.id, state.game.id);
    assert.equal(duplicated.body.status, 'draft');
    assert.match(duplicated.body.title, /کپی/);
    state.gameCopy = duplicated.body;

    const published = await api(ctx, 'POST', `/games/${state.game.id}/publish`, {}, state.teacher.accessToken);
    assert.equal(published.status, 200);
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.publishedVersion, 2);

    const shared = await api(ctx, 'POST', `/games/${state.game.id}/share`, { shared: true }, state.teacher.accessToken);
    assert.equal(shared.status, 200);
    assert.equal(shared.body.visibility, 'shared');

    const archived = await api(ctx, 'DELETE', `/games/${state.gameCopy.id}`, undefined, state.teacher.accessToken);
    assert.equal(archived.status, 200);
    assert.equal(archived.body.status, 'archived');

    const draftCannotShare = await api(ctx, 'POST', `/games/${state.gameCopy.id}/share`, { shared: true }, state.teacher.accessToken);
    assert.equal(draftCannotShare.status, 422);
  });

  await t.test('games: workspace isolation and the shared bank', async () => {
    const otherWorkspaceId = state.other.workspace.id;
    const peek = await api(ctx, 'GET', `/workspaces/${otherWorkspaceId}/games?scope=shared`, undefined, state.other.accessToken);
    assert.equal(peek.status, 200);
    assert.ok(peek.body.some((row: any) => row.id === state.game.id), 'a shared published game is visible to another workspace');
    assert.equal(peek.body[0].isOwner, false);

    const edit = await api(ctx, 'PATCH', `/games/${state.game.id}`, { title: 'دستکاری' }, state.other.accessToken);
    assert.equal(edit.status, 403, 'a shared game can never be edited by another teacher');

    const privateList = await api(ctx, 'GET', `/workspaces/${otherWorkspaceId}/games?scope=mine`, undefined, state.other.accessToken);
    assert.deepEqual(privateList.body, []);

    const peekPrivate = await api(ctx, 'GET', `/games/${state.gameCopy.id}`, undefined, state.other.accessToken);
    assert.equal(peekPrivate.status, 403, 'a private game of another workspace is invisible');

    // The other teacher can assign the shared game to their own class.
    const otherClass = await api(ctx, 'POST', `/workspaces/${otherWorkspaceId}/classes`, { name: 'کلاس دو' }, state.other.accessToken);
    assert.equal(otherClass.status, 201);
    const otherAssign = await api(
      ctx,
      'POST',
      `/workspaces/${otherWorkspaceId}/game-assignments`,
      { gameId: state.game.id, classIds: [otherClass.body.id] },
      state.other.accessToken
    );
    assert.equal(otherAssign.status, 201, JSON.stringify(otherAssign.body));
    assert.equal(otherAssign.body.workspaceId, otherWorkspaceId);
    assert.equal(otherAssign.body.gameVersion, 2, 'the assignment freezes the published version');

    const crossClass = await api(
      ctx,
      'POST',
      `/workspaces/${otherWorkspaceId}/game-assignments`,
      { gameId: state.game.id, classIds: [state.classA.id] },
      state.other.accessToken
    );
    assert.equal(crossClass.status, 422, 'a class from another workspace is refused');

    const unauthenticated = await api(ctx, 'GET', '/student/games');
    assert.equal(unauthenticated.status, 401);
  });

  await t.test('games: assignment, gameplay, server grading and immutable snapshots', async () => {
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-assignments`,
      {
        gameId: state.game.id,
        classIds: [state.classA.id],
        maxAttempts: 2,
        allowReplay: true,
        timeLimitSeconds: 900,
        instructions: 'یک بار پاسخ دهید.'
      },
      state.teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.status, 'active');
    assert.equal(created.body.maxAttempts, 2);
    assert.equal(created.body.totalPoints, 5);
    state.gameAssignment = created.body;

    const draftAssign = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-assignments`,
      { gameId: state.gameCopy.id, classIds: [state.classA.id] },
      state.teacher.accessToken
    );
    assert.equal(draftAssign.status, 422, 'a draft game cannot be assigned');

    const studentList = await api(ctx, 'GET', '/student/games', undefined, state.studentToken);
    assert.equal(studentList.status, 200);
    const row = studentList.body.find((item: any) => item.assignmentId === state.gameAssignment.id);
    assert.ok(row, 'the assigned game is visible to the student');
    assert.equal(row.canStart, true);
    assert.equal(row.stageCount, 1);

    const instructions = await api(ctx, 'GET', `/student/games/${state.gameAssignment.id}`, undefined, state.studentToken);
    assert.equal(instructions.status, 200);
    assert.equal(instructions.body.instructions, 'یک بار پاسخ دهید.');

    const started = await api(ctx, 'POST', `/student/games/${state.gameAssignment.id}/start`, {}, state.studentToken);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.resumed, false);
    assert.equal(started.body.attempt.attemptNumber, 1);
    const attemptOne = started.body.attempt;
    state.gameAttemptOne = attemptOne;
    const serialized = JSON.stringify(attemptOne.game);
    assert.equal(serialized.includes('correctIndex'), false, 'the answer key is never sent to the student');
    assert.equal(serialized.includes('"answer"'), false);

    const saved = await api(
      ctx,
      'PUT',
      `/student/game-attempts/${attemptOne.id}/progress`,
      { answers: { stg_1: 1 } },
      state.studentToken
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.body.answers.stg_1, 1);

    const badAnswer = await api(
      ctx,
      'PUT',
      `/student/game-attempts/${attemptOne.id}/progress`,
      { answers: { stg_1: 99 } },
      state.studentToken
    );
    assert.equal(badAnswer.status, 422, 'an out-of-range option is rejected server-side');

    const finished = await api(
      ctx,
      'POST',
      `/student/game-attempts/${attemptOne.id}/finish`,
      { token: 'finish-token-1', score: 999, correct: true },
      state.studentToken
    );
    assert.equal(finished.status, 201, JSON.stringify(finished.body));
    assert.equal(finished.body.duplicate, false);
    assert.equal(finished.body.result.score, 5, 'the server ignores a client-supplied score');
    assert.equal(finished.body.result.maxScore, 5);
    assert.equal(finished.body.result.correctCount, 1);

    const duplicate = await api(
      ctx,
      'POST',
      `/student/game-attempts/${attemptOne.id}/finish`,
      { token: 'finish-token-1' },
      state.studentToken
    );
    assert.equal(duplicate.status, 201);
    assert.equal(duplicate.body.duplicate, true, 'finalization is idempotent');
    assert.equal(duplicate.body.result.score, 5);

    const ownResult = await api(ctx, 'GET', `/student/game-attempts/${attemptOne.id}/result`, undefined, state.studentToken);
    assert.equal(ownResult.status, 200);
    assert.equal(ownResult.body.completed, true);
    assert.equal(ownResult.body.score, 5);
    assert.equal(ownResult.body.stages[0].prompt.length > 0, true);

    // Editing the source game now must not change the frozen assignment.
    const edited = await api(
      ctx,
      'PATCH',
      `/games/${state.game.id}`,
      { content: { stages: [{ prompt: '۳ + ۱ چند است؟', options: ['۳', '۴'], correctIndex: 0, points: 5 }] } },
      state.teacher.accessToken
    );
    assert.equal(edited.status, 200);
    assert.equal(edited.body.version, 3);

    const second = await api(ctx, 'POST', `/student/games/${state.gameAssignment.id}/start`, {}, state.studentToken);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.attempt.attemptNumber, 2);
    await api(ctx, 'PUT', `/student/game-attempts/${second.body.attempt.id}/progress`, { answers: { stg_1: 0 } }, state.studentToken);
    const secondFinish = await api(ctx, 'POST', `/student/game-attempts/${second.body.attempt.id}/finish`, { token: 'finish-token-2' }, state.studentToken);
    assert.equal(secondFinish.status, 201);
    assert.equal(secondFinish.body.result.score, 0, 'grading still uses the assignment snapshot, not the edited game');

    const detail = await api(ctx, 'GET', `/game-attempts/${attemptOne.id}/result`, undefined, state.teacher.accessToken);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.score, 5);
    assert.equal(detail.body.stages[0].correctAnswer, '۴');
    assert.equal(detail.body.stages[0].correct, true);

    const report = await api(ctx, 'GET', `/game-assignments/${state.gameAssignment.id}/report`, undefined, state.teacher.accessToken);
    assert.equal(report.status, 200);
    assert.ok(report.body.summary.assigned >= 1);
    assert.equal(report.body.summary.started, 1);
    assert.equal(report.body.summary.completed, 1);
    assert.equal(report.body.summary.attemptCount, 2);
    assert.equal(report.body.summary.averageScore, 0);
    assert.equal(report.body.summary.stagePerformance[0].rate, 50);
    assert.equal(report.body.assignment.assignedCount >= 1, true);
    const mine = report.body.students.find((item: any) => item.studentId === state.student.id);
    assert.ok(mine, 'the student appears in the report');
    assert.equal(mine.attempts, 2);
    assert.equal(mine.latestScore, 0);
    assert.equal(mine.bestScore, 5);
    assert.equal(mine.history.length, 2);

    const fourth = await api(ctx, 'POST', `/student/games/${state.gameAssignment.id}/start`, {}, state.studentToken);
    assert.equal(fourth.status, 409, 'the attempt cap is enforced');

    const filtered = await api(
      ctx,
      'GET',
      `/game-assignments/${state.gameAssignment.id}/report?status=completed&sort=score_desc`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(filtered.status, 200);
    assert.ok(filtered.body.students.every((item: any) => item.status === 'completed'));
  });

  await t.test('games: students and teachers cannot read each other’s data', async () => {
    const studentBLogin = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.studentB.nationalCode,
      password: state.studentB.password
    });
    assert.equal(studentBLogin.status, 201);
    const studentBToken = studentBLogin.body.accessToken;

    const list = await api(ctx, 'GET', '/student/games', undefined, studentBToken);
    assert.equal(list.status, 200);
    assert.equal(
      list.body.some((item: any) => item.assignmentId === state.gameAssignment.id),
      false,
      'a game assigned to another class is not visible'
    );

    const start = await api(ctx, 'POST', `/student/games/${state.gameAssignment.id}/start`, {}, studentBToken);
    assert.equal(start.status, 403, 'a student outside the assigned class cannot start');

    const idor = await api(ctx, 'GET', `/student/game-attempts/${state.gameAttemptOne.id}`, undefined, studentBToken);
    assert.equal(idor.status, 403, 'another student’s attempt is inaccessible');

    const idorResult = await api(ctx, 'GET', `/student/game-attempts/${state.gameAttemptOne.id}/result`, undefined, studentBToken);
    assert.equal(idorResult.status, 403);

    const teacherPeek = await api(ctx, 'GET', `/game-assignments/${state.gameAssignment.id}/report`, undefined, state.other.accessToken);
    assert.equal(teacherPeek.status, 403, 'another workspace cannot read the report');

    const teacherAttempt = await api(ctx, 'GET', `/game-attempts/${state.gameAttemptOne.id}/result`, undefined, state.other.accessToken);
    assert.equal(teacherAttempt.status, 403);

    const studentAsTeacher = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/games`, undefined, state.studentToken);
    assert.equal(studentAsTeacher.status, 403, 'a student session cannot use the teacher bank');

    const malformed = await api(ctx, 'GET', '/games/not-a-uuid', undefined, state.teacher.accessToken);
    assert.equal(malformed.status, 404);
  });

  await t.test('games: workspace overview counts real records', async () => {
    const overview = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/game-reports`, undefined, state.teacher.accessToken);
    assert.equal(overview.status, 200);
    assert.equal(overview.body.games.total >= 2, true);
    assert.equal(overview.body.games.published >= 1, true);
    assert.equal(overview.body.attempts.completed, 2);
    assert.equal(overview.body.participation.started >= 1, true);
    assert.ok(overview.body.recentAssignments.some((row: any) => row.id === state.gameAssignment.id));
  });

  // ------------------------------------------------------ uploaded HTML5 games

  await t.test('html5 games: upload, validate, publish, assign, play and report', async () => {
    const bridgeGame = [
      '<!doctype html><html dir="rtl"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<title>بازی نمونه</title></head><body>',
      '<script>',
      'var p = new URLSearchParams(location.search);',
      'window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_completed",',
      '  nonce: p.get("nonce"), attemptId: p.get("attemptId"), payload: { score: 8, maxScore: 10 } }, "*");',
      '</script></body></html>'
    ].join('\n');
    const zip = buildZip([entry('index.html', bridgeGame), entry('assets/app.js', 'console.log("ok");', { method: 8 })]);

    const uploaded = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=self_reported`,
      zip,
      'application/zip',
      state.teacher.accessToken,
      { 'x-file-name': encodeURIComponent('sample-game.zip') }
    );
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.validation.ok, true);
    assert.equal(uploaded.body.validation.entryPath, 'index.html');
    assert.equal(uploaded.body.fileCount, 2);
    state.html5Package = uploaded.body;

    // A standalone HTML file is a valid package too. It has no ZIP entry list,
    // so the stored size must come from the uploaded bytes (regression: it was
    // "undefined" and the bigint insert failed with a misleading 404).
    const singleHtml = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=self_reported`,
      Buffer.from(bridgeGame, 'utf8'),
      'text/html',
      state.teacher.accessToken,
      { 'x-file-name': encodeURIComponent('standalone-game.html') }
    );
    assert.equal(singleHtml.status, 201, JSON.stringify(singleHtml.body));
    assert.equal(singleHtml.body.kind, 'html');
    assert.equal(singleHtml.body.fileCount, 1);
    assert.equal(singleHtml.body.sizeBytes, Buffer.byteLength(bridgeGame));
    assert.equal(singleHtml.body.validation.ok, true);

    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/games`,
      {
        type: 'html5',
        packageId: uploaded.body.id,
        resultMode: 'self_reported',
        title: 'بازی HTML5 نمونه',
        subject: 'ریاضی',
        grade: 'هفتم',
        instructions: 'تا پایان بازی کنید.'
      },
      state.teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.format, 'html5');
    assert.equal(created.body.resultMode, 'self_reported');
    assert.equal(created.body.typeLabel.length > 0, true);
    state.html5Game = created.body;

    const published = await api(ctx, 'POST', `/games/${created.body.id}/publish`, {}, state.teacher.accessToken);
    assert.equal(published.status, 200);

    // The sandboxed iframe reads files through a capability token in the path.
    const preview = await api(ctx, 'POST', `/games/${created.body.id}/preview-token`, {}, state.teacher.accessToken);
    assert.equal(preview.status, 200);
    assert.ok(preview.body.contentUrl.indexOf('/api/v1/game-content/') === 0);
    const origin = ctx.base.replace(/\/api\/v1$/, '');
    const entryResponse = await fetch(origin + preview.body.contentUrl);
    assert.equal(entryResponse.status, 200);
    assert.match(entryResponse.headers.get('content-type') || '', /text\/html/);
    assert.match(entryResponse.headers.get('content-security-policy') || '', /sandbox/);
    const token = preview.body.contentUrl.split('/game-content/')[1].split('/')[0];
    const assetResponse = await fetch(origin + '/api/v1/game-content/' + token + '/assets/app.js');
    assert.equal(assetResponse.status, 200);
    assert.match(assetResponse.headers.get('content-type') || '', /javascript/);
    const traversal = await fetch(origin + '/api/v1/game-content/' + token + '/%2E%2E%2Fpackage.json');
    assert.equal(traversal.status, 404, 'path traversal is rejected by the content route');
    const noToken = await fetch(origin + '/api/v1/game-content/not-a-token/index.html');
    assert.equal(noToken.status, 404);

    const assignment = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-assignments`,
      { gameId: created.body.id, classIds: [state.classA.id], maxAttempts: 1 },
      state.teacher.accessToken
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
    assert.equal(assignment.body.format, 'html5');
    assert.equal(assignment.body.resultMode, 'self_reported');

    const list = await api(ctx, 'GET', '/student/games', undefined, state.studentToken);
    const row = list.body.find((item: any) => item.assignmentId === assignment.body.id);
    assert.ok(row);
    assert.equal(row.format, 'html5');
    assert.equal(row.resultMode, 'self_reported');

    const started = await api(ctx, 'POST', `/student/games/${assignment.body.id}/start`, {}, state.studentToken);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attempt = started.body.attempt;
    assert.ok(attempt.html5 && attempt.html5.nonce, 'the attempt carries a bridge nonce');
    assert.ok(attempt.html5.contentUrl, 'the attempt carries a content URL');

    const wrongNonce = await api(
      ctx,
      'POST',
      `/student/game-attempts/${attempt.id}/result`,
      { type: 'game_completed', nonce: 'forged-nonce', score: 10, maxScore: 10 },
      state.studentToken
    );
    assert.equal(wrongNonce.status, 403, 'a forged bridge message is rejected');

    const completed = await api(
      ctx,
      'POST',
      `/student/game-attempts/${attempt.id}/result`,
      { type: 'game_completed', nonce: attempt.html5.nonce, score: 12, maxScore: 10, summary: 'پایان بازی' },
      state.studentToken
    );
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.result.score, 10, 'a self-reported score is clamped to maxScore');
    assert.equal(completed.body.result.selfReported, true);

    const duplicate = await api(
      ctx,
      'POST',
      `/student/game-attempts/${attempt.id}/result`,
      { type: 'game_completed', nonce: attempt.html5.nonce, score: 1, maxScore: 10 },
      state.studentToken
    );
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true, 'completion is idempotent');

    const own = await api(ctx, 'GET', `/student/game-attempts/${attempt.id}/result`, undefined, state.studentToken);
    assert.equal(own.body.showScore, true);
    assert.equal(own.body.selfReported, true);

    const report = await api(ctx, 'GET', `/game-assignments/${assignment.body.id}/report`, undefined, state.teacher.accessToken);
    assert.equal(report.status, 200);
    assert.equal(report.body.format, 'html5');
    assert.equal(report.body.resultMode, 'self_reported');
    assert.equal(report.body.scoreless, false);
    assert.equal(report.body.summary.averageScore, 10);
    assert.equal(report.body.participation.completed, 1);
    state.html5Assignment = assignment.body;

    // A scoreless game: completion is recorded, no score is invented.
    const plainHtml = '<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>بازی بدون امتیاز</h1></body></html>';
    const plainZip = buildZip([entry('index.html', plainHtml)]);
    const plainUpload = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=none`,
      plainZip,
      'application/zip',
      state.teacher.accessToken,
      { 'x-file-name': encodeURIComponent('plain-game.zip') }
    );
    assert.equal(plainUpload.status, 201, JSON.stringify(plainUpload.body));
    assert.equal(plainUpload.body.validation.ok, true, 'a scoreless game may omit the bridge (with a warning)');

    const plainGame = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/games`,
      { type: 'html5', packageId: plainUpload.body.id, resultMode: 'none', title: 'بازی بدون امتیاز' },
      state.teacher.accessToken
    );
    assert.equal(plainGame.status, 201);
    await api(ctx, 'POST', `/games/${plainGame.body.id}/publish`, {}, state.teacher.accessToken);
    const plainAssignment = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-assignments`,
      { gameId: plainGame.body.id, classIds: [state.classA.id] },
      state.teacher.accessToken
    );
    assert.equal(plainAssignment.status, 201);
    const plainStart = await api(ctx, 'POST', `/student/games/${plainAssignment.body.id}/start`, {}, state.studentToken);
    assert.equal(plainStart.status, 201);
    const plainFinish = await api(
      ctx,
      'POST',
      `/student/game-attempts/${plainStart.body.attempt.id}/finish`,
      {},
      state.studentToken
    );
    assert.equal(plainFinish.status, 201, JSON.stringify(plainFinish.body));
    assert.equal(plainFinish.body.result.showScore, false);
    const plainReport = await api(ctx, 'GET', `/game-assignments/${plainAssignment.body.id}/report`, undefined, state.teacher.accessToken);
    assert.equal(plainReport.body.scoreless, true);
    assert.equal(plainReport.body.summary.averageScore, null, 'a scoreless game never reports a fake average');
    assert.equal(plainReport.body.summary.completed, 1);

    // Hostile packages are rejected before anything is stored.
    const hostile = buildZip([entry('index.html', '<html></html>'), entry('../escape.html', '<html></html>')]);
    const rejected = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=none`,
      hostile,
      'application/zip',
      state.teacher.accessToken,
      { 'x-file-name': 'hostile.zip' }
    );
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error.details.report.status, 'failed');
    assert.ok(rejected.body.error.details.report.checks.some((check: any) => check.id === 'unsafe_paths' && check.status === 'failed'));

    const disguised = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=none`,
      Buffer.from('<html></html>'),
      'application/zip',
      state.teacher.accessToken,
      { 'x-file-name': 'not-a-zip.zip' }
    );
    assert.equal(disguised.status, 422, 'the extension and the magic bytes must agree');

    // Authorization: another workspace cannot upload here, a student cannot upload at all.
    const foreign = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=none`,
      plainZip,
      'application/zip',
      state.other.accessToken,
      { 'x-file-name': 'plain-game.zip' }
    );
    assert.equal(foreign.status, 403);
    const asStudent = await apiRaw(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/game-packages?resultMode=none`,
      plainZip,
      'application/zip',
      state.studentToken,
      { 'x-file-name': 'plain-game.zip' }
    );
    assert.equal(asStudent.status, 403);
  });

  await t.test('cors: the HTML5 upload preflight allows X-File-Name without widening origins', async () => {
    const allowedOrigin = config.appOrigin.split(',')[0].trim();
    const preflight = await fetch(`${ctx.base}/workspaces/${state.workspaceId}/game-packages?resultMode=none`, {
      method: 'OPTIONS',
      headers: {
        origin: allowedOrigin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-file-name,authorization,x-csrf-token'
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    const allowedHeaders = (preflight.headers.get('access-control-allow-headers') || '')
      .toLowerCase()
      .split(',')
      .map((value) => value.trim());
    for (const header of ['content-type', 'authorization', 'x-csrf-token', 'x-file-name']) {
      assert.ok(allowedHeaders.includes(header), `preflight must allow ${header}`);
    }

    const foreign = await fetch(`${ctx.base}/workspaces/${state.workspaceId}/game-packages?resultMode=none`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-file-name'
      }
    });
    assert.equal(foreign.headers.get('access-control-allow-origin'), null, 'an unlisted origin gets no CORS grant');
  });

  await t.test('html5 games: expired content tokens are removed, active ones are kept', async () => {
    const packages = ctx.app.get(GamePackagesService);
    const cleanup = ctx.app.get(GameContentTokenCleanup);
    const origin = ctx.base.replace(/\/api\/v1$/, '');

    const expired = await packages.issueToken({ packageId: state.html5Package.id, minutes: -5 });
    const active = await packages.issueToken({ packageId: state.html5Package.id, minutes: 30 });

    const served = await fetch(origin + packages.contentUrl(active.token, 'index.html'));
    assert.equal(served.status, 200);

    const outcome = await cleanup.runOnce();
    assert.equal(outcome.failed, false);
    assert.equal(outcome.skipped, false);
    assert.equal(outcome.deleted >= 1, true, 'the expired token is removed');

    const rows = await ctx.dataSource.query(
      'SELECT token FROM game_content_tokens WHERE token = ANY($1::varchar[])',
      [[expired.token, active.token]]
    );
    assert.deepEqual(
      rows.map((row: any) => row.token),
      [active.token],
      'only the expired token is deleted'
    );

    const stillServed = await fetch(origin + packages.contentUrl(active.token, 'index.html'));
    assert.equal(stillServed.status, 200, 'the active token still serves its package');
    const files = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM game_package_files WHERE package_id = $1',
      [state.html5Package.id]
    );
    assert.equal(files[0].n, state.html5Package.fileCount, 'package files are never touched');
  });

  // ---------------------------------------------------------------- AI gateway

  await t.test('AI routes require an authenticated teacher', async () => {
    const anon = await api(ctx, 'POST', '/ai/generate', { feature: 'test.auth', prompt: 'hi' });
    assert.equal(anon.status, 401);
    assert.equal((await api(ctx, 'GET', '/ai/status')).status, 401);

    const student = await api(ctx, 'POST', '/ai/generate', { feature: 'test.auth', prompt: 'hi' }, state.studentToken);
    assert.equal(student.status, 403);
    assert.equal(student.body.error.code, 'FORBIDDEN');
    assert.equal((await api(ctx, 'GET', '/ai/usage', undefined, state.studentToken)).status, 403);
  });

  await t.test('AI status reports the configured provider and only the caller quota', async () => {
    const res = await api(ctx, 'GET', '/ai/status', undefined, state.teacher.accessToken);
    assert.equal(res.status, 200);
    assert.equal(res.body.configured, true);
    assert.equal(res.body.provider, 'mock');
    assert.equal(res.body.model, 'mock-model-1');
    assert.equal(res.body.quota.limit, 50);
    assert.equal(res.body.quota.used, 0);
    assert.equal(res.body.quota.remaining, 50);
    assert.equal(JSON.stringify(res.body).includes(AI_TEST_KEY), false, 'no credential reaches the client');
  });

  await t.test('AI generation passes through the gateway and records teacher usage', async () => {
    // Identity and quota come from the session only: a body that tries to set
    // them is refused before the handler runs.
    const refused = await api(
      ctx,
      'POST',
      '/ai/generate',
      {
        feature: 'test.generate',
        prompt: 'سلام',
        userId: state.sneaky.user.id,
        teacherId: state.sneaky.user.id,
        quota: 999999,
        dailyLimit: 999999
      },
      state.teacher.accessToken
    );
    assert.equal(refused.status, 400, 'client-supplied identity fields are rejected');

    const res = await api(
      ctx,
      'POST',
      '/ai/generate',
      { feature: 'test.generate', prompt: 'سلام' },
      state.teacher.accessToken
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.provider, 'mock');
    assert.equal(res.body.model, 'mock-model-1');
    assert.match(res.body.text, /^\[mock-ai\]/);
    assert.ok(res.body.usage.totalTokens > 0);
    assert.equal(res.body.quota.used, 1);
    assert.equal(JSON.stringify(res.body).includes(AI_TEST_KEY), false);

    const stored = await ctx.dataSource.query(
      'SELECT user_id, feature, provider, model, status FROM ai_usage_events ORDER BY created_at DESC LIMIT 1'
    );
    assert.equal(stored[0].user_id, state.teacher.user.id, 'the session identity wins over the body');
    assert.equal(stored[0].feature, 'test.generate');
    assert.equal(stored[0].status, 'succeeded');

    const usage = await api(ctx, 'GET', '/ai/usage', undefined, state.teacher.accessToken);
    assert.equal(usage.status, 200);
    assert.equal(usage.body.events.length, 1);
    assert.equal(usage.body.events[0].status, 'succeeded');
    assert.equal(JSON.stringify(usage.body).includes('سلام'), false, 'prompts are never stored or returned');
  });

  await t.test('AI usage is isolated per teacher', async () => {
    const otherUsage = await api(ctx, 'GET', '/ai/usage', undefined, state.sneaky.accessToken);
    assert.equal(otherUsage.status, 200);
    assert.equal(otherUsage.body.events.length, 0);
    assert.equal(otherUsage.body.quota.used, 0);

    const generated = await api(
      ctx,
      'POST',
      '/ai/generate',
      { feature: 'test.other', prompt: 'hello' },
      state.sneaky.accessToken
    );
    assert.equal(generated.status, 201);

    const mine = await api(ctx, 'GET', '/ai/usage', undefined, state.teacher.accessToken);
    assert.equal(mine.body.events.length, 1, 'another teacher cannot add to this ledger');
    assert.equal(mine.body.quota.used, 1);
  });

  await t.test('AI supports structured JSON output', async () => {
    const res = await api(
      ctx,
      'POST',
      '/ai/generate',
      { feature: 'test.json', prompt: 'x', json: true },
      state.teacher.accessToken
    );
    assert.equal(res.status, 201);
    assert.equal(res.body.json.mock, true);
  });

  await t.test('the AI provider is switched by server configuration, not by the client', async () => {
    const previous = process.env.AI_PROVIDER;
    process.env.AI_PROVIDER = 'not-a-configured-provider';
    try {
      const off = await api(
        ctx,
        'POST',
        '/ai/generate',
        { feature: 'test.switch', prompt: 'x' },
        state.teacher.accessToken
      );
      assert.equal(off.status, 503);
      assert.equal(off.body.error.code, 'AI_NOT_CONFIGURED');
      assert.equal(JSON.stringify(off.body).includes(AI_TEST_KEY), false);
      const status = await api(ctx, 'GET', '/ai/status', undefined, state.teacher.accessToken);
      assert.equal(status.body.configured, false);
    } finally {
      process.env.AI_PROVIDER = previous;
    }
    const back = await api(ctx, 'POST', '/ai/generate', { feature: 'test.switch', prompt: 'x' }, state.teacher.accessToken);
    assert.equal(back.status, 201);
  });

  await t.test('teacher quota is enforced before the provider is called', async () => {
    const userId = state.teacher.user.id;
    const before = await api(ctx, 'GET', '/ai/status', undefined, state.teacher.accessToken);
    const used = before.body.quota.used;
    await ctx.dataSource.query(
      `INSERT INTO ai_teacher_limits (user_id, daily_limit) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET daily_limit = $2`,
      [userId, used]
    );
    try {
      const rejected = await api(
        ctx,
        'POST',
        '/ai/generate',
        { feature: 'test.quota', prompt: 'x' },
        state.teacher.accessToken
      );
      assert.equal(rejected.status, 429);
      assert.equal(rejected.body.error.code, 'AI_TEACHER_QUOTA_EXHAUSTED');

      const usage = await api(ctx, 'GET', '/ai/usage', undefined, state.teacher.accessToken);
      assert.equal(usage.body.events[0].status, 'rejected');
      assert.equal(usage.body.events[0].errorCode, 'AI_TEACHER_QUOTA_EXHAUSTED');
      assert.equal(usage.body.quota.used, used, 'a rejected request consumes no quota');
    } finally {
      await ctx.dataSource.query('DELETE FROM ai_teacher_limits WHERE user_id = $1', [userId]);
    }
  });

  await t.test('concurrent requests cannot bypass the daily quota', async () => {
    const registered = await registerApprovedTeacher({
      name: 'AI Concurrency',
      email: uniqueEmail('ai-concurrent'),
      password: 'Secret12345',
      workspaceName: 'AI Concurrency Workspace'
    });
    const token = registered.accessToken;
    const userId = registered.user.id;
    await ctx.dataSource.query('INSERT INTO ai_teacher_limits (user_id, daily_limit) VALUES ($1, 1)', [userId]);

    const [first, second] = await Promise.all([
      api(ctx, 'POST', '/ai/generate', { feature: 'test.concurrent', prompt: 'one' }, token),
      api(ctx, 'POST', '/ai/generate', { feature: 'test.concurrent', prompt: 'two' }, token)
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 429], JSON.stringify([first.body, second.body]));

    const counter = await ctx.dataSource.query('SELECT used FROM ai_usage_counters WHERE user_id = $1', [userId]);
    assert.equal(counter[0].used, 1, 'only one concurrent request takes the last slot');
  });

  await t.test('a platform admin can override a teacher limit; teachers cannot', async () => {
    const path = `/admin/ai/quotas/${state.teacher.user.id}/limit`;
    const forbidden = await api(ctx, 'PUT', path, { dailyLimit: 5 }, state.teacher.accessToken);
    assert.equal(forbidden.status, 403);

    const grant = await api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.superAdmin.password, scope: 'ai.quota' },
      state.superToken
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    const headers = { 'x-admin-reauth': grant.body.token };

    const set = await api(ctx, 'PUT', path, { dailyLimit: 5, reason: 'افزایش آزمایشی سهمیه' }, state.superToken, headers);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.newLimit, 5);
    const status = await api(ctx, 'GET', '/ai/status', undefined, state.teacher.accessToken);
    assert.equal(status.body.quota.limit, 5);

    const cleared = await api(
      ctx,
      'PUT',
      path,
      { dailyLimit: null, reason: 'بازگردانی سهمیهٔ پیش‌فرض' },
      state.superToken,
      headers
    );
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    const restored = await api(ctx, 'GET', '/ai/status', undefined, state.teacher.accessToken);
    assert.equal(restored.body.quota.limit, 50);
  });

  await t.test('oversized AI payloads are rejected before parsing', async () => {
    const res = await api(
      ctx,
      'POST',
      '/ai/generate',
      { feature: 'test.payload', prompt: 'x'.repeat(70_000) },
      state.teacher.accessToken
    );
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');
  });

  await t.test('AI requests are rate limited per teacher', async () => {
    const registered = await registerApprovedTeacher({
      name: 'AI Burst',
      email: uniqueEmail('ai-burst'),
      password: 'Secret12345',
      workspaceName: 'AI Burst Workspace'
    });
    const token = registered.accessToken;
    const counts: Record<string, number> = {};
    for (let i = 0; i < 31; i += 1) {
      const res = await api(ctx, 'POST', '/ai/generate', { feature: 'test.burst', prompt: 'x' }, token);
      const key = `${res.status}:${res.body?.error?.code || 'ok'}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    assert.equal(
      Object.keys(counts).includes('429:RATE_LIMITED'),
      true,
      'the per-teacher burst limiter engages: ' + JSON.stringify(counts)
    );
  });

  // ------------------------------------------------------- AI quota refunds

  // One teacher serves every refund and payload check below: registration is
  // rate limited per IP and these assertions do not need separate accounts.
  const refundTeacher = await registerApprovedTeacher({
    name: 'AI Refund',
    email: uniqueEmail('ai-refund'),
    password: 'Secret12345',
    workspaceName: 'AI Refund Workspace'
  });
  const refundToken = refundTeacher.accessToken;
  const refundUserId = refundTeacher.user.id;

  await t.test('a provider failure keeps the ledger row and refunds the reserved quota', async () => {
    const registry = ctx.app.get(AiProviderRegistry);
    registry.register(new FailingProvider());
    const previousProvider = process.env.AI_PROVIDER;
    process.env.AI_PROVIDER = 'test-fail';

    const token = refundToken;

    try {
      const failed = await api(
        ctx,
        'POST',
        '/ai/generate',
        { feature: 'test.refund', prompt: 'fail:AI_TIMEOUT' },
        token
      );
      assert.equal(failed.status, 504);
      assert.equal(failed.body.error.code, 'AI_TIMEOUT');

      const status = await api(ctx, 'GET', '/ai/status', undefined, token);
      assert.equal(status.body.quota.used, 0, 'the reserved slot is given back');
      assert.equal(status.body.quota.remaining, 50);

      const usage = await api(ctx, 'GET', '/ai/usage', undefined, token);
      const row = usage.body.events[0];
      assert.equal(row.status, 'failed', 'the failed attempt stays in the ledger');
      assert.equal(row.errorCode, 'AI_TIMEOUT');
      assert.ok(row.refundedAt, 'the ledger row is marked refunded');
      assert.equal(JSON.stringify(usage.body).includes('fail:AI_TIMEOUT'), false, 'no prompt is stored');
    } finally {
      if (previousProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = previousProvider;
    }
  });

  await t.test('refunds are idempotent under concurrency and never go negative', async () => {
    const quota = ctx.app.get(AiQuotaService);
    const usage = ctx.app.get(AiUsageService);
    const userId = refundUserId;
    const period = quota.period();

    await ctx.dataSource.query(
      `INSERT INTO ai_usage_counters (user_id, period, used) VALUES ($1, $2, 1)
       ON CONFLICT (user_id, period) DO UPDATE SET used = 1`,
      [userId, period]
    );
    const eventId = await usage.record({
      userId,
      feature: 'test.refund',
      provider: 'test-fail',
      model: 'mock-model-1',
      status: 'failed',
      errorCode: 'AI_TIMEOUT'
    });
    assert.ok(eventId, 'the failed attempt is stored and returns its id');

    const results = await Promise.all([
      quota.refund(eventId as string, userId, period),
      quota.refund(eventId as string, userId, period)
    ]);
    assert.deepEqual(results.slice().sort(), [false, true], 'exactly one caller wins the refund');
    assert.equal(await quota.used(userId, period), 0, 'the counter is decremented once');

    assert.equal(await quota.refund(eventId as string, userId, period), false, 'a repeated refund is a no-op');
    assert.equal(await quota.used(userId, period), 0, 'the counter never goes negative');
  });

  await t.test('a refund keeps the reservation period across UTC midnight', async () => {
    const quota = ctx.app.get(AiQuotaService);
    const usage = ctx.app.get(AiUsageService);
    const userId = refundUserId;
    // The request was reserved on this day; the failure is handled later.
    const chargedPeriod = '1999-12-31';
    const today = quota.period();
    assert.notEqual(today, chargedPeriod);

    await ctx.dataSource.query(`INSERT INTO ai_usage_counters (user_id, period, used) VALUES ($1, $2, 1)`, [
      userId,
      chargedPeriod
    ]);
    // The current day already has spending of its own; it must stay untouched.
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_counters (user_id, period, used) VALUES ($1, $2, 2)
       ON CONFLICT (user_id, period) DO UPDATE SET used = 2`,
      [userId, today]
    );
    const eventId = await usage.record({
      userId,
      feature: 'test.midnight',
      provider: 'test-fail',
      model: 'mock-model-1',
      status: 'failed',
      errorCode: 'AI_TIMEOUT'
    });
    assert.ok(eventId);

    assert.equal(await quota.refund(eventId as string, userId, chargedPeriod), true);
    assert.equal(await quota.used(userId, chargedPeriod), 0, 'the charged day is refunded');
    assert.equal(await quota.used(userId, today), 2, 'the current day is never touched');

    const rows = await ctx.dataSource.query(
      `SELECT period, used FROM ai_usage_counters WHERE user_id = $1 ORDER BY period`,
      [userId]
    );
    assert.deepEqual(
      rows.map((row: any) => [row.period, row.used]),
      [
        [chargedPeriod, 0],
        [today, 2]
      ],
      'only the reservation period is decremented'
    );

    // Leave the current-day counter as the later payload checks expect it.
    await ctx.dataSource.query(`DELETE FROM ai_usage_counters WHERE user_id = $1 AND period = $2`, [userId, today]);
  });

  // -------------------------------------------------------- Admin audit log

  await t.test('a platform admin quota change is written to the audit log', async () => {
    const path = `/admin/ai/quotas/${state.teacher.user.id}/limit`;
    const admin = await ctx.dataSource.query('SELECT id FROM users WHERE email = $1', [state.superAdmin.email]);
    assert.equal(admin.length, 1);

    const grant = await api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.superAdmin.password, scope: 'ai.quota' },
      state.superToken
    );
    const headers = { 'x-admin-reauth': grant.body.token };
    const set = await api(ctx, 'PUT', path, { dailyLimit: 7, reason: 'آزمون ثبت حسابرسی' }, state.superToken, headers);
    assert.equal(set.status, 200, JSON.stringify(set.body));

    const rows = await ctx.dataSource.query(
      `SELECT actor_user_id, entity, entity_id, metadata, created_at FROM audit_events
        WHERE action = 'admin.ai_quota.updated' AND entity_id = $1
        ORDER BY created_at DESC LIMIT 1`,
      [state.teacher.user.id]
    );
    assert.equal(rows.length, 1, 'the successful change is audited');
    const row = rows[0];
    assert.equal(row.actor_user_id, admin[0].id, 'the acting admin is recorded');
    assert.equal(row.entity, 'user');
    assert.equal(row.entity_id, state.teacher.user.id, 'the target teacher is recorded');
    assert.equal(row.metadata.teacherId, state.teacher.user.id);
    assert.equal(row.metadata.previousLimit, 50);
    assert.equal(row.metadata.newLimit, 7);
    assert.ok(row.created_at, 'the audit row carries its timestamp');
    const serialized = JSON.stringify(row);
    assert.equal(serialized.includes('prompt'), false, 'no prompt is stored');
    assert.equal(serialized.includes('AI_API_KEY'), false, 'no credential is stored');

    // Restore the teacher's default so later assertions keep their meaning.
    const cleared = await api(
      ctx,
      'PUT',
      path,
      { dailyLimit: null, reason: 'بازگردانی سهمیهٔ پیش‌فرض' },
      state.superToken,
      headers
    );
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  });

  await t.test('an unauthorized quota change writes no audit record', async () => {
    const path = `/admin/ai/quotas/${state.teacher.user.id}/limit`;
    const before = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'admin.ai_quota.updated'`
    );

    const denied = await api(ctx, 'PUT', path, { dailyLimit: 9 }, state.teacher.accessToken);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'FORBIDDEN');

    const after = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'admin.ai_quota.updated'`
    );
    assert.equal(after[0].n, before[0].n, 'a rejected attempt is never audited as a change');

    const status = await api(ctx, 'GET', '/ai/status', undefined, state.teacher.accessToken);
    assert.equal(status.body.quota.limit, 50, 'the teacher limit is untouched');
  });

  // ------------------------------------------------------- AI payload limits

  await t.test('an AI body without Content-Length is rejected while it streams', async () => {
    const token = refundToken;

    const payload = JSON.stringify({ feature: 'test.payload', prompt: 'x'.repeat(70_000) });
    const res = await apiChunked(ctx, 'POST', '/ai/generate', payload, token);
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');

    const status = await api(ctx, 'GET', '/ai/status', undefined, token);
    assert.equal(status.body.quota.used, 0, 'a rejected body never reaches the gateway');
  });

  await t.test('an explicitly chunked AI body over the limit is rejected', async () => {
    const token = refundToken;

    const payload = JSON.stringify({ feature: 'test.payload', prompt: 'x'.repeat(70_000) });
    const res = await apiChunked(ctx, 'POST', '/ai/generate', payload, token, {
      'transfer-encoding': 'chunked'
    });
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');
  });

  await t.test('a chunked AI body within the limit still works', async () => {
    const token = refundToken;

    const payload = JSON.stringify({ feature: 'test.payload', prompt: 'hello chunked' });
    const res = await apiChunked(ctx, 'POST', '/ai/generate', payload, token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.text, /^\[mock-ai\]/);
    assert.equal(res.body.quota.used, 1);
  });

  // ------------------------------------------------- teacher approval workflow

  await t.test('a platform admin approves a pending teacher request', async () => {
    await resetAuthLimits(ctx);
    const email = uniqueEmail('approve');
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Approval Candidate',
      email,
      password: 'Secret12345',
      workspaceName: 'Approval Workspace'
    });
    assert.equal(registered.status, 201);
    const teacherId = registered.body.user.id;

    const pendingList = await api(ctx, 'GET', '/admin/teachers?status=pending', undefined, state.superToken);
    assert.equal(pendingList.status, 200, JSON.stringify(pendingList.body));
    assert.ok(
      pendingList.body.items.some((row: any) => row.id === teacherId),
      'the request is in the administrator queue'
    );

    const approved = await api(ctx, 'POST', `/admin/teachers/${teacherId}/approve`, {}, state.superToken);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.status, 'active');

    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));

    // Approval alone is not enough: the mandatory profile gate still keeps the
    // workspace closed until the teacher completes their own profile.
    const gated = await api(
      ctx,
      'GET',
      `/workspaces/${registered.body.workspace.id}`,
      undefined,
      login.body.accessToken
    );
    assert.equal(gated.status, 403, 'an approved teacher without a profile is still gated');
    assert.equal(gated.body.error.code, 'PROFILE_INCOMPLETE');

    const completed = await api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { firstName: 'مریم', lastName: 'کاظمی', nationalCode: validNationalCode(717171), phone: '09121112233' },
      login.body.accessToken
    );
    assert.equal(completed.status, 200, JSON.stringify(completed.body));

    const workspace = await api(
      ctx,
      'GET',
      `/workspaces/${registered.body.workspace.id}`,
      undefined,
      login.body.accessToken
    );
    assert.equal(workspace.status, 200, 'an approved teacher with a complete profile reaches their workspace');

    const audit = await ctx.dataSource.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'admin.teacher.approved' AND entity_id = $1",
      [teacherId]
    );
    assert.equal(audit[0].n, 1, 'the approval is recorded in the audit log');
  });

  await t.test('a rejected teacher keeps the reason and cannot re-register', async () => {
    await resetAuthLimits(ctx);
    const email = uniqueEmail('reject');
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Reject Candidate',
      email,
      password: 'Secret12345',
      workspaceName: 'Reject Workspace'
    });
    assert.equal(registered.status, 201);

    const rejected = await api(
      ctx,
      'POST',
      `/admin/teachers/${registered.body.user.id}/reject`,
      { reason: 'مدارک ناقص است' },
      state.superToken
    );
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));

    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 403);
    assert.match(login.body.error.message, /مدارک ناقص است/);

    const again = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Reject Candidate',
      email,
      password: 'Secret12345',
      workspaceName: 'Reject Workspace'
    });
    assert.equal(again.status, 409, 'signing up again cannot bypass the decision');
  });

  await t.test('suspending a teacher cuts access immediately', async () => {
    const email = uniqueEmail('suspend');
    const teacher = await registerApprovedTeacher({
      name: 'Suspend Candidate',
      email,
      password: 'Secret12345',
      workspaceName: 'Suspend Workspace'
    });
    assert.equal((await api(ctx, 'GET', '/workspaces', undefined, teacher.accessToken)).status, 200);

    // Suspension is a sensitive operation: the server refuses it until the
    // administrator confirms the current password for this exact scope.
    const unconfirmed = await api(ctx, 'POST', `/admin/teachers/${teacher.user.id}/suspend`, {}, state.superToken);
    assert.equal(unconfirmed.status, 403, JSON.stringify(unconfirmed.body));
    assert.equal(unconfirmed.body.error.code, 'REAUTH_REQUIRED');
    const grant = await api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.superAdmin.password, scope: 'teacher.suspend' },
      state.superToken
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    const suspended = await api(
      ctx,
      'POST',
      `/admin/teachers/${teacher.user.id}/suspend`,
      { reason: 'دلیل آزمایشی تعلیق' },
      state.superToken,
      { 'x-admin-reauth': grant.body.token }
    );
    assert.equal(suspended.status, 201, JSON.stringify(suspended.body));
    assert.equal(
      (await api(ctx, 'GET', '/workspaces', undefined, teacher.accessToken)).status,
      401,
      'the open session stops working at once'
    );
    assert.equal(
      (await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' })).status,
      403,
      'and a new sign-in is refused'
    );

    const reactivated = await api(ctx, 'POST', `/admin/teachers/${teacher.user.id}/reactivate`, {}, state.superToken);
    assert.equal(reactivated.status, 201);
    assert.equal((await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' })).status, 201);
  });

  await t.test('deleting a teacher is a soft delete that keeps educational data', async () => {
    const email = uniqueEmail('delete');
    const teacher = await registerApprovedTeacher({
      name: 'Delete Candidate',
      email,
      password: 'Secret12345',
      workspaceName: 'Delete Workspace'
    });
    const workspaceId = teacher.workspace.id;
    const cls = await api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name: 'Kept Class' }, teacher.accessToken);
    assert.equal(cls.status, 201);
    const student = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceId}/students`,
      { fullName: 'Kept Student', classId: cls.body.id, username: uniqueUsername('kept'), password: 'Student123' },
      teacher.accessToken
    );
    assert.equal(student.status, 201);

    const refused = await api(ctx, 'DELETE', `/admin/teachers/${teacher.user.id}`, undefined, state.superToken);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, 'REAUTH_REQUIRED');
    const grant = await api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.superAdmin.password, scope: 'teacher.delete' },
      state.superToken
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    const removed = await api(
      ctx,
      'DELETE',
      `/admin/teachers/${teacher.user.id}`,
      { reason: 'دلیل آزمایشی حذف' },
      state.superToken,
      { 'x-admin-reauth': grant.body.token }
    );
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.status, 'deleted');
    assert.equal(removed.body.dataPreserved, true);

    assert.equal((await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' })).status, 403);
    const classes = await ctx.dataSource.query('SELECT count(*)::int AS n FROM classes WHERE workspace_id = $1', [workspaceId]);
    assert.equal(classes[0].n, 1, 'classes are not deleted');
    const students = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM student_enrollments WHERE workspace_id = $1',
      [workspaceId]
    );
    assert.equal(students[0].n, 1, 'student memberships are not deleted');
  });

  await t.test('a second super admin is impossible, even with direct SQL', async () => {
    let refused = false;
    try {
      await ctx.dataSource.query(
        `INSERT INTO users (name, email, password_hash, status, is_platform_admin)
         VALUES ('Second Admin', 'second.admin@example.com', 'x', 'active', true)`
      );
    } catch (error) {
      refused = true;
    }
    assert.equal(refused, true, 'the partial unique index refuses a second platform admin');

    const admins = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users WHERE is_platform_admin = true');
    assert.equal(admins[0].n, 1);

    const promote = await api(
      ctx,
      'POST',
      `/admin/teachers/${state.teacher.user.id}/approve`,
      { isPlatformAdmin: true, role: 'super_admin' },
      state.superToken
    );
    assert.equal(promote.status, 201);
    const row = await ctx.dataSource.query('SELECT is_platform_admin FROM users WHERE id = $1', [state.teacher.user.id]);
    assert.equal(row[0].is_platform_admin, false, 'the admin API never promotes another account');
  });

  // ---------------------------------------------------- student national code

  await t.test('students sign in with a national code that is never stored in plain text', async () => {
    const nationalCode = '0012345679';
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'National Code Student', classId: state.classA.id, nationalCode, password: 'Student123' },
      state.teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.hasNationalCode, true);
    assert.equal(created.body.nationalCodeMasked, '***5679');
    assert.equal(created.body.username, null, 'a username is no longer required');

    const stored = await ctx.dataSource.query(
      'SELECT national_code_hmac, national_code_enc, national_code_last4 FROM students WHERE id = $1',
      [created.body.id]
    );
    assert.match(stored[0].national_code_hmac, /^[a-f0-9]{64}$/);
    assert.notEqual(stored[0].national_code_hmac, nationalCode);
    assert.match(stored[0].national_code_enc, /^v1:/);
    assert.equal(JSON.stringify(stored[0]).includes(nationalCode), false, 'the raw code is nowhere in the row');

    const ok = await api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.student.id, created.body.id);
    assert.equal(ok.body.student.nationalCodeMasked, '***5679');
    assert.equal(JSON.stringify(ok.body).includes(nationalCode), false, 'the response never echoes the code');
    state.ncStudent = {
      id: created.body.id,
      nationalCode,
      password: 'Student123',
      token: ok.body.accessToken
    };

    const persianDigits = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: '۰۰۱۲۳۴۵۶۷۹',
      password: 'Student123'
    });
    assert.equal(persianDigits.status, 201, 'Persian digits are accepted');

    const wrong = await api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'not-the-password' });
    const unknown = await api(ctx, 'POST', '/auth/student/login', { nationalCode: '1234567891', password: 'not-the-password' });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error.message, unknown.body.error.message, 'failures never reveal whether a code exists');
    assert.equal(JSON.stringify(unknown.body).includes('1234567891'), false);

    const invalid = await api(ctx, 'POST', '/auth/student/login', { nationalCode: '1111111111', password: 'Student123' });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.body.error.message, wrong.body.error.message, 'an invalid code answers exactly like a wrong password');
  });

  // -------------------------------------------- student sign-in rate limiting

  /** A failed sign-in: the limiter counts the attempt before the code is checked. */
  const studentAttempt = (nationalCode: string) =>
    api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'wrong-password' });
  // The address+identity window is the only *hard* per-identity limit since
  // R11 removed the account-wide lock (R10-M2). The address-only failure budget
  // and the account-wide failure counter that feeds the sign-in delay are
  // asserted separately, so counting them here would hide which window a case
  // is exercising.
  const limiterRows = async () =>
    ctx.dataSource.query(
      `SELECT key, count AS hits FROM auth_rate_limits WHERE key NOT LIKE 'failed:%' AND key NOT LIKE 'acctfail:%'`
    );
  /** The R10 address-wide failure budget. Carries the address and nothing else. */
  const failureRows = async () =>
    ctx.dataSource.query(`SELECT key, count AS hits FROM auth_rate_limits WHERE key LIKE 'failed:%'`);
  /** The R11 account-wide failure counter: delay input only, never a refusal. */
  const accountFailureRows = async () =>
    ctx.dataSource.query(`SELECT key, count AS hits FROM auth_rate_limits WHERE key LIKE 'acctfail:%'`);

  await t.test('the sign-in limiter never stores a raw national code', async () => {
    await resetAuthLimits(ctx);
    const code = state.ncStudent.nationalCode;
    assert.equal((await studentAttempt(code)).status, 401);

    const rows = await limiterRows();
    // One hard window: the client address plus the identity it claims. R11
    // removed the account-wide *lock* bucket, because anyone could fill it and
    // lock a named victim out (R10-M2).
    assert.equal(rows.length, 1);
    const address = rows[0];
    assert.ok(String(address.key).startsWith('student:'), 'the hard window is keyed by address and identity');
    assert.equal(JSON.stringify(rows).includes(code), false, 'no limiter record carries the raw code');
    const identity = `nc:${nationalCodeHmac(code)}`;
    assert.ok(String(address.key).endsWith(`:${identity}`), 'the address bucket is keyed by the HMAC');
    const locked = await ctx.dataSource.query(`SELECT key FROM auth_rate_limits WHERE key LIKE '%:acct:%'`);
    assert.deepEqual(locked, [], 'there must be no account-wide lock bucket');

    // The address-wide failure budget is a second record: it must exist, be
    // keyed on the address alone, and carry no part of the identity.
    const budget = await failureRows();
    assert.equal(budget.length, 1, 'the address failure budget is recorded');
    assert.ok(String(budget[0].key).startsWith('failed:'), 'the budget is keyed by the address');
    assert.equal(String(budget[0].key).includes(code), false, 'the budget carries no raw code');
    assert.equal(String(budget[0].key).includes(identity), false, 'the budget carries no identity');

    // The account-wide counter is delay input only; it is keyed by the HMAC and
    // never by the raw code.
    const account = await accountFailureRows();
    assert.equal(account.length, 1, 'the account-wide failure counter is recorded');
    assert.equal(account[0].key, `acctfail:student:${identity}`);
    assert.equal(JSON.stringify(account).includes(code), false, 'the counter carries no raw code');
  });

  await t.test('Persian, Arabic and ASCII digits share one limiter bucket', async () => {
    await resetAuthLimits(ctx);
    for (const form of ['0012345679', '۰۰۱۲۳۴۵۶۷۹', '٠٠١٢٣٤٥٦٧٩']) {
      assert.equal((await studentAttempt(form)).status, 401);
    }
    const rows = await limiterRows();
    assert.equal(rows.length, 1, 'all three written forms land in the same bucket');
    rows.forEach((row: any) => assert.equal(Number(row.hits), 3));
    (await accountFailureRows()).forEach((row: any) => assert.equal(Number(row.hits), 3));
  });

  await t.test('spaces and separators share the same limiter bucket', async () => {
    await resetAuthLimits(ctx);
    for (const form of ['0012345679', ' 001 234 5679 ', '001-234-5679', '۰۰۱-۲۳۴-۵۶۷۹']) {
      assert.equal((await studentAttempt(form)).status, 401);
    }
    const rows = await limiterRows();
    assert.equal(rows.length, 1, 'separators do not create extra buckets');
    rows.forEach((row: any) => assert.equal(Number(row.hits), 4));
  });

  await t.test('different client IPs keep independent limiter buckets', async () => {
    const code = state.ncStudent.nationalCode;
    const first = studentLoginRateLimitKey('203.0.113.7', { nationalCode: code });
    const second = studentLoginRateLimitKey('203.0.113.8', { nationalCode: '۰۰۱-۲۳۴-۵۶۷۹' });
    assert.notEqual(first, second, 'one IP cannot spend another IP budget');
    assert.ok(first.startsWith('student:203.0.113.7:'));
    assert.ok(second.startsWith('student:203.0.113.8:'));
    const identity = `:nc:${nationalCodeHmac(code)}`;
    assert.ok(first.endsWith(identity) && second.endsWith(identity), 'the identity part is the same HMAC');
    assert.equal(first.includes(code), false);
  });

  await t.test('changing the written form cannot extend the failed-attempt limit', async () => {
    await resetAuthLimits(ctx);
    const forms = [
      '0012345679',
      '۰۰۱۲۳۴۵۶۷۹',
      '٠٠١٢٣٤٥٦٧٩',
      ' 001 234 5679 ',
      '001-234-5679',
      '۰۰۱-۲۳۴-۵۶۷۹',
      '001 234 5679',
      '٠٠١ ٢٣٤ ٥٦٧٩',
      '0012345679',
      '۰۰۱۲۳۴۵۶۷۹'
    ];
    for (const form of forms) {
      assert.equal((await studentAttempt(form)).status, 401, `attempt with "${form}" is counted`);
    }
    assert.equal((await studentAttempt('001-234-5679')).status, 429, 'the eleventh attempt is blocked');
    const rows = await limiterRows();
    assert.equal(rows.length, 1, 'one address+identity window, no account-wide lock');
    const address = rows[0];
    // The address window is checked first, so the blocked request is counted
    // there but never reaches the credential check.
    assert.equal(Number(address.hits), 11);
    const account = await accountFailureRows();
    assert.equal(Number(account[0].hits), 10, 'only a verified credential check charges the account counter');
    // The eleventh request was refused by the address window before any
    // password was verified, so it never charged the failure budget.
    const budget = await failureRows();
    assert.equal(Number(budget[0].hits), 10, 'a request refused before the credential check is not charged');
    await resetAuthLimits(ctx);
  });

  await t.test('a national code belongs to exactly one student across the platform', async () => {
    const other = await registerApprovedTeacher({
      name: 'Second Teacher',
      email: uniqueEmail('second-teacher'),
      password: 'Secret12345',
      workspaceName: 'Second Workspace'
    });
    state.secondTeacher = other;
    const secondClass = await api(ctx, 'POST', `/workspaces/${other.workspace.id}/classes`, { name: 'Second Class' }, other.accessToken);
    assert.equal(secondClass.status, 201);

    const duplicate = await api(
      ctx,
      'POST',
      `/workspaces/${other.workspace.id}/students`,
      { fullName: 'Impostor', classId: secondClass.body.id, nationalCode: state.ncStudent.nationalCode, password: 'Student123' },
      other.accessToken
    );
    assert.equal(duplicate.status, 409);
    assert.equal(JSON.stringify(duplicate.body).includes(state.ncStudent.nationalCode), false);

    // Identity is the stored HMAC of the code, not its last four digits. The
    // fixture students this suite creates get codes from a random base, so a
    // count by `national_code_last4` can match an unrelated student and fail
    // for a reason that has nothing to do with the rule under test.
    const rows = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM students WHERE national_code_hmac = $1',
      [nationalCodeHmac(state.ncStudent.nationalCode)]
    );
    assert.equal(rows[0].n, 1, 'the code belongs to exactly one student row across the platform');
    const intruding = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM students WHERE workspace_id = $1 AND national_code_last4 = $2',
      [other.workspace.id, '5679']
    );
    assert.equal(intruding[0].n, 0, 'the refused duplicate left no student behind in the second workspace');
  });

  await t.test('a student joins a second teacher only through a one-time invitation', async () => {
    const teacherB = state.secondTeacher;
    const workspaceB = teacherB.workspace.id;
    const cls = await api(ctx, 'POST', `/workspaces/${workspaceB}/classes`, { name: 'Class B' }, teacherB.accessToken);
    assert.equal(cls.status, 201);

    const invite = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/invites`,
      { classId: cls.body.id, expiresInHours: 2, maxUses: 1 },
      teacherB.accessToken
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    assert.match(invite.body.code, /^XD-/);

    // Knowing a national code is not enough: the teacher cannot attach the
    // student by typing it.
    const direct = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/students`,
      { fullName: 'National Code Student', classId: cls.body.id, nationalCode: state.ncStudent.nationalCode, password: 'Student123' },
      teacherB.accessToken
    );
    assert.equal(direct.status, 409, 'a national code alone never attaches an account');

    const redeem = await api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, state.ncStudent.token);
    assert.equal(redeem.status, 201, JSON.stringify(redeem.body));
    assert.equal(redeem.body.status, 'pending');

    let me = await api(ctx, 'GET', '/auth/me', undefined, state.ncStudent.token);
    const waiting = me.body.enrollments.find((row: any) => row.workspaceId === workspaceB);
    assert.ok(waiting, 'the pending request is visible to the student panel');
    assert.equal(waiting.status, 'pending');
    assert.ok(waiting.workspaceName, 'the request carries the workspace name for the panel');
    assert.deepEqual(
      me.body.enrollments.filter((row: any) => row.status === 'active').map((row: any) => row.workspaceId),
      [state.workspaceId],
      'a pending request grants no access'
    );

    const pending = await api(ctx, 'GET', `/workspaces/${workspaceB}/enrollments?status=pending`, undefined, teacherB.accessToken);
    assert.equal(pending.status, 200);
    const enrollment = pending.body.find((row: any) => row.studentId === state.ncStudent.id);
    assert.ok(enrollment, 'the request is visible to the teacher');
    assert.equal(enrollment.nationalCodeMasked, '***5679');

    const approved = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/enrollments/${enrollment.id}/approve`,
      {},
      teacherB.accessToken
    );
    assert.equal(approved.status, 201);

    me = await api(ctx, 'GET', '/auth/me', undefined, state.ncStudent.token);
    assert.equal(me.body.enrollments.length, 2, 'one identity, two teachers');
    assert.deepEqual(
      me.body.enrollments.map((row: any) => row.workspaceId).sort(),
      [state.workspaceId, workspaceB].sort()
    );

    // The single-use code cannot be redeemed by anyone else.
    const reuse = await api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, state.studentToken);
    assert.equal(reuse.status, 422);
  });

  await t.test('a declined join request is visible as rejected and can be retried', async () => {
    const teacherB = state.secondTeacher;
    const workspaceB = teacherB.workspace.id;
    // A membership always lands in a class, so the invitation names one.
    const cls = await api(ctx, 'POST', `/workspaces/${workspaceB}/classes`, { name: 'Retry Class' }, teacherB.accessToken);
    assert.equal(cls.status, 201);
    const invite = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/invites`,
      { classId: cls.body.id, maxUses: 3 },
      teacherB.accessToken
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));

    // state.student is a global student already active in workspace A.
    const first = await api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, state.studentToken);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.status, 'pending');

    const pending = await api(ctx, 'GET', `/workspaces/${workspaceB}/enrollments?status=pending`, undefined, teacherB.accessToken);
    const request = pending.body.find((row: any) => row.studentId === state.student.id);
    assert.ok(request, 'the request reaches the teacher');
    const rejected = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/enrollments/${request.id}/reject`,
      {},
      teacherB.accessToken
    );
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, 'rejected');

    let me = await api(ctx, 'GET', '/auth/me', undefined, state.studentToken);
    const declined = me.body.enrollments.find((row: any) => row.workspaceId === workspaceB);
    assert.equal(declined.status, 'rejected', 'the student sees the real decision');

    // A new request reuses the same row; it never creates a duplicate.
    const again = await api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, state.studentToken);
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.status, 'pending');
    const rows = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2',
      [state.student.id, workspaceB]
    );
    assert.equal(rows.length, 1, 'one membership row per student and workspace');
    assert.equal(rows[0].status, 'pending');

    const pendingAgain = await api(ctx, 'GET', `/workspaces/${workspaceB}/enrollments?status=pending`, undefined, teacherB.accessToken);
    const second = pendingAgain.body.find((row: any) => row.studentId === state.student.id);
    assert.ok(second);
    const approved = await api(ctx, 'POST', `/workspaces/${workspaceB}/enrollments/${second.id}/approve`, {}, teacherB.accessToken);
    assert.equal(approved.status, 201);
    me = await api(ctx, 'GET', '/auth/me', undefined, state.studentToken);
    assert.ok(
      me.body.enrollments.some((row: any) => row.workspaceId === workspaceB && row.status === 'active'),
      'the approved workspace becomes active for the student'
    );
  });

  await t.test('an expired invitation cannot be redeemed', async () => {
    const invite = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/invites`,
      { classId: state.classA.id, maxUses: 5 },
      state.teacher.accessToken
    );
    assert.equal(invite.status, 201);
    await ctx.dataSource.query(`UPDATE student_invites SET expires_at = now() - interval '1 hour' WHERE id = $1`, [
      invite.body.id
    ]);
    const redeem = await api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, state.studentToken);
    assert.equal(redeem.status, 422);
    assert.match(redeem.body.error.message, /منقضی/);
  });

  await t.test('a student only sees assignments of workspaces they belong to', async () => {
    const teacherB = state.secondTeacher;
    const question = await api(
      ctx,
      'POST',
      `/workspaces/${teacherB.workspace.id}/questions`,
      { type: 'short', text: 'سؤال آزمون دوم', acceptedAnswers: ['پاسخ'], points: 1 },
      teacherB.accessToken
    );
    assert.equal(question.status, 201, JSON.stringify(question.body));
    const exam = await api(
      ctx,
      'POST',
      `/workspaces/${teacherB.workspace.id}/exams`,
      {
        title: 'Hidden From Others',
        durationMinutes: 10,
        questions: [{ questionId: question.body.id, points: 20 }]
      },
      teacherB.accessToken
    );
    assert.equal(exam.status, 201);
    const published = await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, teacherB.accessToken);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const assignment = await api(
      ctx,
      'POST',
      `/workspaces/${teacherB.workspace.id}/assignments`,
      { examId: exam.body.id, classId: null, studentId: state.ncStudent.id },
      teacherB.accessToken
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

    const own = await api(ctx, 'GET', '/student/assignments', undefined, state.ncStudent.token);
    assert.equal(own.status, 200);
    assert.ok(own.body.some((row: any) => row.examTitle === 'Hidden From Others'));

    // A different student in another workspace cannot see it.
    const stranger = await api(ctx, 'GET', '/student/assignments', undefined, state.studentToken);
    assert.equal(stranger.status, 200);
    assert.equal(stranger.body.some((row: any) => row.examTitle === 'Hidden From Others'), false);
  });

  // ------------------------------------------------ admin question management

  await t.test('the platform admin manages every question without altering published snapshots', async () => {
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/questions`,
      { type: 'mcq', text: 'سؤال مالکیت شخصی', options: ['الف', 'ب'], correct: 0, points: 1 },
      state.teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const exam = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/exams`,
      { title: 'Frozen Snapshot Exam', durationMinutes: 20, questions: [{ questionId: created.body.id, points: 20 }] },
      state.teacher.accessToken
    );
    assert.equal(exam.status, 201);
    assert.equal((await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, state.teacher.accessToken)).status, 201);
    const snapshotBefore = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.body.id]);
    const frozenText = JSON.stringify(snapshotBefore[0].published_snapshot);
    assert.ok(frozenText.includes('سؤال مالکیت شخصی'));

    const listed = await api(ctx, 'GET', '/admin/questions?status=active', undefined, state.superToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const row = listed.body.items.find((item: any) => item.id === created.body.id);
    assert.ok(row, 'every teacher question is visible to the administrator');
    assert.equal(row.owner.workspaceId, state.workspaceId);

    // Rewriting, sharing and re-owning another teacher's content are scoped
    // administrative acts: each one needs a fresh password grant.
    const grant = await api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.superAdmin.password, scope: 'question.moderate' },
      state.superToken
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    const adminHeaders = { 'x-admin-reauth': grant.body.token };

    const unconfirmed = await api(
      ctx,
      'PATCH',
      `/admin/questions/${created.body.id}`,
      { text: 'بدون تأیید هویت' },
      state.superToken
    );
    assert.equal(unconfirmed.status, 403, 'the legacy admin edit route needs re-authentication');

    const edited = await api(
      ctx,
      'PATCH',
      `/admin/questions/${created.body.id}`,
      { text: 'متن ویرایش‌شده توسط مدیر' },
      state.superToken,
      adminHeaders
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.text, 'متن ویرایش‌شده توسط مدیر');

    const snapshotAfter = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.body.id]);
    assert.equal(
      JSON.stringify(snapshotAfter[0].published_snapshot),
      frozenText,
      'the published exam snapshot is independent of the bank question'
    );

    const shared = await api(ctx, 'POST', `/admin/questions/${created.body.id}/share`, {}, state.superToken, adminHeaders);
    assert.equal(shared.status, 201, JSON.stringify(shared.body));
    assert.equal(shared.body.visibility, 'shared');
    const unshared = await api(ctx, 'POST', `/admin/questions/${created.body.id}/unshare`, {}, state.superToken, adminHeaders);
    assert.equal(unshared.status, 201);
    assert.equal(unshared.body.visibility, 'private');

    const archived = await api(ctx, 'DELETE', `/admin/questions/${created.body.id}`, undefined, state.superToken, adminHeaders);
    assert.equal(archived.status, 200);
    const snapshotArchived = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.body.id]);
    assert.equal(JSON.stringify(snapshotArchived[0].published_snapshot), frozenText, 'archiving never touches history');

    const audit = await ctx.dataSource.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action IN ('question.updated_by_admin','question.published_by_admin','question.archived_by_admin')"
    );
    assert.ok(audit[0].n >= 3, 'administrative edits are audited');
  });

  await t.test('a teacher cannot use the admin question routes', async () => {
    const denied = await api(ctx, 'GET', '/admin/questions', undefined, state.teacher.accessToken);
    assert.equal(denied.status, 403);
    const deniedStudents = await api(ctx, 'GET', '/admin/students', undefined, state.teacher.accessToken);
    assert.equal(deniedStudents.status, 403);
    const deniedTeachers = await api(ctx, 'GET', '/admin/teachers', undefined, state.studentToken);
    assert.equal(deniedTeachers.status, 403);
  });

  await t.test('health endpoint reports the database connection', async () => {
    const health = await api(ctx, 'GET', '/health/db');
    assert.equal(health.body.status, 'ok');
    // Phase I-2: the public probe answers readiness only; the per-component
    // diagnostics live behind Super Admin authorization.
    assert.equal('database' in health.body, false);

    const ready = await api(ctx, 'GET', '/health/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.body.status, 'ok');

    const denied = await api(ctx, 'GET', '/admin/health', undefined, state.teacher.accessToken);
    assert.equal(denied.status, 403, 'a teacher cannot read the detailed diagnostics');
  });

  await t.test('a teacher who does not own a shared student cannot reset the global password', async () => {
    const teacherB = state.secondTeacher;
    const studentId = state.ncStudent.id;
    await resetAuthLimits(ctx);
    // The identity belongs to the first workspace; the second teacher only has
    // an enrollment. A reset would hand them the account, so it is refused.
    const denied = await api(
      ctx,
      'POST',
      `/students/${studentId}/credentials/reset`,
      { password: 'Hijacked12345' },
      teacherB.accessToken
    );
    assert.equal(denied.status, 403, JSON.stringify(denied.body));

    const stillWorks = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.ncStudent.nationalCode,
      password: state.ncStudent.password
    });
    assert.equal(stillWorks.status, 201, 'the refused reset changed nothing');
  });

  await t.test('the owning teacher can reset, and the student can change their own password', async () => {
    const studentId = state.ncStudent.id;
    await resetAuthLimits(ctx);
    const reset = await api(
      ctx,
      'POST',
      `/students/${studentId}/credentials/reset`,
      { password: 'OwnerReset123' },
      state.teacher.accessToken
    );
    assert.equal(reset.status, 201, JSON.stringify(reset.body));

    const withReset = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.ncStudent.nationalCode,
      password: 'OwnerReset123'
    });
    assert.equal(withReset.status, 201, 'the reset password signs in');

    const self = await api(
      ctx,
      'POST',
      '/auth/student/password',
      { currentPassword: 'OwnerReset123', newPassword: state.ncStudent.password },
      withReset.body.accessToken
    );
    assert.equal(self.status, 201, JSON.stringify(self.body));

    const oldPassword = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.ncStudent.nationalCode,
      password: 'OwnerReset123'
    });
    assert.equal(oldPassword.status, 401, 'the replaced password no longer works');
    const restored = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.ncStudent.nationalCode,
      password: state.ncStudent.password
    });
    assert.equal(restored.status, 201, 'the original password works again');
    state.ncStudent.token = restored.body.accessToken;

    // The student route is not reachable with a teacher session.
    const wrongKind = await api(
      ctx,
      'POST',
      '/auth/student/password',
      { currentPassword: 'Secret12345', newPassword: 'Another12345' },
      state.teacher.accessToken
    );
    assert.equal(wrongKind.status, 403);
    await resetAuthLimits(ctx);
  });

  await t.test('auth bodies are size-capped and malformed JSON is a client error', async () => {
    const oversized = await api(ctx, 'POST', '/auth/teacher/login', {
      email: 'someone@example.com',
      password: 'x'.repeat(70 * 1024)
    });
    assert.equal(oversized.status, 413, JSON.stringify(oversized.body));
    assert.equal(oversized.body.error.code, 'PAYLOAD_TOO_LARGE');

    const malformed = await apiRaw(ctx, 'POST', '/auth/teacher/login', Buffer.from('{"email":'), 'application/json');
    assert.equal(malformed.status, 400, JSON.stringify(malformed.body));
  });

  await t.test('query filters treat SQL metacharacters as data', async () => {
    const injection = "' OR 1=1 --";
    const res = await api(
      ctx,
      'GET',
      `/workspaces/${state.workspaceId}/questions?subject=${encodeURIComponent(injection)}&q=${encodeURIComponent("%' OR '1'='1")}`,
      undefined,
      state.teacher.accessToken
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, [], 'the payload matches no row instead of changing the query');
    // The table is still readable afterwards: nothing was executed or dropped.
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions');
    assert.ok(rows[0].n >= 0);
  });

  await t.test('cookie sessions require the CSRF token for writes', async () => {
    const token = state.teacher.accessToken;
    const path = `/workspaces/${state.workspaceId}/classes`;
    const noToken = await api(ctx, 'POST', path, { name: 'CSRF Probe' }, undefined, {
      cookie: `cmec_at=${token}`
    });
    assert.equal(noToken.status, 403, 'a cookie session without the header token is refused');

    const mismatch = await api(ctx, 'POST', path, { name: 'CSRF Probe' }, undefined, {
      cookie: `cmec_at=${token}; cmec_csrf=token-a`,
      'x-csrf-token': 'token-b'
    });
    assert.equal(mismatch.status, 403, 'a token that does not match the cookie is refused');

    const allowed = await api(ctx, 'POST', path, { name: 'CSRF Probe' }, undefined, {
      cookie: `cmec_at=${token}; cmec_csrf=token-a`,
      'x-csrf-token': 'token-a'
    });
    assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
    // The probe class is removed again; no test record is left behind.
    await api(ctx, 'DELETE', `/classes/${allowed.body.id}`, undefined, state.teacher.accessToken);
  });

  await t.test('session cookies are host-only Lax by default and Secure when SameSite=None is requested', async () => {
    const previous = process.env.COOKIE_SAMESITE;
    const signIn = () =>
      fetch(`${ctx.base}/auth/teacher/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: state.teacher.user.email, password: 'Secret12345' })
      });
    try {
      await resetAuthLimits(ctx);
      delete process.env.COOKIE_SAMESITE;
      const login = await signIn();
      assert.equal(login.status, 201);
      const cookies = login.headers.getSetCookie();
      const access = cookies.find((cookie) => cookie.startsWith('cmec_at='));
      const csrfCookie = cookies.find((cookie) => cookie.startsWith('cmec_csrf='));
      assert.ok(access, 'the access cookie is set');
      assert.ok(csrfCookie, 'the readable CSRF cookie is set');
      assert.match(access as string, /HttpOnly/);
      assert.match(access as string, /SameSite=Lax/, 'two subdomains of one domain are the same site');
      assert.match(csrfCookie as string, /SameSite=Lax/);
      assert.equal(/Domain=/i.test(access as string), false, 'host-only: no Domain attribute');
      assert.equal(/Secure/i.test(access as string), false, 'plain-HTTP development must not mark the cookie Secure');

      // The Lax cookie is sent back on the API request and the session resolves.
      const cookieHeader = [String(access).split(';')[0], String(csrfCookie).split(';')[0]].join('; ');
      const me = await fetch(`${ctx.base}/auth/me`, { headers: { cookie: cookieHeader } });
      assert.equal(me.status, 200, 'a credentialed cookie request works');
      const meBody: any = await me.json();
      assert.ok(meBody.csrfToken, 'the session read refreshes the CSRF token');

      // A genuinely cross-site deployment can opt in, but never without Secure.
      await resetAuthLimits(ctx);
      process.env.COOKIE_SAMESITE = 'none';
      const crossSite = await signIn();
      assert.equal(crossSite.status, 201);
      const crossAccess = crossSite.headers.getSetCookie().find((cookie) => cookie.startsWith('cmec_at='));
      assert.ok(crossAccess, 'the cross-site access cookie is set');
      assert.match(crossAccess as string, /SameSite=None/);
      assert.match(crossAccess as string, /Secure/, 'SameSite=None is never emitted without Secure');
    } finally {
      if (previous === undefined) delete process.env.COOKIE_SAMESITE;
      else process.env.COOKIE_SAMESITE = previous;
      await resetAuthLimits(ctx);
    }
  });

  await t.test('the refresh endpoint is rate limited per client', async () => {
    await resetAuthLimits(ctx);
    let last: any = null;
    for (let i = 0; i < 61; i += 1) {
      last = await api(ctx, 'POST', '/auth/refresh', { refreshToken: 'not-a-real-refresh-token' });
    }
    assert.equal(last.status, 429, JSON.stringify(last.body));
    await resetAuthLimits(ctx);
  });

  // ------------------------------------------------ teacher profile + defaults

  await t.test('teacher profile completion is required before the workspace opens', async () => {
    await resetAuthLimits(ctx);
    const email = uniqueEmail('profile');
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Teacher Profile',
      email,
      password: 'Secret12345',
      workspaceName: 'Profile Workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const workspaceId = registered.body.workspace.id;
    // Approved by the platform admin, but the teacher has not completed a
    // profile yet — exactly the state of every account created before this
    // feature.
    await ctx.dataSource.query(`UPDATE users SET status = 'active', approved_at = now() WHERE id = $1`, [
      registered.body.user.id
    ]);
    await ctx.dataSource.query(`UPDATE workspaces SET status = 'active' WHERE id = $1`, [workspaceId]);

    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const token = login.body.accessToken;
    const me = await api(ctx, 'GET', '/auth/me', undefined, token);
    assert.equal(me.status, 200);
    assert.equal(me.body.profile.complete, false, 'an account without a profile reads as incomplete');

    const blocked = await api(ctx, 'GET', `/workspaces/${workspaceId}/classes`, undefined, token);
    assert.equal(blocked.status, 403, 'the workspace API is closed until the profile is complete');
    assert.equal(blocked.body.error.code, 'PROFILE_INCOMPLETE');

    const badCode = await api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { firstName: 'رضا', lastName: 'محمدی', nationalCode: '1111111111', phone: '09123456789' },
      token
    );
    assert.equal(badCode.status, 422, 'a repeated-digit code is refused');
    const badPhone = await api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { firstName: 'رضا', lastName: 'محمدی', nationalCode: validNationalCode(424242), phone: '12345' },
      token
    );
    assert.equal(badPhone.status, 422, 'an invalid phone is refused');

    const code = validNationalCode(515151);
    const saved = await api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { firstName: 'رضا', lastName: 'محمدی', nationalCode: code, phone: '۰۹۱۲۳۴۵۶۷۸۹', grade: 'ششم' },
      token
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.profile.complete, true);
    assert.equal(saved.body.profile.grade, 'ششم');
    assert.equal(saved.body.profile.phone, '09123456789', 'Persian digits normalize to a stored phone');
    assert.equal(saved.body.user.name, 'رضا محمدی', 'the account display name follows the profile');

    const opened = await api(ctx, 'GET', `/workspaces/${workspaceId}/classes`, undefined, token);
    assert.equal(opened.status, 200, 'a complete profile opens the workspace');

    // The row stores no plaintext national code.
    const stored = await ctx.dataSource.query(
      'SELECT national_code_hmac, national_code_enc FROM teacher_profiles WHERE user_id = $1',
      [registered.body.user.id]
    );
    assert.match(stored[0].national_code_hmac, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(stored[0]).includes(code), false, 'the raw code is not stored');

    // A later sign-in does not ask for the profile again.
    const again = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(again.status, 201);
    const meAgain = await api(ctx, 'GET', '/auth/me', undefined, again.body.accessToken);
    assert.equal(meAgain.body.profile.complete, true);
    assert.equal(meAgain.body.profile.grade, 'ششم', 'the grade is remembered for the smart preselection');

    // The teacher can still edit their own profile later.
    const edited = await api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { firstName: 'رضا', lastName: 'محمدی‌نژاد', nationalCode: code, phone: '09121234567', grade: 'هفتم' },
      again.body.accessToken
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.profile.lastName, 'محمدی‌نژاد');
    assert.equal(edited.body.profile.grade, 'هفتم', 'the profile stays editable');
    state.profileTeacher = { token: again.body.accessToken, userId: registered.body.user.id, workspaceId, code };

    // A teacher's national code is one identity: it cannot be used twice.
    const other = await registerApprovedTeacher({
      name: 'Other Teacher',
      email: uniqueEmail('profile-other'),
      password: 'Secret12345',
      workspaceName: 'Other Profile Workspace'
    });
    const duplicate = await api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { firstName: 'سارا', lastName: 'احمدی', nationalCode: code, phone: '09129876543' },
      other.accessToken
    );
    assert.equal(duplicate.status, 409, 'a duplicate teacher national code is refused');
  });

  await t.test('the last chosen class is stored as the teacher default', async () => {
    const { token, workspaceId } = state.profileTeacher;
    // Choosing between classes needs a second one, and the platform allows only
    // one active class per teacher unless an administrator grants more. The
    // permission is granted through the real admin route; the policy itself is
    // asserted in class-allowance-and-poster.
    const granted = await api(
      ctx,
      'PATCH',
      `/admin/teachers/${state.profileTeacher.userId}/class-allowance`,
      { allowMultipleClasses: true },
      state.superToken
    );
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    const cls = await api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name: 'ششم الف', grade: 'ششم' }, token);
    assert.equal(cls.status, 201);
    const other = await api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name: 'ششم ب', grade: 'ششم' }, token);
    assert.equal(other.status, 201);

    const saved = await api(ctx, 'PATCH', '/auth/me/preferences', { defaultClassId: other.body.id }, token);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.profile.defaultClassId, other.body.id);

    const me = await api(ctx, 'GET', '/auth/me', undefined, token);
    assert.equal(me.body.profile.defaultClassId, other.body.id, 'the choice survives a fresh session read');

    // A class of another workspace is refused.
    const foreign = await api(ctx, 'PATCH', '/auth/me/preferences', { defaultClassId: state.classA.id }, token);
    assert.equal(foreign.status, 403, 'a class outside the teacher workspaces is refused');
  });

  // ------------------------------------- national code: display, edit, removal

  await t.test('a teacher reads and edits a student national code without changing the id', async () => {
    const teacher = state.teacher;
    const code = validNationalCode(616161);
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${state.workspaceId}/students`,
      { fullName: 'Identity Student', classId: state.classA.id, nationalCode: code, password: 'Student123' },
      teacher.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const list = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, teacher.accessToken);
    const row = list.body.find((item: any) => item.id === created.body.id);
    assert.ok(row, 'the student is listed for the authorized teacher');
    assert.equal(row.nationalCode, undefined, 'the raw code never leaves the server');
    assert.equal(row.nationalCodeMasked, '***' + code.slice(-4));
    assert.equal(row.hasNationalCode, true);

    const nextCode = validNationalCode(626262);
    const updated = await api(
      ctx,
      'PATCH',
      `/students/${created.body.id}`,
      { fullName: 'Identity Student', nationalCode: nextCode },
      teacher.accessToken
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.id, created.body.id, 'the internal id never changes');
    assert.equal(updated.body.nationalCode, undefined, 'the update response carries the mask only');
    assert.equal(updated.body.nationalCodeMasked, '***' + nextCode.slice(-4));

    const dbRows = await ctx.dataSource.query(
      'SELECT id, national_code_hmac FROM students WHERE id = $1',
      [created.body.id]
    );
    assert.equal(dbRows.length, 1, 'the same row is updated, not recreated');
    assert.equal(dbRows[0].national_code_hmac, nationalCodeHmac(nextCode), 'the stored identity follows the new code');

    // The old code no longer signs in; the new one does.
    const oldLogin = await api(ctx, 'POST', '/auth/student/login', { nationalCode: code, password: 'Student123' });
    assert.equal(oldLogin.status, 401);
    const newLogin = await api(ctx, 'POST', '/auth/student/login', { nationalCode: nextCode, password: 'Student123' });
    assert.equal(newLogin.status, 201, JSON.stringify(newLogin.body));
    assert.equal(newLogin.body.student.id, created.body.id);

    // A code that belongs to another account is refused with a clear message.
    const clash = await api(
      ctx,
      'PATCH',
      `/students/${created.body.id}`,
      { fullName: 'Identity Student', nationalCode: state.ncStudent.nationalCode },
      teacher.accessToken
    );
    assert.equal(clash.status, 409);
    assert.match(clash.body.error.message, /حساب دانش‌آموز دیگری/);
    const unchanged = await api(ctx, 'GET', `/workspaces/${state.workspaceId}/students`, undefined, teacher.accessToken);
    assert.equal(
      unchanged.body.find((s: any) => s.id === created.body.id).nationalCodeMasked,
      '***' + nextCode.slice(-4),
      'a refused change leaves the stored code intact'
    );

    // The audit trail names the actor and masks both values; no raw code.
    const audit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'student.national_code.changed' AND entity_id = $1",
      [created.body.id]
    );
    assert.equal(audit.length, 1);
    const metadata = JSON.stringify(audit[0].metadata);
    assert.equal(metadata.includes(code), false, 'the previous raw code is never logged');
    assert.equal(metadata.includes(nextCode), false, 'the new raw code is never logged');
    assert.match(metadata, /\*\*\*/);

    state.identityStudent = { id: created.body.id, nationalCode: nextCode, token: newLogin.body.accessToken };
  });

  await t.test('a shared student is only re-keyed by the identity owner', async () => {
    const teacherB = await registerApprovedTeacher({
      name: 'Shared Teacher',
      email: uniqueEmail('shared'),
      password: 'Secret12345',
      workspaceName: 'Shared Workspace'
    });
    const workspaceB = teacherB.workspace.id;
    // The shared student joins a class, so the invitation must name one.
    const cls = await api(ctx, 'POST', `/workspaces/${workspaceB}/classes`, { name: 'Shared Class' }, teacherB.accessToken);
    assert.equal(cls.status, 201);
    const invite = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/invites`,
      { classId: cls.body.id, maxUses: 1 },
      teacherB.accessToken
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    const redeem = await api(
      ctx,
      'POST',
      '/student/enrollments/redeem',
      { code: invite.body.code },
      state.identityStudent.token
    );
    assert.equal(redeem.status, 201, JSON.stringify(redeem.body));
    const pending = await api(
      ctx,
      'GET',
      `/workspaces/${workspaceB}/enrollments?status=pending`,
      undefined,
      teacherB.accessToken
    );
    const request = pending.body.find((row: any) => row.studentId === state.identityStudent.id);
    assert.ok(request, 'the join request is visible to the second teacher');
    const approved = await api(
      ctx,
      'POST',
      `/workspaces/${workspaceB}/enrollments/${request.id}/approve`,
      {},
      teacherB.accessToken
    );
    assert.equal(approved.status, 201);

    // The second teacher sees the student but cannot re-key the shared identity.
    const listB = await api(ctx, 'GET', `/workspaces/${workspaceB}/students`, undefined, teacherB.accessToken);
    assert.equal(
      listB.body.find((s: any) => s.id === state.identityStudent.id).nationalCodeMasked,
      '***' + state.identityStudent.nationalCode.slice(-4),
      'the second teacher sees only the mask of a shared student'
    );
    const foreign = await api(
      ctx,
      'PATCH',
      `/students/${state.identityStudent.id}`,
      { fullName: 'Identity Student', nationalCode: validNationalCode(737373) },
      teacherB.accessToken
    );
    assert.equal(foreign.status, 409, 'a shared identity cannot be re-keyed by another teacher');
    assert.match(foreign.body.error.message, /چند معلم/);

    // The owner may still change it.
    const owner = await api(
      ctx,
      'PATCH',
      `/students/${state.identityStudent.id}`,
      { fullName: 'Identity Student', nationalCode: validNationalCode(636363) },
      state.teacher.accessToken
    );
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    state.identityStudent.nationalCode = validNationalCode(636363);
    state.sharedTeacher = { token: teacherB.accessToken, workspaceId: workspaceB };
  });

  await t.test('removing a student from one workspace keeps the account and other teachers intact', async () => {
    const studentId = state.identityStudent.id;
    const workspaceA = state.workspaceId;
    const workspaceB = state.sharedTeacher.workspaceId;

    // A record owned by workspace A that removal must never touch.
    await ctx.dataSource.query(
      `INSERT INTO exam_attempts (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, snapshot)
       VALUES ($1, $2, $3, $4, 'in_progress', now(), now(), '{}'::jsonb)`,
      [workspaceA, state.assignment.id, state.exam.id, studentId]
    );
    const before = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM exam_attempts WHERE student_id = $1',
      [studentId]
    );

    const denied = await api(ctx, 'DELETE', `/students/${studentId}`, undefined, state.profileTeacher.token);
    assert.equal(denied.status, 403, 'a teacher outside the student access cannot remove them');

    const removed = await api(ctx, 'DELETE', `/students/${studentId}`, undefined, state.teacher.accessToken);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.removedFromWorkspace, true);

    const listA = await api(ctx, 'GET', `/workspaces/${workspaceA}/students`, undefined, state.teacher.accessToken);
    assert.equal(listA.body.some((s: any) => s.id === studentId), false, 'gone from the removing teacher list');
    const listB = await api(
      ctx,
      'GET',
      `/workspaces/${workspaceB}/students`,
      undefined,
      state.sharedTeacher.token
    );
    assert.ok(listB.body.some((s: any) => s.id === studentId), 'still present for the other teacher');

    const studentRow = await ctx.dataSource.query('SELECT id, status FROM students WHERE id = $1', [studentId]);
    assert.equal(studentRow.length, 1, 'the global account is never deleted');
    assert.equal(studentRow[0].status, 'active', 'the account stays active for its other teacher');

    const enrollmentA = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2',
      [studentId, workspaceA]
    );
    assert.equal(enrollmentA[0].status, 'removed', 'only this membership is cut');
    const enrollmentB = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2',
      [studentId, workspaceB]
    );
    assert.equal(enrollmentB[0].status, 'active', 'the other membership is untouched');

    const attempts = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exam_attempts WHERE student_id = $1', [
      studentId
    ]);
    assert.equal(attempts[0].n, 1, 'exam records are preserved');

    // The student can still sign in and keeps their other workspace.
    const login = await api(ctx, 'POST', '/auth/student/login', {
      nationalCode: state.identityStudent.nationalCode,
      password: 'Student123'
    });
    assert.equal(login.status, 201, 'the account still signs in');
    const me = await api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken);
    assert.deepEqual(
      me.body.enrollments.filter((row: any) => row.status === 'active').map((row: any) => row.workspaceId),
      [workspaceB]
    );
  });
});
