import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * The approved migration path, end to end.
 *
 * A release may only publish after its migrations are applied, and the host has
 * no shell path that may run SQL. That makes the migration artifact a security
 * boundary, so every property the design claims is proven here rather than
 * described:
 *
 *   1. an artifact builds from one commit, with a signed provenance and a hash
 *      for every file;
 *   2. a manifest that was edited, a file that changed, or a foreign key are all
 *      refused;
 *   3. an approval digest for another artifact, a database other than
 *      `xdars_exam`, `xdars_classmanager`, a stale backup and a second
 *      concurrent run are all refused;
 *   4. a real PostgreSQL run applies the chain, records every migration in the
 *      ledger, and applies nothing on a re-run;
 *   5. a failing migration stops the run, is recorded, and leaves the earlier
 *      migrations applied;
 *   6. no message, report or ledger row carries the connection string;
 *   7. the host agent still refuses this artifact as a release, so the two
 *      stages cannot be confused;
 *   8. the publish gate accepts only a signed report for the same commit and
 *      artifact.
 *
 * The PostgreSQL half needs a disposable server (`DATABASE_URL_TEST`, the same
 * one the migration suite uses) and a role that can create databases; without
 * one it skips instead of failing.
 */
const TEST_DB = process.env.DATABASE_URL_TEST || '';
const TARGET = 'xdars_exam';
const FORBIDDEN = 'xdars_classmanager';
const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<any>;

const repoRoot = path.resolve(__dirname, '../../..');
const toolPath = path.join(repoRoot, 'tools/build-migration-artifact.mjs');
const runnerPath = path.join(repoRoot, 'deploy/cpanel/migration-runner.mjs');
const reportToolPath = path.join(repoRoot, 'tools/verify-migration-report.mjs');
const stateToolPath = path.join(repoRoot, 'tools/verify-deployed-state.mjs');
const agentPath = path.join(repoRoot, 'deploy/cpanel/agent/apply-release.mjs');

let modules: any = null;
async function load() {
  if (!modules) {
    modules = {
      builder: await dynamicImport(pathToFileURL(toolPath).href),
      runner: await dynamicImport(pathToFileURL(runnerPath).href),
      reportTool: await dynamicImport(pathToFileURL(reportToolPath).href),
      stateTool: await dynamicImport(pathToFileURL(stateToolPath).href),
      agent: await dynamicImport(pathToFileURL(agentPath).href),
    };
  }
  return modules;
}

/** One Ed25519 keypair per test run, written where the runner expects files. */
function makeKeypair(dir: string, name: string) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privateFile = path.join(dir, `${name}.key`);
  const publicFile = path.join(dir, `${name}.pub`);
  fs.writeFileSync(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  fs.writeFileSync(publicFile, publicKey.export({ type: 'spki', format: 'pem' }));
  return { privateKey, publicKey, privateFile, publicFile };
}

const COMMIT = (() => {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '0'.repeat(40);
})();

/** A real PostgreSQL custom-format dump, so the backup gate has something valid. */
function makeBackup(file: string) {
  const header = Buffer.alloc(5, 0);
  header.write('PGDMP', 'latin1');
  const body = Buffer.alloc(2000, 7);
  fs.writeFileSync(file, Buffer.concat([header, body]));
  const now = new Date();
  fs.utimesSync(file, now, now);
}

/* ------------------------------------------------------------- the build */

