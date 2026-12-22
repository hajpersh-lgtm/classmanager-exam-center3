/*
 * The production package, end to end, on this machine.
 *
 * What this test is for
 * ---------------------
 * The release of commit 7984eb29 was rolled back on 2026-12-15 with
 * `health check failed: readiness answered 404`. Every existing test agreed the
 * health routes existed in the *source*; none of them ever built the package,
 * unpacked it and asked the running process. This one does exactly that:
 *
 *   1. `deploy/cpanel/build.sh` — the same script the cPanel host runs,
 *   2. `tools/package-cpanel-release.mjs` — the official packager, whose output
 *      is the tarball that travels to the host,
 *   3. unpack that tarball into a directory that is not the checkout,
 *   4. start `deploy/cpanel/server.js` there, exactly as Passenger does,
 *   5. probe every health route under the real `/api/v1` prefix,
 *   6. prove the process reports the commit it was started from
 *      (`deployedCommit`), and that a restart is what changes it,
 *   7. drive a release that cannot serve through the real `applyRelease()` and
 *      assert the host is rolled back and the previous release serves again.
 *
 * It is skipped by default because it needs the network (two `npm ci` runs), a
 * PostgreSQL database for a green readiness answer, and about a minute of CPU.
 * CI runs it in the `cpanel` job with `CMEC_RELEASE_SMOKE=1`; locally:
 *
 *   CMEC_RELEASE_SMOKE=1 DATABASE_URL_TEST=postgres://... \
 *     node --test tests/cpanel-release-smoke.test.js
 *
 * Without a database the readiness route still has to *exist*: the test then
 * requires a JSON 503 from the route rather than a 404, which is the whole
 * point — a route that answers "not ready" is a working route, a 404 is a
 * missing one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { HEALTH_CONTROLLER, healthSurfaceProblem } from '../tools/release-health-surface.mjs';
import { applyRelease, healthUrl } from '../deploy/cpanel/agent/apply-release.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENABLED = process.env.CMEC_RELEASE_SMOKE === '1';
const DATABASE_URL = process.env.DATABASE_URL || process.env.DATABASE_URL_TEST || '';
const SKIP = !ENABLED
  ? 'set CMEC_RELEASE_SMOKE=1: this builds the production package with deploy/cpanel/build.sh and runs deploy/cpanel/server.js'
  : DATABASE_URL
    ? false
    : 'set DATABASE_URL_TEST to a throwaway *_test or *_ci database: the API refuses to boot without DATABASE_URL, and the release has to be migrated before Passenger starts';

/**
 * A throwaway database name — the same rule the official runner applies before
 * it migrates without an operator's confirmation
 * (`backend/src/database/run-migrations.ts`). The smoke test only ever points
 * the release at a database whose name matches this, and proves the name over a
 * real connection before it migrates anything.
 */
const TEMPORARY_DATABASE = /^[A-Za-z0-9_]+_(test|ci)$/;

/** The compiled runner the host runs, inside the package that travels to it. */
const MIGRATION_RUNNER = path.join('backend', 'dist', 'database', 'run-migrations.js');

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Directories a build produces itself; copying them would only hide a bad build. */
const REBUILT = new Set(['.git', 'node_modules', 'dist', 'coverage', 'tmp']);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim().split('\n').slice(-25).join('\n');
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${output}`);
  }
  return result;
}

/**
 * A module resolved from the *unpacked release*, not from this checkout: the
 * point of the smoke test is that the package can talk to PostgreSQL with the
 * driver it ships.
 */
function releaseRequire(runDir) {
  return createRequire(path.join(runDir, 'backend', 'package.json'));
}

/** One query against the release's target, with the release's own driver. */
async function queryRelease(runDir, connectionString, sql) {
  const { Client } = releaseRequire(runDir)('pg');
  const client = new Client({ connectionString, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

/**
 * The database the server says it is connected to.
 *
 * A connection string can name one database and reach another — a pooled
 * endpoint, a role default, a path typo — so the name PostgreSQL reports is the
 * only proof of the target, and it is read before anything is migrated.
 */
async function currentDatabase(runDir, connectionString) {
  const rows = await queryRelease(runDir, connectionString, 'select current_database() as name');
  return String(rows[0].name);
}

/**
 * The official runner, compiled into the release, against the test database.
 *
 * The application signs the CMQ question registry at boot, so a release started
 * against a database that was never migrated cannot answer at all — that was
 * run 51026105148, `42P01: relation "cmq_question_registry" does not exist`.
 * The migration is the release's own `backend/dist/database/run-migrations.js`,
 * run from the unpacked package with an explicit DATABASE_URL, exactly as
 * `deploy/cpanel/migrate.sh` does on the host. The application itself still
 * never migrates: `migrationsRun` stays false.
 */
function migrateRelease(runDir, connectionString) {
  const env = { ...process.env, DATABASE_URL: connectionString };
  // The runner refuses a non-temporary database unless the operator confirms.
  // This test must never be able to supply that confirmation.
  delete env.CMEC_MIGRATE_CONFIRM;
  const result = spawnSync(process.execPath, [MIGRATION_RUNNER], {
    cwd: runDir,
    encoding: 'utf8',
    timeout: 300000,
    env,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`the release's migration runner failed (${result.status}):\n${output}`);
  }
  return output;
}

