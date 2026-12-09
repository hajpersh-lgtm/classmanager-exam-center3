'use strict';
/*
 * FTPS + cPanel-cron release pipeline.
 *
 * The host has no SSH, and its FTP account is chrooted to a staging directory,
 * so a release reaches production in two halves: GitHub Actions uploads a
 * manifest plus an archive, and the on-host agent
 * (deploy/cpanel/agent/apply-release.mjs) validates and applies it. These tests
 * cover the half that can actually damage production — the agent — against
 * throwaway directories, and the packaging that feeds it.
 *
 * Every case runs the real agent as a subprocess and a real HTTP health probe,
 * so a passing test means the shipped file behaves, not a reimplementation of
 * it. Nothing here touches a host, a database or a network beyond 127.0.0.1.
 *
 *   node --test tests/ftps-release.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const AGENT = path.join(root, 'deploy/cpanel/agent/apply-release.mjs');
const PACKAGER = path.join(root, 'tools/package-cpanel-release.mjs');
const loadAgent = () => import(pathToFileURL(AGENT).href);
const loadPackager = () => import(pathToFileURL(PACKAGER).href);

const TAR_AVAILABLE = spawnSync('tar', ['--version'], { encoding: 'utf8' }).status === 0;
const tarTest = { skip: TAR_AVAILABLE ? false : 'tar is not installed here' };

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);

/* --------------------------------------------------------------- fixtures */

function writeFile(base, rel, contents) {
  const target = path.join(base, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
}

const readFile = (base, rel) => fs.readFileSync(path.join(base, rel), 'utf8');
const exists = (base, rel) => fs.existsSync(path.join(base, rel));

/** A cPanel application root as the host actually has it. */
function seedApp(appRoot) {
  writeFile(appRoot, 'deploy/cpanel/server.js', '// passenger startup\n');
  writeFile(appRoot, 'backend/dist/main.js', 'main from the previous release\n');
  writeFile(appRoot, 'backend/dist/modules/health/health.controller.js', 'deployedCommit\n');
  writeFile(appRoot, 'public/index.html', 'previous page\n');
  writeFile(appRoot, 'src/core/grading.js', 'previous grading\n');
  // Host-owned files a release must never replace or delete.
  writeFile(appRoot, '.env', 'DATABASE_URL=postgres://user:pass@host/xdars\n');
  writeFile(appRoot, 'uploads/keep.txt', 'student upload\n');
  writeFile(appRoot, 'tmp/restart.txt', 'previous restart\n');
}

function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-release-'));
  const appRoot = path.join(base, 'app');
  const staging = path.join(base, 'staging');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(path.join(staging, 'agent'), { recursive: true });
  seedApp(appRoot);
  return { base, appRoot, staging };
}

const DEFAULT_FILES = {
  'public/index.html': 'released page\n',
  'backend/dist/main.js': 'released main\n',
  'backend/dist/modules/health/health.controller.js': 'deployedCommit\n',
  'src/core/grading.js': 'released grading\n',
  'deploy/cpanel/server.js': '// passenger startup\n',
};

/**
 * Builds the staging directory the workflow uploads: a tree, a tarball and the
 * manifest that describes them.
 */