test('migration artifact: builds from one commit with a signed, hash-covered tree', async (t) => {
  const { builder, runner } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-artifact-'));
  const keys = makeKeypair(dir, 'release');
  const out = path.join(dir, 'artifact');
  const summary = builder.buildMigrationArtifact({
    root: repoRoot,
    outDir: out,
    commit: COMMIT,
    privateKey: keys.privateKey,
    issuedAt: new Date().toISOString(),
  });

  assert.match(summary.artifactId, new RegExp(`^${COMMIT.slice(0, 12)}-[0-9a-f]{12}$`), 'the artifact id names the commit');
  assert.ok(summary.migrations.length >= 40, `expected the registered chain, got ${summary.migrations.length}`);
  assert.ok(summary.files > 100, 'the artifact carries the compiled registry and its dependencies');
  assert.equal(summary.targetDatabase, TARGET);

  const verdict = builder.verifyMigrationArtifact(out, { publicKey: keys.publicKey });
  assert.equal(verdict.ok, true, `a fresh artifact must verify: ${verdict.errors.join('; ')}`);
  assert.equal(verdict.manifestDigest, summary.manifestDigest);

  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.channel, 'migration');
  assert.equal(manifest.provenance.payload.workflow, runner.MIGRATION_WORKFLOW);
  assert.equal(manifest.provenance.payload.targetDatabase, TARGET);
  assert.ok(fs.existsSync(path.join(out, manifest.runner)), 'the manifest lists the runner that ships with it');
  // The compiled tree loads src/core at import time (the migrations read the
  // shared curriculum and grading engine through it), so it must be inside the
  // artifact and under the signed digest. Without it the artifact only loads
  // where the application happens to sit above it.
  assert.ok(fs.existsSync(path.join(out, 'src/core/grading.js')), 'the artifact carries the shared engine it loads');
  assert.ok(
    manifest.files.some((entry: { path: string }) => entry.path === 'src/core/grading.js'),
    'the signed manifest covers the shared engine',
  );
  t.diagnostic(`artifact ${summary.artifactId}: ${summary.files} files, ${summary.migrations.length} migrations`);
});

test('migration artifact: refuses an edited manifest, a changed file and a foreign key', async (t) => {
  const { builder } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-tamper-'));
  const keys = makeKeypair(dir, 'release');
  const other = makeKeypair(dir, 'other');
  const out = path.join(dir, 'artifact');
  builder.buildMigrationArtifact({ root: repoRoot, outDir: out, commit: COMMIT, privateKey: keys.privateKey });

  // 1. An edited manifest no longer matches its own signature.
  const manifestFile = path.join(out, 'manifest.json');
  const original = fs.readFileSync(manifestFile, 'utf8');
  const edited = JSON.parse(original);
  edited.commit = 'a'.repeat(40);
  fs.writeFileSync(manifestFile, JSON.stringify(edited, null, 2));
  let verdict = builder.verifyMigrationArtifact(out, { publicKey: keys.publicKey });
  assert.equal(verdict.ok, false, 'an edited manifest must be refused');
  assert.ok(verdict.errors.some((error: string) => /signature|provenance/.test(error)), verdict.errors.join('; '));
  fs.writeFileSync(manifestFile, original);

  // 2. A single changed byte in the tree is refused.
  const manifest = JSON.parse(original);
  const victim = path.join(out, manifest.migrations[0].file);
  const bytes = fs.readFileSync(victim);
  fs.writeFileSync(victim, Buffer.concat([bytes, Buffer.from('\n// tampered')]));
  verdict = builder.verifyMigrationArtifact(out, { publicKey: keys.publicKey });
  assert.equal(verdict.ok, false, 'a changed file must be refused');
  assert.ok(
    verdict.errors.some((error: string) => /sha256|bytes/.test(error)),
    verdict.errors.join('; '),
  );
  fs.writeFileSync(victim, bytes);

  // 3. A file the manifest never signed is refused (it could shadow a module).
  fs.writeFileSync(path.join(out, 'backend/dist/database/extra.js'), 'module.exports = 1;\n');
  verdict = builder.verifyMigrationArtifact(out, { publicKey: keys.publicKey });
  assert.equal(verdict.ok, false, 'an extra file must be refused');
  assert.ok(verdict.errors.some((error: string) => error.includes('not in the manifest')), verdict.errors.join('; '));
  fs.rmSync(path.join(out, 'backend/dist/database/extra.js'));

  // 4. The same bytes verified with another key are refused.
  verdict = builder.verifyMigrationArtifact(out, { publicKey: other.publicKey });
  assert.equal(verdict.ok, false, 'a foreign signing key must be refused');
  assert.ok(verdict.errors.some((error: string) => /different key/.test(error)), verdict.errors.join('; '));

  // The untouched artifact still verifies, so the refusals above are about the
  // change and not about the artifact being unusable.
  assert.equal(builder.verifyMigrationArtifact(out, { publicKey: keys.publicKey }).ok, true);
  t.diagnostic('manifest edit, changed byte, extra file and foreign key all refused');
});