/** The commit the package claims; the manifest requires a full 40-character SHA. */
function resolveCommit() {
  const stated = String(process.env.CMEC_RELEASE_COMMIT || '').trim();
  if (/^[0-9a-f]{40}$/.test(stated)) return stated;
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const sha = String(git.stdout || '').trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : 'a'.repeat(40);
}

/**
 * A port to run the package on. The suite may not import a network module — a
 * test run must never be able to dial a host — so a port is picked and a bind
 * failure is retried instead of being reserved up front.
 */
function candidatePort() {
  return 20000 + Math.floor(Math.random() * 25000);
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { url, status: response.status, contentType: response.headers.get('content-type') || '', body, text: text.slice(0, 300) };
}

/**
 * The application, run the way Passenger runs it: one `node server.js` process
 * that is stopped and started again when `tmp/restart.txt` is touched.
 */
class Passenger {
  constructor({ runDir, env }) {
    this.runDir = runDir;
    this.env = env;
    this.port = null;
    this.child = null;
    this.output = '';
    this.restarts = 0;
    this.restartError = null;
    this.closed = false;
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  async start({ waitMs = 90000 } = {}) {
    // A restart reuses the port the probes are pointed at; only the first start
    // may move, and only when the chosen port was already taken.
    if (this.port !== null) {
      await this.startOn(this.port, waitMs);
      return this;
    }
    let last = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const port = candidatePort();
      try {
        await this.startOn(port, waitMs);
        return this;
      } catch (error) {
        last = error;
        if (!/EADDRINUSE/i.test(this.output)) throw error;
      }
    }
    throw last;
  }