function buildRelease({ staging, commit = COMMIT, files = {}, builtAt = '2026-01-01T00:00:00.000Z' }) {
  const dir = path.join(staging, 'incoming', commit);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const tree = fs.mkdtempSync(path.join(staging, 'agent', 'tree-'));
  const contents = { ...DEFAULT_FILES, ...files };
  const entries = [];
  for (const [rel, content] of Object.entries(contents)) {
    writeFile(tree, rel, content);
    entries.push({ path: rel, sha256: sha256(content), size: Buffer.byteLength(content) });
  }
  const archive = path.join(dir, 'release.tar.gz');
  const tar = spawnSync('tar', ['-czf', archive, '-C', tree, '.'], { encoding: 'utf8' });
  if (tar.status !== 0) throw new Error(tar.stderr);
  const manifest = {
    format: 1,
    commit,
    builtAt,
    archive: { name: 'release.tar.gz', sha256: sha256File(archive), size: fs.statSync(archive).size },
    fileCount: entries.length,
    files: entries.sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.rmSync(tree, { recursive: true, force: true });
  return { dir, manifest, archive };
}

/*
 * The health endpoint runs in its own process: the agent is spawned
 * synchronously, and a server sharing this process's event loop could never
 * answer it.
 */
const HEALTH_SERVER = `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const appRoot = process.env.APP_ROOT;
const stale = process.env.STALE === '1';
const down = process.env.DOWN === '1';
const other = '${'c'.repeat(40)}';

const server = http.createServer((req, res) => {
  if (down) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"status":"error"}');
    return;
  }
  if (req.url.endsWith('/health/ready')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok","database":"connected"}');
    return;
  }
  if (req.url.endsWith('/health')) {
    let live = null;
    try {
      live = fs.readFileSync(path.join(appRoot, '.deployed-sha'), 'utf8').trim();
    } catch {
      live = null;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', deployedCommit: stale ? other : live }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(String(server.address().port) + '\\n');
});
`;

async function startHealth({ appRoot, stale = false, down = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-health-'));
  const file = path.join(dir, 'health-server.mjs');
  fs.writeFileSync(file, HEALTH_SERVER);
  const child = spawn(process.execPath, [file], {
    env: { ...process.env, APP_ROOT: appRoot, STALE: stale ? '1' : '0', DOWN: down ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => reject(new Error('the health server did not start')), 10000);
    child.stdout.on('data', (chunk) => {
      buffered += chunk;
      const first = buffered.split('\n')[0].trim();
      if (/^\d+$/.test(first)) {
        clearTimeout(timer);
        resolve(Number(first));
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return {
    base: `http://127.0.0.1:${port}/api/v1`,
    close: () => new Promise((resolve) => {
      child.on('exit', resolve);
      child.kill();
    }),
  };
}

function runAgent({ appRoot, staging, healthBase, extraEnv = {} }) {
  return spawnSync(process.execPath, [AGENT], {
    encoding: 'utf8',
    timeout: 90000,
    env: {
      ...process.env,
      CMEC_APP_ROOT: appRoot,
      CMEC_STAGING_ROOT: staging,
      CMEC_HEALTH_BASE_URL: healthBase,
      CMEC_HEALTH_TIMEOUT_MS: '2000',
      CMEC_HEALTH_INTERVAL_MS: '100',
      CMEC_ROLLBACK_HEALTH_TIMEOUT_MS: '1500',
      ...extraEnv,
    },
  });
}

const reportOf = (staging, commit = COMMIT) =>
  JSON.parse(fs.readFileSync(path.join(staging, 'incoming', commit, 'report.json'), 'utf8'));

/* ------------------------------------------------------- manifest rules */

test('a well-formed manifest is accepted and every malformed variant is refused', async () => {
  const { validateManifest } = await loadAgent();
  const good = {
    format: 1,
    commit: COMMIT,
    archive: { name: 'release.tar.gz', sha256: sha256('x'), size: 10 },
    fileCount: 5,
    files: [
      { path: 'public/index.html', sha256: sha256('a'), size: 1 },
      { path: 'backend/dist/main.js', sha256: sha256('b'), size: 1 },
      { path: 'deploy/cpanel/server.js', sha256: sha256('c'), size: 1 },
      { path: 'src/core/grading.js', sha256: sha256('d'), size: 1 },
      { path: 'backend/dist/modules/health/health.controller.js', sha256: sha256('e'), size: 1 },
    ],
  };
  assert.equal(validateManifest(good, COMMIT).ok, true);

  const broken = (mutate) => {
    const copy = JSON.parse(JSON.stringify(good));
    mutate(copy);
    const result = validateManifest(copy, COMMIT);
    assert.equal(result.ok, false, 'this manifest must be refused');
    return result.errors.join(' ');
  };

  assert.match(broken((m) => { m.format = 99; }), /unsupported manifest format/);
  assert.match(broken((m) => { m.commit = 'abc'; }), /full 40-character/);
  assert.match(validateManifest(good, OTHER_COMMIT).errors.join(' '), /does not match the directory/);
  assert.match(broken((m) => { m.archive.sha256 = 'nope'; }), /archive sha256/);
  assert.match(broken((m) => { m.archive.size = 0; }), /archive size/);
  assert.match(broken((m) => { m.files = []; }), /file list is empty/);
  assert.match(broken((m) => { m.files.push({ ...m.files[0] }); }), /listed twice/);
  assert.match(broken((m) => { m.files = m.files.filter((f) => f.path !== 'backend/dist/main.js'); }), /required file is missing/);
  assert.match(broken((m) => { m.fileCount = 99; }), /fileCount does not match/);
  assert.match(broken((m) => { m.files[0].sha256 = 'zzz'; }), /sha256 is not a digest/);
});

test('release paths outside the allowlist, traversals and host files are refused', async () => {
  const { pathProblem } = await loadAgent();
  for (const bad of [
    '../outside.js',
    'public/../../etc/passwd',
    '/etc/passwd',
    'public/./index.html',
    '.env',
    'public/.env',
    'backend/.env.production',
    'deploy/nginx.conf',
    'index.html',
    'backend/src/main.ts',
    'public\\index.html',
    'public/index.html\0',
    'public/.cmec-new-1',
  ]) {
    assert.ok(pathProblem(bad), `must be refused: ${JSON.stringify(bad)}`);
  }
  for (const good of ['public/index.html', 'backend/dist/main.js', 'src/core/grading.js', 'deploy/csp.js', 'backend/package.json']) {
    assert.equal(pathProblem(good), null, `must be accepted: ${good}`);
  }
});

/* -------------------------------------------------------- archive safety */

/** A ustar entry, so a hostile archive can be built without a shell. */
function tarEntry({ name, content = '', type = '0', linkname = '' }) {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644', 100, 8);
  header.write('0000000', 108, 8);
  header.write('0000000', 116, 8);
  header.write(`${body.length.toString(8).padStart(11, '0')}`, 124, 12);
  header.write('00000000000', 136, 12);
  header.write('        ', 148, 8);
  header.write(type, 156, 1);
  header.write(linkname, 157, 100);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

function writeHostileArchive(file, entries) {
  const blocks = entries.map(tarEntry);
  const end = Buffer.alloc(1024);
  fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([...blocks, end])));
}

test('the archive is refused when it carries a link, a traversal or a host file', tarTest, async () => {
  const { inspectArchive } = await loadAgent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-archive-'));

  const hostile = (name, entries) => {
    const file = path.join(dir, `${name}.tar.gz`);
    writeHostileArchive(file, entries);
    return file;
  };

  assert.throws(
    () => inspectArchive(hostile('link', [{ name: './public/index.html', content: 'x' }, { name: './public/link', type: '2', linkname: '/etc/passwd' }])),
    /symbolic link/,
  );
  assert.throws(
    () => inspectArchive(hostile('traversal', [{ name: '../outside.txt', content: 'x' }])),
    /traversal|outside the release paths/,
  );
  assert.throws(
    () => inspectArchive(hostile('absolute', [{ name: '/etc/passwd', content: 'x' }])),
    /absolute/,
  );
  assert.throws(
    () => inspectArchive(hostile('dotenv', [{ name: './.env', content: 'SECRET=1' }])),
    /host configuration file/,
  );
  assert.throws(
    () => inspectArchive(hostile('ui', [{ name: './src/ui/settings.js', content: 'x' }])),
    /outside the release paths/,
  );

  const clean = hostile('clean', [{ name: './public/index.html', content: 'page' }, { name: './public/assets/', type: '5' }]);
  assert.deepEqual(inspectArchive(clean), ['public/index.html']);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------- applying */

test('a valid release is applied, and host files outside the release survive', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);

    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.commit, COMMIT);
    assert.equal(report.health.ok, true);

    assert.equal(readFile(appRoot, 'public/index.html'), 'released page\n');
    assert.equal(readFile(appRoot, 'backend/dist/main.js'), 'released main\n');
    assert.equal(readFile(appRoot, '.env'), 'DATABASE_URL=postgres://user:pass@host/xdars\n', '.env is never replaced');
    assert.equal(readFile(appRoot, 'uploads/keep.txt'), 'student upload\n', 'files outside the release are preserved');
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), COMMIT);
    assert.ok(exists(appRoot, 'tmp/restart.txt'), 'Passenger is asked to restart');
    assert.equal(exists(staging, `incoming/${COMMIT}/release.tar.gz`), false, 'the archive is removed after a successful apply');

    const state = JSON.parse(fs.readFileSync(path.join(staging, 'agent', 'state.json'), 'utf8'));
    assert.equal(state.deployedSha, COMMIT);
    assert.equal(state.lastResult, 'applied');
  } finally {
    await health.close();
  }
});

test('a re-uploaded commit that is already live is a no-op', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);

    // Same commit uploaded again (an operator retry, or a crash before the report).
    buildRelease({ staging });
    const second = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(reportOf(staging).result, 'noop');
  } finally {
    await health.close();
  }
});