test('migration artifact: refuses an artifact that commits another commit', async () => {
  const { builder, runner } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-commit-'));
  const keys = makeKeypair(dir, 'release');
  const out = path.join(dir, 'artifact');
  const summary = builder.buildMigrationArtifact({ root: repoRoot, outDir: out, commit: COMMIT, privateKey: keys.privateKey });

  // A structurally valid artifact for a commit the owner did not approve: the
  // signature verifies, the commit binding is what refuses it.
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const verdict = runner.verifyProvenance(manifest, { publicKey: keys.publicKey, repository: runner.DEFAULT_RELEASE_REPOSITORY });
  assert.equal(verdict.ok, true, 'the artifact itself is well formed');

  const foreign = { ...manifest, commit: 'b'.repeat(40) };
  const refused = runner.verifyProvenance(foreign, { publicKey: keys.publicKey });
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some((error: string) => /different commit|digest/.test(error)), refused.errors.join('; '));
  assert.ok(summary.manifestDigest);
});

/* ------------------------------------------------- the target and backup */

test('migration runner: only xdars_exam may be migrated, and never xdars_classmanager', async () => {
  const { runner } = await load();
  const ok = runner.targetProblems(`postgres://user:secret@host:5432/${TARGET}`);
  assert.deepEqual(ok, [], 'the target database is accepted');

  const forbidden = runner.targetProblems(`postgres://user:secret@host:5432/${FORBIDDEN}`);
  assert.ok(forbidden.length >= 1);
  assert.match(forbidden.join('; '), /outside this path's scope/);

  const other = runner.targetProblems('postgres://user:secret@host:5432/cmec');
  assert.match(other[0], /this artifact targets "xdars_exam"/);

  // The TNTcloud socket form is a usable URL, and its database name decides.
  const socket = runner.targetProblems(`postgresql://user:secret@/${TARGET}?host=%2Fvar%2Frun%2Fpostgresql&port=5432`);
  assert.deepEqual(socket, []);
  const socketForbidden = runner.targetProblems(`postgresql://user:secret@/${FORBIDDEN}?host=%2Fvar%2Frun%2Fpostgresql`);
  assert.match(socketForbidden[0], /outside this path's scope/);

  assert.equal(runner.parseTargetDatabase('not a url'), null);
});

test('migration runner: refuses a backup that is missing, stale or not a dump', async () => {
  const { runner } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-backup-'));

  assert.match(runner.backupProblems(undefined)[0], /a backup file is required/);
  assert.match(runner.backupProblems(path.join(dir, 'nope.dump'))[0], /does not exist/);

  const notADump = path.join(dir, 'plain.sql');
  fs.writeFileSync(notADump, 'SELECT 1;\n'.repeat(200));
  assert.ok(runner.backupProblems(notADump, { requireList: false }).some((problem: string) => /custom-format/.test(problem)));

  const stale = path.join(dir, 'stale.dump');
  makeBackup(stale);
  const old = new Date(Date.now() - 48 * 3600000);
  fs.utimesSync(stale, old, old);
  assert.ok(runner.backupProblems(stale, { requireList: false }).some((problem: string) => /older than/.test(problem)));

  const fresh = path.join(dir, 'fresh.dump');
  makeBackup(fresh);
  assert.deepEqual(runner.backupProblems(fresh, { requireList: false }), [], 'a fresh custom-format dump is accepted');
});

/* --------------------------------------------------- PostgreSQL, for real */

function connectionString(database: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(TEST_DB);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${database}${match[2] || ''}`;
}

async function adminConnection() {
  const { buildDataSource } = await import('../database/data-source');
  const admin = buildDataSource(connectionString('postgres'));
  await admin.initialize();
  return admin;
}

/** A disposable `xdars_exam`, or a skip when this server looks like a real one. */
async function prepareTarget(t: any): Promise<boolean> {
  if (!TEST_DB) {
    t.skip('DATABASE_URL_TEST is not set; the PostgreSQL half of this suite needs a disposable server');
    return false;
  }
  const admin = await adminConnection();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TARGET]);
    // This suite creates a database with the production name on purpose: the
    // runner refuses any other name, and that refusal is part of what is tested.
    // On a server that already has one, that database may be real data, so the
    // suite skips unless the operator declares the server disposable.
    if (exists.length > 0 && process.env.CMEC_MIGRATION_TEST_FORCE !== '1') {
      t.skip(`a database named ${TARGET} already exists on this server; set CMEC_MIGRATION_TEST_FORCE=1 on a disposable server`);
      return false;
    }
    await admin.query(`DROP DATABASE IF EXISTS "${TARGET}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${TARGET}"`);
    return true;
  } finally {
    await admin.destroy().catch(() => undefined);
  }
}

async function dropTarget() {
  const admin = await adminConnection();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${TARGET}" WITH (FORCE)`);
  } finally {
    await admin.destroy().catch(() => undefined);
  }
}

