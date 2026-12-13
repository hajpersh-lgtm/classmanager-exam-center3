import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Client } from 'pg';

/**
 * R10-L4 / R11 — `npm run migrate` must not apply migrations to a real database
 * just because DATABASE_URL was exported.
 *
 * The policy under test is one rule with no environment escape hatch: only a
 * target whose *database name* proves it is disposable (`*_test` / `*_ci`,
 * parsed from a well-formed URL) may migrate without `CMEC_MIGRATE_CONFIRM=yes`.
 * `NODE_ENV=development` and `CMEC_ENV=development|test` no longer bypass the
 * gate, and anything the URL parser cannot read fails closed.
 *
 * Every refusal must happen before a connection is opened; the socket-counting
 * case below proves that directly instead of inferring it from an error code.
 */
const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://localhost:55432/cmec_test';
const RUNNER = path.join(__dirname, '..', 'database', 'run-migrations.js');
const suffix = `${process.pid}_${randomBytes(3).toString('hex')}`;
const TEST_DB = `cmec_gate_${suffix}_test`;
const CI_DB = `cmec_gate_${suffix}_ci`;
const PROD_DB = `cmec_gate_${suffix}_prod`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

function run(databaseUrl: string, overrides: Record<string, string | undefined>) {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl };
  for (const key of ['NODE_ENV', 'CMEC_ENV', 'CMEC_MIGRATE_CONFIRM', 'APP_ORIGIN', 'TRUST_PROXY']) delete env[key];
  Object.assign(env, overrides);
  return spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', env, timeout: 60000 });
}

/** A URL that cannot resolve, so any connection attempt fails immediately. */
const UNREACHABLE = 'postgres://gate:gate@127.0.0.1:1/';

test('the gate refuses before connecting: every non-temporary target needs confirmation', () => {
  const realTarget = `${UNREACHABLE}cmec_real_prod`;

  // production and staging: refused.
  for (const env of [{ NODE_ENV: 'production' }, { CMEC_ENV: 'staging' }]) {
    const refused = run(realTarget, env);
    assert.equal(refused.status, 2, refused.stderr || refused.stdout);
    assert.match(refused.stderr, /Refusing to apply migrations/);
    assert.doesNotMatch(refused.stderr, /ECONNREFUSED/, 'the refusal must not depend on reaching the target');
  }

  // A development/test identity is not an escape hatch any more.
  for (const env of [
    { CMEC_ENV: 'development' },
    { CMEC_ENV: 'test' },
    { NODE_ENV: 'development' },
    { NODE_ENV: 'test' },
    { NODE_ENV: 'development', CMEC_ENV: 'development' }
  ]) {
    const refused = run(realTarget, env);
    assert.equal(refused.status, 2, JSON.stringify(env) + ': ' + (refused.stderr || refused.stdout));
    assert.match(refused.stderr, /Refusing to apply migrations/);
    assert.match(refused.stderr, /cmec_real_prod/, 'the message names the database it refused');
  }

  // Names that merely look temporary are not.
  for (const name of ['_test', '_ci', 'test', 'mydb_test2', 'cmec_prod_test_old', 'MYDB_TEST', 'mydb-test']) {
    const refused = run(`${UNREACHABLE}${name}`, { CMEC_ENV: 'development' });
    assert.equal(refused.status, 2, `${name}: ${refused.stderr || refused.stdout}`);
    assert.match(refused.stderr, /Refusing to apply migrations/, `${name} must not be treated as temporary`);
  }

  // An unparseable URL is a configuration error, not a temporary database.
  for (const url of ['not-a-url', 'mysql://user:pass@127.0.0.1:3306/db_test', `${UNREACHABLE}`]) {
    const refused = run(url, { NODE_ENV: 'production' });
    assert.equal(refused.status, 2, `${url}: ${refused.stderr || refused.stdout}`);
    assert.match(refused.stderr, /not a usable PostgreSQL URL/);
    assert.doesNotMatch(refused.stderr, /ECONNREFUSED/);
  }

  // The two allowed shapes get past the gate: the run then fails on the
  // connection itself, which is exactly the proof that it was not refused.
  for (const name of ['cmec_unit_test', 'cmec_unit_ci']) {
    const allowed = run(`${UNREACHABLE}${name}`, { NODE_ENV: 'production' });
    assert.equal(allowed.status, 1, `${name}: ${allowed.stderr || allowed.stdout}`);
    assert.doesNotMatch(allowed.stderr, /Refusing to apply migrations/);
    assert.match(allowed.stderr, /Migration failed/);
  }

  // A broken CMEC_ENV still stops the run before anything else.
  const unknown = run(realTarget, { CMEC_ENV: 'prodution', CMEC_MIGRATE_CONFIRM: 'yes' });
  assert.equal(unknown.status, 2, unknown.stderr || unknown.stdout);
  assert.match(unknown.stderr, /CMEC_ENV="prodution"/);
});

