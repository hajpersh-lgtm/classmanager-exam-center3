/*
 * R10 — authentication hardening regression tests.
 *
 * Two defects found by the R10 audit and fixed here:
 *
 *   1. The student sign-in answered a *fast* 401 for an unknown national code
 *      and a slow one (scrypt) for a known code with a wrong password. The
 *      Iranian national-code space is only 10^8 and its checksum is public, so
 *      that timing difference is a usable oracle for "is this person
 *      registered?". The fix verifies against a dummy hash on every path, so
 *      both answers cost one scrypt.
 *
 *   2. The sign-in limiters were keyed on (address, identifier-from-the-body).
 *      Rotating the email or the national code on every attempt therefore
 *      produced a fresh bucket each time, and one host could make unlimited
 *      guesses. The fix adds an address-only budget that is charged after a
 *      credential rejection, so it caps volume without throttling a classroom
 *      behind one NAT address that signs in successfully.
 *
 * Both are asserted through the real HTTP routes, not the service functions.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { FAILED_ATTEMPT_LIMIT } from '../modules/auth/rate-limit';

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'r10-auth-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'r10-auth-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_auth_r10_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** Runs `run` and reports how long it took, in milliseconds. */
async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const started = process.hrtime.bigint();
  const value = await run();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value };
}

test('R10 — sign-in hardening', async (t) => {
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

  /** A teacher with a complete profile, an active workspace and one class. */
  async function teacherWithClass() {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('r10auth');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'معلم R10',
      email,
      password,
      workspaceName: 'R10 workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const workspaceId = registered.body.workspace.id as string;
    const token = login.body.accessToken as string;
    const room = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name: 'کلاس R10' }, token);
    assert.equal(room.status, 201, JSON.stringify(room.body));
    return { token, workspaceId };
  }

  await t.test('an unknown national code costs one password verification, like a wrong password', async () => {
    const { token, workspaceId } = await teacherWithClass();
    const knownCode = helpers.fixtureNationalCode(500001);
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${workspaceId}/students`,
      { fullName: 'دانش‌آموز R10', nationalCode: knownCode, password: 'Student123' },
      token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await helpers.resetAuthLimits(ctx);

    const unknownCode = helpers.fixtureNationalCode(500002);
    const known = await timed(() =>
      helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: knownCode, password: 'WrongPassword1' })
    );
    const unknown = await timed(() =>
      helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: unknownCode, password: 'WrongPassword1' })
    );

    // Identical refusal either way: no "no such account" wording.
    assert.equal(known.value.status, 401, JSON.stringify(known.value.body));
    assert.equal(unknown.value.status, 401, JSON.stringify(unknown.value.body));
    assert.deepEqual(unknown.value.body, known.value.body, 'an unknown code and a wrong password must answer identically');

    // The oracle itself: scrypt (N=2^15) takes tens of milliseconds, so an
    // unknown code that skipped it would answer in a couple of milliseconds.
    assert.ok(
      unknown.ms >= 20,
      `an unknown national code answered in ${unknown.ms.toFixed(1)}ms: it must pay for a password verification, not skip it`
    );
    assert.ok(known.ms >= 20, `a wrong password answered in ${known.ms.toFixed(1)}ms: expected one scrypt`);
  });

  await t.test('one address cannot exceed its failure budget by rotating the identifier', async () => {
    await helpers.resetAuthLimits(ctx);
    // Every attempt uses a fresh email, so the (address, identifier) window
    // never fills and the per-account window is never charged twice.
    for (let attempt = 1; attempt <= FAILED_ATTEMPT_LIMIT; attempt += 1) {
      const res = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
        email: `r10-budget-${attempt}@example.com`,
        password: 'WrongPassword1'
      });
      assert.equal(res.status, 401, `attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }

    const blocked = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: 'r10-budget-fresh@example.com',
      password: 'WrongPassword1'
    });
    assert.equal(blocked.status, 429, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
  });

  await t.test('a successful sign-in is never charged against the address budget', async () => {
    await helpers.resetAuthLimits(ctx);
    // teacherWithClass() registers, activates and then signs in successfully.
    const { token } = await teacherWithClass();
    assert.ok(token);
    const rows = await ctx.dataSource.query(`SELECT key, count FROM auth_rate_limits WHERE key LIKE 'failed:%'`);
    assert.deepEqual(rows, [], 'a successful sign-in must not consume the address failure budget');
  });
});