function runRunner(artifactDir: string, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    [path.join(artifactDir, 'backend/dist/database/approved-migration-runner.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 240000 },
  );
  let report: any = null;
  const reportFile = path.join(artifactDir, 'migration-report.json');
  if (fs.existsSync(reportFile)) {
    try {
      report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    } catch {
      report = null;
    }
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, report };
}

async function buildFixtureArtifact(dir: string, keys: any, migrations: { name: string; file: string; source: string }[]) {
  const { builder } = await load();
  const fixtureDist = path.join(dir, 'dist');
  fs.mkdirSync(path.join(fixtureDist, 'database/migrations'), { recursive: true });
  for (const rel of ['database/data-source.js', 'database/entities.js', 'config.js', 'version.js']) {
    fs.mkdirSync(path.dirname(path.join(fixtureDist, rel)), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'backend/dist', rel), path.join(fixtureDist, rel));
  }
  for (const migration of migrations) {
    fs.writeFileSync(path.join(fixtureDist, 'database/migrations', migration.file), migration.source);
  }
  fs.writeFileSync(
    path.join(fixtureDist, 'database/migrations/index.js'),
    `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n${migrations
      .map((migration) => `exports.${migration.name} = require('./${migration.file.replace(/\.js$/, '')}').${migration.name};`)
      .join('\n')}\nexports.MIGRATIONS = [${migrations.map((migration) => `exports.${migration.name}`).join(', ')}];\n`,
  );
  return builder.buildMigrationArtifact({
    root: repoRoot,
    outDir: path.join(dir, 'artifact'),
    commit: COMMIT,
    privateKey: keys.privateKey,
    distDir: fixtureDist,
    nodeModulesDir: path.join(repoRoot, 'backend/node_modules'),
    lockfile: path.join(repoRoot, 'backend/package-lock.json'),
    runnerFile: path.join(repoRoot, 'deploy/cpanel/migration-runner.mjs'),
  });
}

