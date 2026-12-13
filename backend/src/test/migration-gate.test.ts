import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Client } from 'pg';

/**
 * R10-L4 — `npm run migrate` must not apply migrations to a real database just
 * because DATABASE_URL was exported. The runner requires an explicit
 * confirmation unless the target is a throwaway *_test database or the
 * environment is explicitly development/test. CI and the cPanel script keep
 * working (the script translates its own `--yes`).
 */
const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://localhost:55432/cmec_test';
const RUNNER = path.join(__dirname, '..', 'database', 'run-migrations.js');
const suffix = `${process.pid}_${randomBytes(3).toString('hex')}`;
const TEST_DB = `cmec_gate_${suffix}_test`;
const PROD_DB = `cmec_gate_${suffix}_prod`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

function run(databaseUrl: string, overrides: Record<string, string | undefined>) {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl };
  for (const key of ['NODE_ENV', 'CMEC_ENV', 'CMEC_MIGRATE_CONFIRM', 'APP_ORIGIN', 'TRUST_PROXY']) delete env[key];
  Object.assign(env, overrides);
  return spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', env, timeout: 60000 });
}

test('the migration runner refuses before connecting: no confirmation, unknown identity', () => {
  // The gate runs before the data source is built, so these assertions need no
  // reachable server at all.
  const unreachable = withDatabase(BASE_URL, 'cmec_gate_no_server_prod');
  const refused = run(unreachable, { NODE_ENV: 'production', APP_ORIGIN: 'https://exam.xdars.ir', TRUST_PROXY: '1' });
  assert.equal(refused.status, 2, refused.stderr || refused.stdout);
  assert.match(refused.stderr, /Refusing to apply migrations/);
  assert.doesNotMatch(refused.stderr, /ECONNREFUSED/, 'the refusal must not depend on reaching the target');

  const unknown = run(unreachable, { CMEC_ENV: 'prodution', CMEC_MIGRATE_CONFIRM: 'yes' });
  assert.equal(unknown.status, 2, unknown.stderr || unknown.stdout);
  assert.match(unknown.stderr, /CMEC_ENV="prodution"/);
});

test('a confirmed run and a *_test target apply the schema', async (t) => {
  const admin = new Client({ connectionString: withDatabase(BASE_URL, 'postgres') });
  try {
    await admin.connect();
  } catch (error: any) {
    // No test server available (a bare `node --test` without DATABASE_URL_TEST):
    // the gate itself is covered by the boot-path assertions below in CI.
    t.skip(`no test database reachable (${error?.code || error?.message})`);
    return;
  }
  try {
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${PROD_DB}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
    return;
  }
  t.after(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${PROD_DB} WITH (FORCE)`);
    await admin.end();
  });

  const prodUrl = withDatabase(BASE_URL, PROD_DB);

  // A real-looking production target with no confirmation: refused, and the
  // schema is left untouched.
  const refused = run(prodUrl, { NODE_ENV: 'production', APP_ORIGIN: 'https://exam.xdars.ir', TRUST_PROXY: '1' });
  assert.equal(refused.status, 2, refused.stderr || refused.stdout);
  assert.match(refused.stderr, /Refusing to apply migrations/);
  const untouched = await admin.query(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'migrations'`
  );
  assert.equal(untouched.rows[0].n, 0, 'a refused run must not create the migrations table');

  // The same target with the explicit confirmation applies the schema.
  const confirmed = run(prodUrl, {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://exam.xdars.ir',
    TRUST_PROXY: '1',
    CMEC_MIGRATE_CONFIRM: 'yes'
  });
  assert.equal(confirmed.status, 0, confirmed.stderr || confirmed.stdout);

  // A throwaway *_test database never needs the confirmation, even under
  // NODE_ENV=production, so CI and the suites are unaffected.
  const testTarget = run(withDatabase(BASE_URL, TEST_DB), { NODE_ENV: 'production', APP_ORIGIN: 'https://exam.xdars.ir', TRUST_PROXY: '1' });
  assert.equal(testTarget.status, 0, testTarget.stderr || testTarget.stdout);

  // An explicit development identity is also allowed without the flag.
  const development = run(withDatabase(BASE_URL, PROD_DB), { NODE_ENV: 'development', CMEC_ENV: 'development' });
  assert.equal(development.status, 0, development.stderr || development.stdout);

  // An unknown CMEC_ENV fails closed instead of being guessed around.
  const unknown = run(prodUrl, { CMEC_ENV: 'prodution', CMEC_MIGRATE_CONFIRM: 'yes' });
  assert.equal(unknown.status, 2, unknown.stderr || unknown.stdout);
  assert.match(unknown.stderr, /CMEC_ENV="prodution"/);
});