/**
 * TNTcloud reaches PostgreSQL over the Unix socket only, and libpq expresses
 * that as an empty host plus `?host=%2Fvar%2Frun%2Fpostgresql`. The gate must
 * parse that documented form instead of refusing it — and must stay exactly as
 * strict about everything else: the database name still decides, and a `host`
 * parameter that is not an absolute socket directory is not a socket.
 */
test('the gate accepts the socket-only URL TNTcloud uses, and nothing looser', () => {
  const socket = (database: string, host = '%2Fvar%2Frun%2Fpostgresql') =>
    `postgresql://xdars_exam_app:gate@/${database}?host=${host}&port=5432`;

  // The documented production shape: refused without the operator's decision,
  // and the refusal names the database it would have migrated.
  for (const env of [{}, { NODE_ENV: 'production' }, { CMEC_ENV: 'development' }]) {
    const refused = run(socket(PROD_DB), env);
    assert.equal(refused.status, 2, JSON.stringify(env) + ': ' + (refused.stderr || refused.stdout));
    assert.match(refused.stderr, /Refusing to apply migrations/);
    assert.match(refused.stderr, new RegExp(PROD_DB));
    assert.doesNotMatch(refused.stderr, /not a usable PostgreSQL URL/, 'the socket form is a usable URL');
    assert.doesNotMatch(refused.stderr, /ENOENT|ECONNREFUSED/, 'the refusal must not depend on reaching the socket');
  }

  // The same socket target with the explicit confirmation gets past the gate and
  // fails only on the connection (no server listens on the default socket here).
  const confirmed = run(socket(PROD_DB), { CMEC_MIGRATE_CONFIRM: 'yes' });
  assert.equal(confirmed.status, 1, confirmed.stderr || confirmed.stdout);
  assert.doesNotMatch(confirmed.stderr, /Refusing to apply migrations/);
  assert.match(confirmed.stderr, /Migration failed/);

  // A throwaway name is disposable in the socket form too ...
  for (const name of [TEST_DB, CI_DB]) {
    const temporary = run(socket(name), { NODE_ENV: 'production' });
    assert.equal(temporary.status, 1, `${name}: ${temporary.stderr || temporary.stdout}`);
    assert.doesNotMatch(temporary.stderr, /Refusing to apply migrations/);
  }
  // ... but only an exact *_test / *_ci name.
  const lookalike = run(socket('cmec_prod_test_old'), {});
  assert.equal(lookalike.status, 2, lookalike.stderr || lookalike.stdout);
  assert.match(lookalike.stderr, /Refusing to apply migrations/);

  // An empty host needs the `host` parameter to name an absolute socket
  // directory. Empty, relative and control-character values are not sockets,
  // so the target has no reachable server and fails closed.
  for (const host of ['', 'relative-socket', '%2Fvar%2Frun%2Fpostgresql%0A', '%20%2Fvar%2Frun%2Fpostgresql']) {
    const refused = run(socket(PROD_DB, host), { CMEC_MIGRATE_CONFIRM: 'yes' });
    assert.equal(refused.status, 2, `host=${host}: ${refused.stderr || refused.stdout}`);
    assert.match(refused.stderr, /not a usable PostgreSQL URL/);
  }

  // No database name is no target, in the socket form as well.
  const noDatabase = run('postgresql://gate@/?host=%2Fvar%2Frun%2Fpostgresql&port=5432', { CMEC_MIGRATE_CONFIRM: 'yes' });
  assert.equal(noDatabase.status, 2, noDatabase.stderr || noDatabase.stdout);
  assert.match(noDatabase.stderr, /not a usable PostgreSQL URL/);

  // A TCP host next to a socket parameter is still a usable URL (the database
  // name decides), so the gate refuses it for the right reason, not the parse.
  const mixed = run('postgresql://gate:gate@127.0.0.1:1/cmec_mixed_prod?host=%2Fvar%2Frun%2Fpostgresql', {});
  assert.equal(mixed.status, 2, mixed.stderr || mixed.stdout);
  assert.match(mixed.stderr, /Refusing to apply migrations/);
});