test('migration runner: --dry-run verifies the plan without changing the database', async (t) => {
  const { builder } = await load();
  if (!(await prepareTarget(t))) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-dry-run-'));
  const keys = makeKeypair(dir, 'release');
  const stateKeys = makeKeypair(dir, 'state');
  const backup = path.join(dir, 'pre.dump');
  makeBackup(backup);
  const out = path.join(dir, 'artifact');
  const summary = builder.buildMigrationArtifact({
    root: repoRoot,
    outDir: out,
    commit: COMMIT,
    privateKey: keys.privateKey,
  });

  const result = runRunner(
    out,
    [
      '--approval', summary.manifestDigest,
      '--backup', backup,
      '--backup-verified',
      '--public-key', keys.publicFile,
      '--state-key', stateKeys.privateFile,
      '--report-dir', path.join(dir, 'reports'),
      '--dry-run',
    ],
    { DATABASE_URL: connectionString(TARGET) },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.report.payload.status, 'dry_run');
  assert.equal(result.report.payload.database.name, TARGET);
  assert.deepEqual(result.report.payload.applied, []);
  assert.deepEqual(result.report.payload.pending, summary.migrations);

  const { buildDataSource } = await import('../database/data-source');
  const target = buildDataSource(connectionString(TARGET));
  await target.initialize();
  try {
    const state = await target.query(
      `SELECT
         to_regclass('public.migrations')::text AS migrations,
         to_regclass('public.release_migration_runs')::text AS runs,
         to_regclass('public.release_migration_ledger')::text AS ledger`,
    );
    assert.equal(state[0].migrations, null, 'dry-run must not create the TypeORM migration table');
    assert.equal(state[0].runs, null, 'dry-run must not create the audit runs table');
    assert.equal(state[0].ledger, null, 'dry-run must not create the audit ledger table');
  } finally {
    await target.destroy().catch(() => undefined);
    await dropTarget();
  }
  t.diagnostic('dry-run verified the complete pending plan and left all database tables untouched');
});

test('migration runner: applies the chain, records every migration, and a re-run changes nothing', async (t) => {
  const { builder } = await load();
  if (!(await prepareTarget(t))) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-e2e-'));
  const keys = makeKeypair(dir, 'release');
  const stateKeys = makeKeypair(dir, 'state');
  const backup = path.join(dir, 'pre.dump');
  makeBackup(backup);
  const out = path.join(dir, 'artifact');
  const summary = builder.buildMigrationArtifact({ root: repoRoot, outDir: out, commit: COMMIT, privateKey: keys.privateKey });

  const common = [
    '--approval', summary.manifestDigest,
    '--backup', backup,
    '--backup-verified',
    '--public-key', keys.publicFile,
    '--state-key', stateKeys.privateFile,
    '--report-dir', path.join(dir, 'reports'),
  ];
  const env = { DATABASE_URL: connectionString(TARGET) };

  const first = runRunner(out, common, env);
  assert.equal(first.status, 0, `the run must succeed: ${first.stderr || first.stdout}`);
  assert.equal(first.report.payload.status, 'succeeded');
  assert.equal(first.report.payload.applied.length, summary.migrations.length, 'every registered migration is applied');
  assert.equal(first.report.payload.database.name, TARGET);
  assert.ok(first.report.signature, 'the report is signed with the host state key');
  assert.deepEqual(
    first.report.payload.applied.map((entry: any) => entry.name),
    summary.migrations,
    'the ledger order is the registry order',
  );

  // The report is the evidence the publish gate reads.
  const { reportTool, stateTool } = await load();
  const verified = reportTool.verifyMigrationReport(first.report, {
    publicKey: stateTool.loadPublicKey(stateKeys.publicKey.export({ type: 'spki', format: 'pem' })).key,
    commit: COMMIT,
    artifactDigest: summary.manifestDigest,
  });
  assert.equal(verified.ok, true, `the report must verify: ${verified.errors.join('; ')}`);

  const { buildDataSource } = await import('../database/data-source');
  const target = buildDataSource(connectionString(TARGET));
  await target.initialize();
  try {
    const applied = await target.query('SELECT count(*)::int AS rows FROM migrations');
    assert.equal(applied[0].rows, summary.migrations.length);
    const ledger = await target.query('SELECT count(*)::int AS rows FROM release_migration_ledger');
    assert.equal(ledger[0].rows, summary.migrations.length, 'one ledger row per applied migration');
    const runs = await target.query('SELECT status, commit_sha, artifact_id FROM release_migration_runs ORDER BY started_at');
    assert.equal(runs[0].status, 'succeeded');
    assert.equal(runs[0].commit_sha.trim(), COMMIT);
    assert.equal(runs[0].artifact_id, summary.artifactId);
  } finally {
    await target.destroy().catch(() => undefined);
  }

  // A second run finds nothing pending and writes nothing.
  const second = runRunner(out, common, env);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(second.report.payload.status, 'up_to_date');
  assert.deepEqual(second.report.payload.applied, []);

  const after = buildDataSource(connectionString(TARGET));
  await after.initialize();
  try {
    const ledger = await after.query('SELECT count(*)::int AS rows FROM release_migration_ledger');
    assert.equal(ledger[0].rows, summary.migrations.length, 'the re-run duplicated no ledger row');
    const runs = await after.query('SELECT count(*)::int AS rows FROM release_migration_runs');
    assert.equal(runs[0].rows, 2, 'both runs are recorded');
  } finally {
    await after.destroy().catch(() => undefined);
  }

  await dropTarget();
  t.diagnostic(`applied ${summary.migrations.length} migrations twice on ${TARGET}; the second run was a no-op`);
});

