/*
 * R10-M2 — a failed-sign-in budget must not become a way to lock a victim out.
 *
 * R10 kept an account-wide *hard* limit of 30 attempts: anyone could spend that
 * budget from their own address and lock a named student out for 15 minutes.
 * R11 removes the lock and keeps three layered controls instead:
 *
 *   - a hard per-(address, identity) window (the guessing host is refused);
 *   - the address-wide failure budget (rotating the identifier does not help);
 *   - an account-wide failure counter that only adds a bounded delay, so the
 *     victim always signs in — at worst a couple of seconds later.
 *
 * These cases go through the real HTTP routes with a distinct X-Forwarded-For
 * per client, so "one address" and "another address" are real requests.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { loginDelayMs, loginDelayPolicy } from '../modules/auth/rate-limit';
import { nationalCodeHmac } from '../modules/auth/national-code';

// The deployment reads the client address from X-Forwarded-For behind a proxy;
// the suite sets the same switch so the per-address windows are exercised.
process.env.TRUST_PROXY = '1';
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'r11-m2-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'r11-m2-national-code-encryption-2026';
// Keep the refused paths fast here; the delay policy itself is asserted below
// with explicit values and one measured request.
process.env.AUTH_DELAY_AFTER = '4';
process.env.AUTH_DELAY_STEP_MS = '10';
process.env.AUTH_DELAY_MAX_MS = '100';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_auth_m2_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('R10-M2 — a victim can never be locked out by another address', async (t) => {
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

  const login = (nationalCode: string, password: string, ip: string) =>
    helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password }, undefined, {
      'x-forwarded-for': ip
    });

  let seed = 800000;
  /** A real student, created through the public routes, with a known password. */
  async function studentWithPassword() {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('m2');
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'معلم M2',
      email,
      password: 'Secret12345',
      workspaceName: 'M2 workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const teacherLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(teacherLogin.status, 201, JSON.stringify(teacherLogin.body));
    // A student is always registered into a class.
    const room = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${registered.body.workspace.id}/classes`,
      { name: 'کلاس M2' },
      teacherLogin.body.accessToken
    );
    assert.equal(room.status, 201, JSON.stringify(room.body));
    const code = helpers.fixtureNationalCode(seed);
    seed += 1;
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${registered.body.workspace.id}/students`,
      { fullName: 'دانش‌آموز M2', nationalCode: code, password: 'Student123' },
      teacherLogin.body.accessToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await helpers.resetAuthLimits(ctx);
    return { code, password: 'Student123' };
  }

  await t.test('the guessing address is refused, the owner is not', async () => {
    const { code, password } = await studentWithPassword();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = await login(code, 'WrongPassword1', '198.51.100.10');
      assert.equal(res.status, 401, `attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    const blocked = await login(code, 'WrongPassword1', '198.51.100.10');
    assert.equal(blocked.status, 429, 'the eleventh attempt from the same address is refused');
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');

    // The same account, from another address: the victim still signs in. Under
    // the R10 account lock this answered 429 for the whole 15-minute window.
    const victim = await login(code, password, '198.51.100.11');
    assert.equal(victim.status, 201, 'the owner signs in from another address: ' + JSON.stringify(victim.body));

    const lock = await ctx.dataSource.query(`SELECT key FROM auth_rate_limits WHERE key LIKE '%:acct:%'`);
    assert.deepEqual(lock, [], 'there must be no account-wide lock bucket');
  });

  await t.test('several addresses cannot lock the account either', async () => {
    const { code, password } = await studentWithPassword();
    const addresses = ['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.4', '203.0.113.5'];
    for (const ip of addresses) {
      assert.equal((await login(code, 'WrongPassword1', ip)).status, 401, `${ip} is counted`);
    }
    const rows = await ctx.dataSource.query(`SELECT count AS hits FROM auth_rate_limits WHERE key LIKE 'acctfail:%'`);
    assert.equal(rows.length, 1, 'one account-wide counter, keyed by the HMAC identity');
    assert.equal(Number(rows[0].hits), 5, 'every rejected attempt is counted');

    const stillOpen = await login(code, password, '203.0.113.99');
    assert.equal(stillOpen.status, 201, 'a distributed attempt is slowed, never a lock');
  });

  await t.test('the delay grows with failures from one address and is capped', async () => {
    const { code } = await studentWithPassword();
    const ip = '198.51.100.77';
    process.env.AUTH_DELAY_AFTER = '1';
    process.env.AUTH_DELAY_STEP_MS = '120';
    process.env.AUTH_DELAY_MAX_MS = '250';
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        assert.equal((await login(code, 'WrongPassword1', ip)).status, 401);
      }
      const started = process.hrtime.bigint();
      assert.equal((await login(code, 'WrongPassword1', ip)).status, 401);
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(elapsed >= 200, `the fifth attempt waited ${elapsed.toFixed(0)}ms: the delay must be applied`);
      assert.ok(elapsed < 2000, `the delay must stay bounded (${elapsed.toFixed(0)}ms)`);
    } finally {
      process.env.AUTH_DELAY_AFTER = '4';
      process.env.AUTH_DELAY_STEP_MS = '10';
      process.env.AUTH_DELAY_MAX_MS = '100';
    }
  });

  await t.test('a successful sign-in clears the counters for its source', async () => {
    const { code, password } = await studentWithPassword();
    const ip = '198.51.100.55';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await login(code, 'WrongPassword1', ip)).status, 401);
    }
    assert.equal((await login(code, password, ip)).status, 201);

    const sourceKey = `student:${ip}:nc:${nationalCodeHmac(code)}`;
    const rows = await ctx.dataSource.query(
      `SELECT key FROM auth_rate_limits WHERE key LIKE 'acctfail:%' OR key = $1`,
      [sourceKey]
    );
    assert.deepEqual(rows, [], 'both the source window and the account counter are cleared');
  });

  await t.test('refusals never reveal whether an account exists', async () => {
    const { code } = await studentWithPassword();
    const known = await login(code, 'WrongPassword1', '192.0.2.10');
    const unknown = await login(helpers.fixtureNationalCode(987654), 'WrongPassword1', '192.0.2.11');
    assert.equal(known.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(unknown.body, known.body, 'an unknown code and a wrong password answer identically');
  });

  await t.test('the delay policy is bounded and configurable', () => {
    const policy = { after: 3, stepMs: 100, maxMs: 250, accountSoftLimit: 5 };
    assert.equal(loginDelayMs(0, 0, policy), 0);
    assert.equal(loginDelayMs(2, 0, policy), 0, 'no delay below the threshold');
    assert.equal(loginDelayMs(3, 0, policy), 100);
    assert.equal(loginDelayMs(4, 0, policy), 200);
    assert.equal(loginDelayMs(10, 0, policy), 250, 'the ceiling is never exceeded');
    assert.equal(loginDelayMs(3, 5, policy), 200, 'the account-wide counter adds one step');
    assert.equal(loginDelayMs(3, 5, { ...policy, maxMs: 0 }), 0, 'a zero ceiling disables the delay');

    // The live policy reads the environment and clamps nonsense to safe values.
    process.env.AUTH_DELAY_MAX_MS = '999999';
    assert.ok(loginDelayPolicy().maxMs <= 10000, 'an absurd ceiling is clamped');
    process.env.AUTH_DELAY_MAX_MS = 'not-a-number';
    assert.equal(loginDelayPolicy().maxMs, 2000, 'a malformed value falls back to the default');
    process.env.AUTH_DELAY_MAX_MS = '100';
  });
});
