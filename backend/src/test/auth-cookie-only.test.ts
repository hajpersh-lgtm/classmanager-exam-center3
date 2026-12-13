import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { sha256 } from '../modules/auth/password';

/**
 * R10-M3 — the staged move to cookie-only sessions.
 *
 * `AUTH_BEARER_TOKENS=0` keeps the access and refresh tokens out of the JSON
 * body while the httpOnly cookies keep working. Default (unset) still returns
 * them, so no existing Bearer client breaks. Both directions, plus CSRF,
 * refresh, logout, multi-session and expiry, are asserted here.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'cookie-only-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'cookie-only-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://localhost:55432/cmec_test';
const DB_NAME = `cmec_cookie_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

interface Jar { [name: string]: string }

function readJar(headers: Headers, jar: Jar) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attributes] = line.split(';');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    const expired = attributes.some((attribute) => /max-age=0/i.test(attribute.trim()));
    if (!value || expired) delete jar[name];
    else jar[name] = value;
  }
}

function cookieHeader(jar: Jar): string {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
}

test('cookie-only sessions work with the body tokens switched off', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: withDatabase(BASE_URL, 'postgres') });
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
  // `admin` is connected to the maintenance database (it creates and drops the
  // test database), so assertions on application tables need their own client.
  const sessionDb = new Client({ connectionString: testUrl });
  await sessionDb.connect();
  const savedFlag = process.env.AUTH_BEARER_TOKENS;
  t.after(async () => {
    if (savedFlag === undefined) delete process.env.AUTH_BEARER_TOKENS;
    else process.env.AUTH_BEARER_TOKENS = savedFlag;
    await ctx.app.close();
    await sessionDb.end();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  async function call(method: string, path: string, body: unknown, jar: Jar, extra: Record<string, string> = {}) {
    const response = await fetch(ctx.base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(Object.keys(jar).length ? { cookie: cookieHeader(jar) } : {}),
        ...extra
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    readJar(response.headers, jar);
    const text = await response.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: response.status, body: parsed };
  }

  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('cookieonly');
  const password = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'Cookie Only', email, password, workspaceName: 'Cookie Only workspace'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'Cookie', lastName: 'Only' });

  // ---- default: the existing Bearer contract is untouched -------------------
  delete process.env.AUTH_BEARER_TOKENS;
  const compatible = await call('POST', '/auth/teacher/login', { email, password }, {});
  assert.equal(compatible.status, 201, JSON.stringify(compatible.body));
  assert.ok(compatible.body.accessToken, 'default keeps the token in the body for existing clients');
  assert.ok(compatible.body.refreshToken);

  // ---- cookie-only: no token in the body, cookies still set -----------------
  process.env.AUTH_BEARER_TOKENS = '0';
  const jar: Jar = {};
  const login = await call('POST', '/auth/teacher/login', { email, password }, jar);
  assert.equal(login.status, 201, JSON.stringify(login.body));
  assert.equal(login.body.accessToken, undefined, 'the access token must not be in the body');
  assert.equal(login.body.refreshToken, undefined, 'the refresh token must not be in the body');
  assert.ok(login.body.csrfToken, 'the CSRF token stays available to the client');
  assert.ok(jar.cmec_at, 'the access cookie is set');
  assert.ok(jar.cmec_rt, 'the refresh cookie is set');
  assert.ok(jar.cmec_csrf, 'the readable CSRF cookie is set');

  const me = await call('GET', '/auth/me', undefined, jar);
  assert.equal(me.status, 200, JSON.stringify(me.body));

  // ---- CSRF: a cookie-authenticated write needs the double-submit token -----
  const withoutCsrf = await call('POST', '/auth/logout', {}, { ...jar });
  assert.equal(withoutCsrf.status, 403, 'a cookie write without the CSRF header must be refused');

  // ---- refresh with the cookie rotates the session --------------------------
  const refreshed = await call('POST', '/auth/refresh', {}, jar);
  assert.equal(refreshed.status, 201, JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.accessToken, undefined);
  assert.ok(jar.cmec_at);
  assert.equal((await call('GET', '/auth/me', undefined, jar)).status, 200);

  // ---- multi-session: a second login does not invalidate the first ----------
  const secondJar: Jar = {};
  const second = await call('POST', '/auth/teacher/login', { email, password }, secondJar);
  assert.equal(second.status, 201);
  assert.equal((await call('GET', '/auth/me', undefined, jar)).status, 200, 'first session still valid');
  assert.equal((await call('GET', '/auth/me', undefined, secondJar)).status, 200, 'second session valid');

  // ---- logout clears the cookies and revokes only that session --------------
  const csrf = jar.cmec_csrf;
  const logout = await call('POST', '/auth/logout', {}, jar, { 'x-csrf-token': csrf });
  assert.equal(logout.status, 201, JSON.stringify(logout.body));
  assert.equal(jar.cmec_at, undefined, 'logout clears the access cookie');
  assert.equal((await call('GET', '/auth/me', undefined, jar)).status, 401);
  assert.equal((await call('GET', '/auth/me', undefined, secondJar)).status, 200, 'the other session survives logout');

  // ---- expiry: a session past its expiry is refused -------------------------
  await sessionDb.query(
    `UPDATE refresh_sessions SET expires_at = now() - interval '1 minute' WHERE access_hash = $1`,
    [sha256(secondJar.cmec_at)]
  );
  const expired = await call('GET', '/auth/me', undefined, secondJar);
  assert.equal(expired.status, 401, 'an expired session must not authenticate');
});