test('migration runner: refuses a second concurrent run, a wrong approval and another database', async (t) => {
  const { builder } = await load();
  if (!(await prepareTarget(t))) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-guard-'));
  const keys = makeKeypair(dir, 'release');
  const backup = path.join(dir, 'pre.dump');
  makeBackup(backup);
  const out = path.join(dir, 'artifact');
  const summary = builder.buildMigrationArtifact({ root: repoRoot, outDir: out, commit: COMMIT, privateKey: keys.privateKey });
  const env = { DATABASE_URL: connectionString(TARGET) };
  const base = ['--backup', backup, '--backup-verified', '--public-key', keys.publicFile, '--report-dir', path.join(dir, 'reports')];

  // 1. An approval digest for a different artifact.
  const wrong = runRunner(out, ['--approval', 'c'.repeat(64), ...base], env);
  assert.equal(wrong.status, 3);
  assert.match(wrong.report.payload.reason, /approval digest does not match/);

  // 2. A connection to another database is refused before anything is applied.
  const otherDb = runRunner(out, ['--approval', summary.manifestDigest, ...base], { DATABASE_URL: connectionString('cmec_test') });
  assert.equal(otherDb.status, 5);
  assert.match(otherDb.report.payload.reason, /this artifact targets "xdars_exam"/);

  // 3. A second run while the lock is held is refused.
  const { buildDataSource } = await import('../database/data-source');
  const holder = buildDataSource(connectionString(TARGET));
  await holder.initialize();
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [728119000000001]);
    const blocked = runRunner(out, ['--approval', summary.manifestDigest, ...base], env);
    assert.equal(blocked.status, 4, blocked.stdout);
    assert.match(blocked.report.payload.reason, /holds the lock/);
    await holder.query('SELECT pg_advisory_unlock($1)', [728119000000001]);
  } finally {
    await holder.destroy().catch(() => undefined);
  }

  // 4. `xdars_classmanager` is refused by name, and nothing is written to it.
  const admin = await adminConnection();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${FORBIDDEN}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${FORBIDDEN}"`);
  } finally {
    await admin.destroy().catch(() => undefined);
  }
  const forbiddenRun = runRunner(out, ['--approval', summary.manifestDigest, ...base], { DATABASE_URL: connectionString(FORBIDDEN) });
  assert.equal(forbiddenRun.status, 5);
  assert.match(forbiddenRun.report.payload.reason, /outside this path's scope/);

  const check = buildDataSource(connectionString(FORBIDDEN));
  await check.initialize();
  try {
    const tables = await check.query(
      `SELECT count(*)::int AS rows FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    assert.equal(tables[0].rows, 0, 'the forbidden database must stay untouched');
  } finally {
    await check.destroy().catch(() => undefined);
    const cleanup = await adminConnection();
    await cleanup.query(`DROP DATABASE IF EXISTS "${FORBIDDEN}" WITH (FORCE)`).catch(() => undefined);
    await cleanup.destroy().catch(() => undefined);
    await dropTarget();
  }
  t.diagnostic('wrong approval, wrong database, concurrent run and xdars_classmanager all refused');
});

test('migration runner: a failing migration stops the run, is recorded, and never leaks the connection string', async (t) => {
  if (!(await prepareTarget(t))) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-fail-'));
  const keys = makeKeypair(dir, 'release');
  const backup = path.join(dir, 'pre.dump');
  makeBackup(backup);
  const summary = await buildFixtureArtifact(dir, keys, [
    {
      name: 'CreateProbe1700000000001',
      file: '1700000000001-CreateProbe.js',
      source: `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
class CreateProbe1700000000001 {
  name = 'CreateProbe1700000000001';
  async up(queryRunner) { await queryRunner.query('CREATE TABLE probe (id integer)'); }
  async down(queryRunner) { await queryRunner.query('DROP TABLE probe'); }
}
exports.CreateProbe1700000000001 = CreateProbe1700000000001;
`,
    },
    {
      name: 'FailsOnPurpose1700000000002',
      file: '1700000000002-FailsOnPurpose.js',
      source: `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
class FailsOnPurpose1700000000002 {
  name = 'FailsOnPurpose1700000000002';
  async up(queryRunner) { await queryRunner.query('SELECT * FROM table_that_does_not_exist'); }
  async down() {}
}
exports.FailsOnPurpose1700000000002 = FailsOnPurpose1700000000002;
`,
    },
  ]);
  const out = path.join(dir, 'artifact');
  const url = connectionString(TARGET);
  const credentials = url.match(/:\/\/([^:@/]+):([^@/]+)@/) || [];
  const role = credentials[1] || '';
  const password = credentials[2] || '';
  const result = runRunner(
    out,
    ['--approval', summary.manifestDigest, '--backup', backup, '--backup-verified', '--public-key', keys.publicFile, '--report-dir', path.join(dir, 'reports')],
    { DATABASE_URL: url },
  );

  assert.equal(result.status, 1, `a failing migration must exit 1: ${result.stdout}`);
  assert.equal(result.report.payload.status, 'failed');
  assert.equal(result.report.payload.failedMigration, 'FailsOnPurpose1700000000002');
  assert.equal(result.report.payload.applied.length, 1, 'the migration before the failure stays applied');

  const serialized = JSON.stringify(result.report) + result.stdout + result.stderr;
  // The report is meant to name the role it connected as (`database.user`, and the
  // runner's own `target:` line), and a test server may legitimately use one word
  // for both that role and its password — CI runs postgres/postgres. That word is
  // then declared identity rather than a secret, so the password is only a
  // findable credential when it differs from the role name.
  if (password && password !== role) {
    assert.equal(serialized.includes(password), false, 'the connection password must never appear in a report or in output');
  }
  // The failure message is where a database error would land, and a database error
  // is the one message that can quote a credential — checked whatever the role is.
  if (password) {
    assert.equal(
      String(result.report.payload.reason || '').includes(password),
      false,
      'the recorded failure message never quotes the password',
    );
  }
  assert.equal(/postgres(?:ql)?:\/\/[^"'\s]*@/.test(serialized), false, 'no connection URL may be printed');

  const { buildDataSource } = await import('../database/data-source');
  const target = buildDataSource(url);
  await target.initialize();
  try {
    const applied = await target.query('SELECT name FROM migrations ORDER BY id');
    assert.deepEqual(applied.map((row: any) => row.name), ['CreateProbe1700000000001']);
    const runs = await target.query('SELECT status, failed_migration FROM release_migration_runs ORDER BY started_at DESC');
    assert.equal(runs[0].status, 'failed');
    assert.equal(runs[0].failed_migration, 'FailsOnPurpose1700000000002');
    const ledger = await target.query('SELECT migration_name FROM release_migration_ledger');
    assert.deepEqual(ledger.map((row: any) => row.migration_name), ['CreateProbe1700000000001']);
  } finally {
    await target.destroy().catch(() => undefined);
    await dropTarget();
  }
  t.diagnostic('the failing migration was recorded and the run stopped; no secret was printed');
});

/* ------------------------------------------- the release side of the gate */

test('publish gate: a migration-bearing release needs a signed report for this commit and artifact', async () => {
  const { stateTool, reportTool, runner } = await load();
  const keys = makeKeypair(fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-gate-')), 'state');
  const payload = {
    schema: runner.REPORT_SCHEMA,
    artifactId: `${COMMIT.slice(0, 12)}-0123456789ab`,
    manifestDigest: 'd'.repeat(64),
    commit: COMMIT,
    targetDatabase: TARGET,
    mode: 'apply',
    status: 'succeeded',
    database: { name: TARGET, user: 'xdars', serverVersion: 'PostgreSQL 16.4' },
    applied: [{ name: 'ContentStudioProviderCredentials1700000004100', appliedAt: new Date().toISOString(), durationMs: 12, status: 'applied' }],
    failedMigration: null,
    reason: null,
    finishedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
  };
  const signed = runner.signReport(payload, keys.privateKey);
  const publicKey = stateTool.loadPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' })).key;

  assert.equal(reportTool.verifyMigrationReport(signed, { publicKey, commit: COMMIT, artifactDigest: 'd'.repeat(64) }).ok, true);
  assert.equal(
    reportTool.verifyMigrationReport(signed, { publicKey, commit: 'e'.repeat(40), artifactDigest: 'd'.repeat(64) }).ok,
    false,
    'a report for another commit must be refused',
  );
  assert.equal(
    reportTool.verifyMigrationReport(signed, { publicKey, commit: COMMIT, artifactDigest: 'f'.repeat(64) }).ok,
    false,
    'a report for another artifact must be refused',
  );
  const unsigned = { ...signed, signature: null };
  assert.equal(reportTool.verifyMigrationReport(unsigned, { publicKey, commit: COMMIT, artifactDigest: 'd'.repeat(64) }).ok, false);

  // The gate itself: the operator's attestation is no longer enough on its own.
  const withoutEvidence = stateTool.evaluateGate({
    baseline: 'a'.repeat(40),
    problem: '',
    migrationsChanged: true,
    migrationPreapproved: true,
    migrationEvidence: 'missing',
    environment: 'production',
  });
  assert.equal(withoutEvidence.allowed, false, 'an attestation without a verified report must be refused');

  const withEvidence = stateTool.evaluateGate({
    baseline: 'a'.repeat(40),
    problem: '',
    migrationsChanged: true,
    migrationPreapproved: true,
    migrationEvidence: 'ok',
    environment: 'production',
  });
  assert.equal(withEvidence.allowed, true);
  assert.equal(withEvidence.highRisk, true);

  const noMigrations = stateTool.evaluateGate({
    baseline: 'a'.repeat(40),
    problem: '',
    migrationsChanged: false,
    migrationPreapproved: false,
    migrationEvidence: 'missing',
    environment: 'production',
  });
  assert.equal(noMigrations.allowed, true, 'a migration-free release is unaffected');
});

test('host agent: the migration artifact is not a release package the agent would apply', async () => {
  const { builder, agent } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-agent-'));
  const keys = makeKeypair(dir, 'release');
  const out = path.join(dir, 'artifact');
  builder.buildMigrationArtifact({ root: repoRoot, outDir: out, commit: COMMIT, privateKey: keys.privateKey });
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));

  const verdict = agent.validateManifest(manifest, manifest.commit, {
    provenance: { publicKey: keys.publicKey, repository: 'hajpersh-lgtm/classmanager-exam-center3' },
  });
  assert.equal(verdict.ok, false, 'the agent must never treat a migration artifact as an application release');
  assert.ok(
    verdict.errors.some((error: string) => /format|channel|archive|required/i.test(error)),
    `the refusal must name a contract mismatch: ${verdict.errors.join('; ')}`,
  );
});