test('files the previous release added are removed, nothing else is', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging, files: { 'public/legacy.css': 'old style\n' } });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);
    assert.ok(exists(appRoot, 'public/legacy.css'));

    buildRelease({ staging, commit: OTHER_COMMIT, builtAt: '2026-01-02T00:00:00.000Z' });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);
    assert.equal(exists(appRoot, 'public/legacy.css'), false, 'a file the previous release owned is cleaned up');
    assert.equal(readFile(appRoot, '.env').includes('DATABASE_URL'), true);
    assert.equal(exists(appRoot, 'uploads/keep.txt'), true);
  } finally {
    await health.close();
  }
});

test('a release whose archive does not match its manifest is rejected untouched', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    const { archive } = buildRelease({ staging });
    fs.appendFileSync(archive, 'tampered');
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);
    const report = reportOf(staging);
    assert.equal(report.result, 'rejected');
    assert.match(report.errors.join(' '), /checksum|size/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'production is untouched');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
  } finally {
    await health.close();
  }
});

test('a failed health check restores the previous files and reports the rollback', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, stale: true });
  try {
    buildRelease({ staging, files: { 'public/brand-new.css': 'new style\n' } });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, 'a failed health check must fail the run');

    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.match(report.error, /health check failed/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'the previous page is back');
    assert.equal(readFile(appRoot, 'backend/dist/main.js'), 'main from the previous release\n');
    assert.equal(exists(appRoot, 'public/brand-new.css'), false, 'a file only the failed release added is removed');
    assert.equal(exists(appRoot, '.deployed-sha'), false, 'a failed release leaves no deployed marker');
    assert.equal(readFile(appRoot, '.env').includes('DATABASE_URL'), true);
  } finally {
    await health.close();
  }
});