test('a confirmed socket-form run connects over the Unix socket the URL names', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-pgsock-'));
  const socketPath = path.join(directory, '.s.PGSQL.5432');
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const url = (database: string) => `postgresql://gate:gate@/${database}?host=${encodeURIComponent(directory)}&port=5432`;
  try {
    // Refused before the driver runs: the counter stays at zero.
    const refused = run(url(PROD_DB), { CMEC_ENV: 'development' });
    assert.equal(refused.status, 2, refused.stderr || refused.stdout);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(connections, 0, 'the gate must refuse a socket target before the driver connects');

    // With the operator's decision the URL is used as written: the driver opens
    // the Unix socket this test is listening on, which is the proof that the
    // percent-encoded `host` reaches it unchanged.
    const confirmed = run(url(PROD_DB), { CMEC_MIGRATE_CONFIRM: 'yes' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(connections >= 1, `a confirmed socket-form run must connect (status ${confirmed.status}): ${confirmed.stderr || confirmed.stdout}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a refused run opens no database socket, and a confirmed one does', async () => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const target = `postgres://gate:gate@127.0.0.1:${port}/cmec_socket_probe_prod`;
  try {
    const refused = run(target, { NODE_ENV: 'production', CMEC_ENV: 'development' });
    assert.equal(refused.status, 2, refused.stderr || refused.stdout);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(connections, 0, 'the gate must refuse before the driver opens a socket');

    // The probe is not simply deaf: with the explicit confirmation the runner
    // does try to connect to the same address.
    const confirmed = run(target, { NODE_ENV: 'production', CMEC_MIGRATE_CONFIRM: 'yes' });
    assert.notEqual(confirmed.status, 2, confirmed.stderr || confirmed.stdout);
    // spawnSync blocks this process's event loop, so the accepted socket is
    // reported only once the loop runs again.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(connections >= 1, 'a confirmed run must reach the network, so the counter above is meaningful');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a confirmed run and a temporary target apply the schema', async (t) => {
  const admin = new Client({ connectionString: withDatabase(BASE_URL, 'postgres') });
  try {
    await admin.connect();
  } catch (error: any) {
    // No test server available (a bare `node --test` without DATABASE_URL_TEST):
    // the gate itself is covered by the assertions above, which need no server.
    t.skip(`no test database reachable (${error?.code || error?.message})`);
    return;
  }
  try {
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${CI_DB}`);
    await admin.query(`CREATE DATABASE ${PROD_DB}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
    return;
  }
  t.after(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${CI_DB} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${PROD_DB} WITH (FORCE)`);
    await admin.end();
  });

  const prodUrl = withDatabase(BASE_URL, PROD_DB);
  /** Reads the *target* database, not the admin connection. */
  const migrationsTable = async () => {
    const client = new Client({ connectionString: prodUrl });
    await client.connect();
    try {
      const result = await client.query(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'migrations'`
      );
      return Number(result.rows[0].n);
    } finally {
      await client.end();
    }
  };

  // A real-looking production target with no confirmation: refused, and the
  // schema is left untouched.
  const refused = run(prodUrl, { NODE_ENV: 'production', APP_ORIGIN: 'https://exam.xdars.ir', TRUST_PROXY: '1' });
  assert.equal(refused.status, 2, refused.stderr || refused.stdout);
  assert.match(refused.stderr, /Refusing to apply migrations/);

  // The R10 loophole: a development identity pointed at a real database.
  for (const env of [{ CMEC_ENV: 'development' }, { CMEC_ENV: 'test' }, { NODE_ENV: 'development' }]) {
    const bypass = run(prodUrl, env);
    assert.equal(bypass.status, 2, JSON.stringify(env) + ': ' + (bypass.stderr || bypass.stdout));
    assert.match(bypass.stderr, /Refusing to apply migrations/);
  }
  assert.equal(await migrationsTable(), 0, 'a refused run must not create the migrations table');

  // The same target with the explicit confirmation applies the schema.
  const confirmed = run(prodUrl, {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://exam.xdars.ir',
    TRUST_PROXY: '1',
    CMEC_MIGRATE_CONFIRM: 'yes'
  });
  assert.equal(confirmed.status, 0, confirmed.stderr || confirmed.stdout);
  assert.ok((await migrationsTable()) > 0, 'a confirmed run applies the schema');

  // Both throwaway shapes never need the confirmation, even under
  // NODE_ENV=production, so CI and the suites are unaffected.
  for (const name of [TEST_DB, CI_DB]) {
    const temporary = run(withDatabase(BASE_URL, name), {
      NODE_ENV: 'production',
      APP_ORIGIN: 'https://exam.xdars.ir',
      TRUST_PROXY: '1'
    });
    assert.equal(temporary.status, 0, `${name}: ${temporary.stderr || temporary.stdout}`);
  }
});