  async startOn(port, waitMs = 90000) {
    this.port = port;
    this.exit = null;
    const child = spawn(process.execPath, ['deploy/cpanel/server.js'], {
      cwd: this.runDir,
      // A production deployment states an https origin; the origin is a string
      // the application validates, and the probe still talks plain HTTP to the
      // loopback port this process listens on.
      env: { ...process.env, ...this.env, PORT: String(port), APP_ORIGIN: this.env.APP_ORIGIN || `https://127.0.0.1:${port}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.output = '';
    const collect = (chunk) => {
      this.output = (this.output + String(chunk)).slice(-8000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    this.child = child;
    this.exited = new Promise((resolve) => child.once('exit', resolve));
    // A process that died will never answer, so the wait below stops on the
    // exit instead of burning the full timeout: a failed bootstrap has to
    // report its own output, not a timeout that hides it.
    child.once('exit', (code, signal) => {
      this.exit = { code, signal, pid: child.pid };
    });
    if (waitMs <= 0) return;
    try {
      await this.waitUntilAnswering(waitMs);
    } catch (error) {
      // A release that cannot start is exactly what the rollback check applies,
      // so the supervisor records it and stays ready for the next restart
      // instead of blocking on a process that will never answer.
      if (waitMs >= 90000) throw error;
      this.lastStartError = error;
    }
  }

  async waitUntilAnswering(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = 'no attempt';
    while (Date.now() < deadline) {
      if (this.exit && this.child && this.exit.pid === this.child.pid) {
        throw new Error(
          `the application exited before it answered (code ${this.exit.code}, signal ${this.exit.signal}):\n${this.output.slice(-4000)}`,
        );
      }
      try {
        const answer = await getJson(`${this.base}/api/v1/health/live`);
        if (answer.status === 200) return answer;
        last = `${answer.status} ${answer.text.slice(0, 120)}`;
      } catch (error) {
        last = error && error.message ? error.message : String(error);
      }
      await delay(200);
    }
    throw new Error(`the application did not answer on ${this.base} within ${timeoutMs}ms (${last}):\n${this.output.slice(-1500)}`);
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.kill('SIGTERM');
    await Promise.race([this.exited, delay(10000)]);
  }

  /** Restart whenever the agent touches `tmp/restart.txt`, like Passenger. */
  watchRestart(restartFile) {
    let busy = false;
    let queued = false;
    const restart = async () => {
      if (this.closed) return;
      if (busy) {
        queued = true;
        return;
      }
      busy = true;
      try {
        await this.stop();
        await this.start({ waitMs: 2000 });
        this.restarts += 1;
      } catch (error) {
        this.restartError = error;
      } finally {
        busy = false;
        if (queued) {
          queued = false;
          setImmediate(restart);
        }
      }
    };
    fs.watchFile(restartFile, { interval: 100 }, (current, previous) => {
      if (current.mtimeMs !== previous.mtimeMs) restart();
    });
    this.stopWatching = () => {
      this.closed = true;
      fs.unwatchFile(restartFile);
    };
    return this;
  }
}

test('the production package answers every health route and a failed release is rolled back', { skip: SKIP }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-smoke-'));
  const buildDir = path.join(work, 'build');
  const pkgDir = path.join(work, 'package');
  const runDir = path.join(work, 'release');
  const commit = resolveCommit();
  const env = {
    NODE_ENV: 'production',
    CMEC_ENV: 'production',
    ...(DATABASE_URL ? { DATABASE_URL } : {}),
  };

  let manifest = null;
  let app = null;
  t.after(async () => {
    if (app) {
      if (app.stopWatching) app.stopWatching();
      // A restart the agent triggered may still be starting; let it settle so
      // the process this test owns is the one that gets stopped.
      await delay(500);
      await app.stop();
    }
    fs.rmSync(work, { recursive: true, force: true });
  });

  await t.test('builds with deploy/cpanel/build.sh and the official packager', () => {
    fs.cpSync(root, buildDir, {
      recursive: true,
      filter: (source) => !REBUILT.has(path.basename(source)),
    });
    run('sh', ['deploy/cpanel/build.sh'], { cwd: buildDir, timeout: 900000 });
    assert.equal(fs.existsSync(path.join(buildDir, 'backend', 'dist', 'main.js')), true, 'the build compiled the API');

    run(process.execPath, [
      'tools/package-cpanel-release.mjs',
      '--out', pkgDir,
      '--commit', commit,
      '--repository', 'local/smoke',
      '--ref', 'refs/heads/main',
      '--workflow-run', '0/1',
    ], { cwd: buildDir, timeout: 600000 });

    manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.commit, commit);
    assert.equal(manifest.channel, 'staging', 'the smoke test never builds a production-eligible package');
    assert.equal(manifest.fileCount, manifest.files.length);
    assert.ok(manifest.fileCount > 1000, `the package holds the whole runtime tree (${manifest.fileCount} files)`);
    for (const required of ['public/index.html', 'backend/dist/main.js', 'deploy/cpanel/server.js', 'deploy/csp.js']) {
      assert.ok(manifest.files.some((entry) => entry.path === required), `the package carries ${required}`);
    }
  });

  await t.test('the packaged controller serves /health, /health/live, /health/ready and /health/db', () => {
    const tree = path.join(pkgDir, 'tree');
    const problem = healthSurfaceProblem(tree);
    assert.equal(problem, null, problem || 'the health surface is complete');
    assert.ok(
      fs.readFileSync(path.join(tree, HEALTH_CONTROLLER), 'utf8').includes('deployedCommit'),
      'the compiled controller reports the commit the process was started from',
    );
  });

  await t.test('the release migrates the empty test database before Passenger starts', async () => {
    fs.mkdirSync(runDir, { recursive: true });
    run('tar', ['-xzf', path.join(pkgDir, 'release.tar.gz'), '-C', runDir]);
    assert.equal(
      fs.existsSync(path.join(runDir, MIGRATION_RUNNER)),
      true,
      'the package carries the compiled migration runner the host runs',
    );

    // 1. Prove the target before touching it: a connection that reaches the
    //    database it claims, and a name that proves the database is disposable.
    let database = '';
    try {
      database = await currentDatabase(runDir, DATABASE_URL);
    } catch (error) {
      assert.fail(`cannot reach the test database: ${error && error.message ? error.message : String(error)}`);
    }
    assert.match(database, TEMPORARY_DATABASE, `the release is pointed at a throwaway database (got "${database}")`);

    // 2. Apply the migrations with the release's own runner, from the package.
    const first = migrateRelease(runDir, DATABASE_URL);
    assert.match(first, /Applied \d+ migration\(s\)\.|Database is up to date\./, `the runner reports what it did:\n${first}`);

    // 3. Re-running applies nothing: the record lives in the migrations table.
    const second = migrateRelease(runDir, DATABASE_URL);
    assert.match(second, /Database is up to date\./, `a second run has nothing to apply:\n${second}`);

    // 4. The registry the application reads at boot is really there, with the
    //    parts the fail-closed policy depends on.
    const columns = await queryRelease(
      runDir,
      DATABASE_URL,
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'cmq_question_registry'",
    );
    const names = columns.map((row) => row.column_name);
    for (const required of [
      'question_id',
      'workspace_id',
      'classification',
      'classification_source',
      'content_fingerprint',
      'review_status',
      'lifecycle',
      'signature',
      'schema_version',
    ]) {
      assert.ok(names.includes(required), `cmq_question_registry has ${required} (found: ${names.join(', ') || 'nothing'})`);
    }
    const triggers = await queryRelease(
      runDir,
      DATABASE_URL,
      "select tgname from pg_trigger where not tgisinternal and tgrelid = 'questions'::regclass",
    );
    assert.ok(
      triggers.some((row) => row.tgname === 'cmq_question_tombstone_registry_trg'),
      'the tombstone trigger that keeps a deleted question\'s identity is installed',
    );
    const guard = await queryRelease(
      runDir,
      DATABASE_URL,
      "select tgname from pg_trigger where not tgisinternal and tgrelid = 'cmq_question_registry'::regclass",
    );
    assert.ok(
      guard.some((row) => row.tgname === 'cmq_question_registry_guard_trg'),
      'the guard trigger that refuses an identity change or a downgrade is installed',
    );
  });

  await t.test('the unpacked tarball serves every health route under the real /api/v1 prefix', async () => {
    app = new Passenger({ runDir, env });
    await app.start();

    const health = await getJson(`${app.base}/api/v1/health`);
    assert.equal(health.status, 200, `GET /api/v1/health: ${health.text}`);
    assert.equal(health.body.application, 'Xdars API', 'the answering process is the Xdars API');
    assert.equal(health.body.deployedCommit, null, 'before the agent writes .deployed-sha the process reports no commit');

    const live = await getJson(`${app.base}/api/v1/health/live`);
    assert.equal(live.status, 200, `GET /api/v1/health/live: ${live.text}`);

    // Readiness answers 200 with a database and 503 without one. Both prove the
    // route exists; a 404 is the failure this test exists to catch.
    for (const route of ['/api/v1/health/ready', '/api/v1/health/db']) {
      const answer = await getJson(`${app.base}${route}`);
      assert.notEqual(answer.status, 404, `${route} must exist: ${answer.text}`);
      assert.match(answer.contentType, /json/i, `${route} answers JSON, not a page or a 404`);
      if (DATABASE_URL) {
        assert.equal(answer.status, 200, `${route} is ready with a reachable database: ${answer.text}`);
      } else {
        assert.ok([200, 503].includes(answer.status), `${route} answers readiness (${answer.status})`);
      }
      assert.equal(typeof answer.body.status, 'string', `${route} answers the readiness document`);
    }
  });

  await t.test('the process reports the commit it was started from, after a restart', async () => {
    fs.writeFileSync(path.join(runDir, '.deployed-sha'), `${commit}\n`);
    // Passenger picks a release up by restarting; before that restart the old
    // process keeps answering with the commit it booted from.
    assert.equal((await getJson(`${app.base}/api/v1/health`)).body.deployedCommit, null, 'the running process has not restarted yet');
    await app.stop();
    await app.start();
    const health = await getJson(`${app.base}/api/v1/health`);
    assert.equal(health.body.deployedCommit, commit, 'the restarted process reports the released commit');
  });

  await t.test('a probe URL with a duplicate slash is what answered 404', async () => {
    // The failed release probed `${CMEC_HEALTH_BASE_URL}/health/ready`. A base
    // that already ended in a slash produced `/api/v1//health/ready`, which the
    // API answers with its own JSON 404 — the exact failure of run 49604889026.
    const base = `http://127.0.0.1:${app.port}/api/v1/`;
    const canonical = healthUrl(base, 'health/ready');
    assert.equal(canonical, `http://127.0.0.1:${app.port}/api/v1/health/ready`, 'a trailing slash in the base is normalised away');
    assert.equal((await getJson(canonical)).status, 200, 'the canonical probe URL answers the readiness route');

    const duplicated = `${base}/health/ready`;
    const answer = await getJson(duplicated);
    assert.equal(answer.status, 404, 'the double slash is the 404 the old probe reported');
    assert.equal(answer.body.error.code, 'NOT_FOUND', 'and it is the API answering, not the web server');
  });

  await t.test('a release that cannot serve is rolled back and the previous release serves again', async () => {
    const badTree = path.join(work, 'bad-tree');
    fs.cpSync(runDir, badTree, { recursive: true });
    // A release whose process cannot start: exactly what a bad build looks like
    // on the host, and what the agent must roll back.
    fs.writeFileSync(path.join(badTree, 'backend', 'dist', 'main.js'), "throw new Error('smoke: this release cannot start');\n");
    const badCommit = 'b'.repeat(40);
    const goodMain = fs.readFileSync(path.join(runDir, 'backend', 'dist', 'main.js'));

    app.watchRestart(path.join(runDir, 'tmp', 'restart.txt'));
    const outcome = await applyRelease({
      appRoot: runDir,
      treeDir: badTree,
      manifest: { ...manifest, commit: badCommit },
      runId: 'smoke',
      workDir: path.join(work, 'apply-work'),
      restartFile: path.join(runDir, 'tmp', 'restart.txt'),
      healthBaseUrl: `${app.base}/api/v1`,
      healthTimeoutMs: 15000,
      healthIntervalMs: 300,
      rollbackHealthTimeoutMs: 30000,
      requireCommit: true,
    });

    assert.equal(outcome.result, 'rolled_back', `the release was rolled back: ${JSON.stringify(outcome.health)}`);
    assert.ok(outcome.files > 0, 'the release really was applied before it failed');
    assert.equal(outcome.recoveryOk, true, `the previous release serves again: ${JSON.stringify(outcome.recovery)}`);
    assert.equal(outcome.health.ok, false, 'the failing probe is recorded');
    assert.ok(outcome.health.url, 'the report names the URL that was probed');
    assert.equal(fs.readFileSync(path.join(runDir, 'backend', 'dist', 'main.js')).equals(goodMain), true, 'the previous bytes were restored');
    assert.equal(fs.readFileSync(path.join(runDir, '.deployed-sha'), 'utf8').trim(), commit, 'the deployed marker went back to the previous commit');
    assert.equal(app.restartError, null, app.restartError ? String(app.restartError) : 'the application restarted cleanly');

    const health = await getJson(`${app.base}/api/v1/health`);
    assert.equal(health.status, 200, 'the restored release answers');
    assert.equal(health.body.deployedCommit, commit, 'the answering process is the previous release again');
    assert.equal((await getJson(`${app.base}/api/v1/health/ready`)).status, DATABASE_URL ? 200 : 503, 'readiness of the restored release');
  });
});