test('a rollback keeps the commit that was live before the attempt', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const good = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: good.base }).status, 0);
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), COMMIT);
  } finally {
    await good.close();
  }

  const broken = await startHealth({ appRoot, stale: true });
  try {
    buildRelease({ staging, commit: OTHER_COMMIT, builtAt: '2026-01-03T00:00:00.000Z', files: { 'public/index.html': 'broken page\n' } });
    const result = runAgent({ appRoot, staging, healthBase: broken.base });
    assert.equal(result.status, 1);
    assert.equal(reportOf(staging, OTHER_COMMIT).result, 'rolled_back');
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), COMMIT, 'the previously deployed commit is restored');
    assert.equal(readFile(appRoot, 'public/index.html'), 'released page\n');
  } finally {
    await broken.close();
  }
});

test('a second agent run cannot start while the lock is held', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    fs.writeFileSync(path.join(staging, 'agent', 'lock'), 'someone else\n');
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /another run holds the lock/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
  } finally {
    await health.close();
  }
});

test('a stale lock does not block the next run', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const lock = path.join(staging, 'agent', 'lock');
    fs.writeFileSync(lock, 'crashed run\n');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(reportOf(staging).result, 'applied');
  } finally {
    await health.close();
  }
});

test('only the newest pending release is applied; older uploads are superseded', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging, commit: OTHER_COMMIT, builtAt: '2026-01-01T00:00:00.000Z', files: { 'public/index.html': 'older page\n' } });
    buildRelease({ staging, commit: COMMIT, builtAt: '2026-02-01T00:00:00.000Z', files: { 'public/index.html': 'newer page\n' } });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFile(appRoot, 'public/index.html'), 'newer page\n');
    assert.equal(reportOf(staging, OTHER_COMMIT).result, 'superseded');
    assert.equal(reportOf(staging, OTHER_COMMIT).supersededBy, COMMIT);
  } finally {
    await health.close();
  }
});

test('nothing is applied when the health endpoint is down', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, down: true });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);
    assert.equal(reportOf(staging).result, 'rolled_back');
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
  } finally {
    await health.close();
  }
});

/* ------------------------------------------------------------ packaging */

function buildFakeCheckout() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-checkout-'));
  writeFile(dir, 'public/index.html', '<html></html>\n');
  writeFile(dir, 'public/assets/app.js', 'console.log(1);\n');
  writeFile(dir, 'backend/dist/main.js', 'main\n');
  writeFile(dir, 'backend/dist/database/run-migrations.js', 'migrations\n');
  writeFile(dir, 'backend/dist/database/migrations/1-init.js', 'init\n');
  writeFile(dir, 'backend/node_modules/@nestjs/core/index.js', 'core\n');
  writeFile(dir, 'backend/node_modules/.bin/nest', '#!/usr/bin/env node\n');
  writeFile(dir, 'backend/package.json', '{"name":"backend"}\n');
  writeFile(dir, 'src/core/grading.js', 'grading\n');
  writeFile(dir, 'deploy/csp.js', 'csp\n');
  writeFile(dir, 'deploy/cpanel/server.js', 'server\n');
  writeFile(dir, 'src/ui/settings.js', 'not shipped\n');
  fs.symlinkSync('index.js', path.join(dir, 'backend/node_modules/@nestjs/core/link.js'));
  return dir;
}

test('the packager ships only the runtime tree and describes it exactly', tarTest, async () => {
  const { packageRelease } = await loadPackager();
  const checkout = buildFakeCheckout();
  const outDir = path.join(checkout, 'out');
  const result = packageRelease({ root: checkout, outDir, commit: COMMIT, repository: 'hgd/xdars', ref: 'refs/heads/main' });

  const paths = result.manifest.files.map((entry) => entry.path);
  assert.ok(paths.includes('public/index.html'));
  assert.ok(paths.includes('backend/dist/main.js'));
  assert.ok(paths.includes('src/core/grading.js'));
  assert.ok(paths.includes('deploy/cpanel/server.js'));
  assert.equal(paths.includes('src/ui/settings.js'), false, 'the UI sources are not part of the runtime tree');
  assert.equal(paths.some((entry) => entry.includes('/.bin/')), false, 'symlink farms are not shipped');
  assert.equal(paths.some((entry) => entry.endsWith('link.js')), false, 'symlinks are never shipped');
  assert.equal(result.manifest.containsMigrations, true);
  assert.equal(result.manifest.migrations, 1);

  for (const entry of result.manifest.files) {
    assert.equal(sha256File(path.join(result.treeDir, entry.path)), entry.sha256, `digest of ${entry.path}`);
    assert.equal(fs.statSync(path.join(result.treeDir, entry.path)).size, entry.size);
  }
  assert.equal(result.manifest.archive.sha256, sha256File(result.archivePath));
  assert.equal(result.manifest.archive.size, fs.statSync(result.archivePath).size);
  assert.equal(result.manifest.commit, COMMIT);
});

test('the packager refuses a checkout that was never built', tarTest, async () => {
  const { packageRelease } = await loadPackager();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-empty-'));
  assert.throws(
    () => packageRelease({ root: empty, outDir: path.join(empty, 'out'), commit: COMMIT }),
    /run deploy\/cpanel\/build\.sh first/,
  );
});

test('the packager refuses an incomplete commit SHA', async () => {
  const { packageRelease } = await loadPackager();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-sha-'));
  assert.throws(() => packageRelease({ root: dir, outDir: path.join(dir, 'out'), commit: 'abc1234' }), /40-character/);
});
