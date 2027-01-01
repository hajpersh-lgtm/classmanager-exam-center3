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
const { before } = require('node:test');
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

// The fixtures sign packages with the real packager, so a "valid production
// package" in these tests is built exactly the way publish.yml builds one.
const modules = { agent: null, packager: null };
before(async () => {
  modules.agent = await loadAgent();
  modules.packager = await loadPackager();
});

const TAR_AVAILABLE = spawnSync('tar', ['--version'], { encoding: 'utf8' }).status === 0;
const tarTest = { skip: TAR_AVAILABLE ? false : 'tar is not installed here' };

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const WORKFLOW_RUN_A = '1000/1';
const WORKFLOW_RUN_B = '1000/2';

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
  // The agent lives outside the FTP staging root, as it must on the host.
  const agentRoot = path.join(base, 'agent');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(agentRoot, { recursive: true });
  seedApp(appRoot);
  const key = makeSigningKey(agentRoot);
  const release = makeReleaseSigningKey(agentRoot);
  return { base, appRoot, staging, agentRoot, key, release };
}

/**
 * The workflow's release signing key. In production the private half exists
 * only as the RELEASE_PROVENANCE_KEY GitHub Actions secret; the fixtures keep
 * both halves so a package can be signed exactly as publish.yml signs it, and
 * the agent is given only the public half, in its own directory, exactly as the
 * host has it.
 */
function makeReleaseSigningKey(agentRoot) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyFile = path.join(agentRoot, 'release-signing.key');
  const publicFile = path.join(agentRoot, 'release-signing.pub');
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  fs.writeFileSync(publicFile, publicKey.export({ type: 'spki', format: 'pem' }));
  return { keyFile, publicFile, privateKey, publicKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

/** Where the release signing key lives for a workspace made by makeWorkspace(). */
const releaseKeyFileOf = (staging) => path.join(agentDirOf(staging), 'release-signing.key');

/** The agent directory that belongs to a staging root made by makeWorkspace(). */
const agentDirOf = (staging) => path.join(path.dirname(staging), 'agent');

/** Where the agent's signing key lives for a workspace made by makeWorkspace(). */
const keyFileOf = (staging) => path.join(agentDirOf(staging), 'state-signing.key');

/**
 * The agent's Ed25519 signing key, as the host has it: a mode-600 file in the
 * agent root, outside the FTP chroot. The tests keep the public half so they can
 * verify the state the agent publishes, exactly as the workflow does.
 */
function makeSigningKey(agentRoot) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyFile = path.join(agentRoot, 'state-signing.key');
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  return { keyFile, privateKey, publicKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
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
function buildRelease({
  staging,
  commit = COMMIT,
  files = {},
  builtAt = '2026-01-01T00:00:00.000Z',
  workflowRun = WORKFLOW_RUN_A,
  channel = 'production',
  signed = true,
  provenanceOverrides = {},
  manifestOverrides = {},
}) {
  const dir = path.join(staging, 'incoming', commit);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-tree-'));
  const contents = { ...DEFAULT_FILES, ...files };
  const entries = [];
  for (const [rel, content] of Object.entries(contents)) {
    writeFile(tree, rel, content);
    entries.push({ path: rel, sha256: sha256(content), size: Buffer.byteLength(content) });
  }
  const archive = path.join(dir, 'release.tar.gz');
  const tar = spawnSync('tar', ['-czf', archive, '-C', tree, '.'], { encoding: 'utf8' });
  if (tar.status !== 0) throw new Error(tar.stderr);
  const body = {
    format: 2,
    channel,
    commit,
    repository: 'hgd/xdars',
    ref: 'refs/heads/main',
    builtAt,
    workflowRun,
    migrationFiles: [],
    archive: { name: 'release.tar.gz', sha256: sha256File(archive), size: fs.statSync(archive).size },
    fileCount: entries.length,
    files: entries.sort((a, b) => (a.path < b.path ? -1 : 1)),
    ...manifestOverrides,
  };
  // A staging package carries no provenance at all: it is never
  // production-eligible, which is exactly what the agent enforces.
  const manifest =
    channel === 'production' && signed
      ? { ...body, provenance: signFixtureProvenance(staging, body, provenanceOverrides) }
      : body;
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.rmSync(tree, { recursive: true, force: true });
  return { dir, manifest, body, archive };
}

/** Signs a manifest body with the workflow key, exactly as publish.yml does. */
function signFixtureProvenance(staging, body, overrides = {}) {
  const [runId, runAttempt] = String(body.workflowRun).split('/');
  const privateKey = crypto.createPrivateKey(fs.readFileSync(releaseKeyFileOf(staging)));
  return modules.packager.signReleaseProvenance(body, {
    privateKey,
    repository: body.repository,
    repositoryOwner: 'hgd',
    workflow: '.github/workflows/publish.yml',
    event: 'workflow_dispatch',
    ref: body.ref,
    runId,
    runAttempt,
    actor: 'hgd',
    triggeringActor: 'hgd',
    ...overrides,
  });
}

/** Re-signs an edited provenance payload, as a holder of the key would. */
function resignProvenance(manifest, privateKey, mutate) {
  const provenance = JSON.parse(JSON.stringify(manifest.provenance));
  mutate(provenance.payload);
  provenance.keyId = modules.agent.keyIdOf(crypto.createPublicKey(privateKey));
  provenance.signature = crypto
    .sign(null, Buffer.from(modules.agent.canonicalJson(provenance.payload), 'utf8'), privateKey)
    .toString('base64');
  return { ...manifest, provenance };
}

/** Writes an edited manifest back into the staged directory. */
function rewriteManifest(dir, manifest) {
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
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
const mode = process.env.MODE || 'healthy';
const readyAfterMs = Number(process.env.READY_AFTER_MS || '0');
const afterRestart = process.env.AFTER_RESTART === '1';
const preflightOnly = process.env.PREFLIGHT_ONLY === '1';
const other = '${'c'.repeat(40)}';

// Passenger restarts lazily: nothing changes until something touches
// tmp/restart.txt, and the next request is the one that pays for the restart.
const restartFile = path.join(appRoot, 'tmp', 'restart.txt');
const initialMtime = (() => {
  try {
    return fs.statSync(restartFile).mtimeMs;
  } catch {
    return 0;
  }
})();
const restartedAt = () => {
  try {
    const now = fs.statSync(restartFile).mtimeMs;
    return now === initialMtime ? 0 : now;
  } catch {
    return 0;
  }
};

const deployedCommit = () => {
  try {
    return fs.readFileSync(path.join(appRoot, '.deployed-sha'), 'utf8').trim();
  } catch {
    return null;
  }
};

const server = http.createServer((req, res) => {
  const restarted = restartedAt();
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const text = (status, body, type) => {
    res.writeHead(status, { 'content-type': type || 'text/plain; charset=utf-8' });
    res.end(body);
  };

  // A mode that describes the release that was just applied: before the restart
  // marker moves, the previous release is still the one answering. A
  // preflight-only mode is the opposite: it answers wrongly until Passenger is
  // asked to restart, which is a dependency that is down during the preflight
  // and healthy by the time the release is live.
  const modeApplies = afterRestart ? restarted : preflightOnly ? !restarted : true;
  if (mode !== 'healthy' && modeApplies) {
    // The host answering for an application that is not serving it: the document
    // root has no /api/... file, so it answers a plain 404.
    if (mode === 'docroot') return text(404, 'Not found');
    // Passenger could not start the application: the reason is in the body.
    if (mode === 'startup-failed') {
      return text(
        500,
        '<html><body><h1>Web application could not be started</h1><pre>Error: Cannot find module \\'@nestjs/core\\'</pre></body></html>',
        'text/html; charset=utf-8',
      );
    }
    // The API answering its own 404 for a path it does not serve.
    if (mode === 'route-missing') return json(404, { error: { code: 'NOT_FOUND', message: 'Cannot GET ' + req.url } });
    // /health is the API's own document while /health/ready answers wrongly:
    // exactly the case the preflight has to refuse before a file is replaced.
    // Each mode is one way that route can be wrong.
    if (mode.startsWith('ready-')) {
      if (req.url.endsWith('/health/ready')) {
        if (mode === 'ready-missing') return json(404, { error: { code: 'NOT_FOUND', message: 'Cannot GET ' + req.url } });
        if (mode === 'ready-html-404') return text(404, 'Not found');
        if (mode === 'ready-html-page') return text(200, '<!doctype html><html><body>Xdars</body></html>', 'text/html; charset=utf-8');
        if (mode === 'ready-json-503') return json(503, { status: 'error', database: 'unavailable' });
      }
      return json(200, { status: 'ok', application: 'Xdars API', deployedCommit: deployedCommit() });
    }
    if (mode === 'down') return json(503, { status: 'error' });
  }

  // A cold Passenger worker after the restart: nothing answers for the API
  // until it is up, and the host serves the document root in the meantime.
  if (restarted && readyAfterMs > 0 && Date.now() - restarted < readyAfterMs) return text(404, 'Not found');

  if (req.url.endsWith('/health/ready')) return json(200, { status: 'ok', database: 'connected' });
  if (req.url.endsWith('/health')) {
    return json(200, { status: 'ok', application: 'Xdars API', deployedCommit: mode === 'stale' ? other : deployedCommit() });
  }
  return json(404, { error: { code: 'NOT_FOUND', message: 'Cannot GET ' + req.url } });
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(String(server.address().port) + '\\n');
});
`;

async function startHealth({ appRoot, stale = false, down = false, mode = null, readyAfterMs = 0, afterRestart = false, preflightOnly = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-health-'));
  const file = path.join(dir, 'health-server.mjs');
  fs.writeFileSync(file, HEALTH_SERVER);
  const resolved = mode || (down ? 'down' : stale ? 'stale' : 'healthy');
  const child = spawn(process.execPath, [file], {
    env: {
      ...process.env,
      APP_ROOT: appRoot,
      MODE: resolved,
      READY_AFTER_MS: String(readyAfterMs),
      AFTER_RESTART: afterRestart ? '1' : '0',
      PREFLIGHT_ONLY: preflightOnly ? '1' : '0',
    },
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

function runAgent({ appRoot, staging, healthBase, extraEnv = {}, args = [], dropEnv = [] }) {
  const env = {
    ...process.env,
    // R11: a real release must state its environment identity. A host is one
    // of production/staging; tests act as a production host unless a case
    // drops the value to prove the refusal.
    CMEC_ENV: 'production',
    CMEC_APP_ROOT: appRoot,
    CMEC_STAGING_ROOT: staging,
    CMEC_AGENT_ROOT: agentDirOf(staging),
    CMEC_STATE_KEY_FILE: keyFileOf(staging),
    // The fixtures build packages for this repository, and the agent trusts the
    // provenance only when it names the repository this host releases from.
    CMEC_RELEASE_REPOSITORY: 'hgd/xdars',
    CMEC_HEALTH_BASE_URL: healthBase,
    CMEC_HEALTH_TIMEOUT_MS: '2000',
    CMEC_HEALTH_INTERVAL_MS: '100',
    CMEC_ROLLBACK_HEALTH_TIMEOUT_MS: '1500',
    ...extraEnv,
  };
  // `null` means "the operator never set it", which is the state the agent has
  // to refuse: a release without a stated target would otherwise probe
  // Production and certify the wrong environment.
  if (healthBase === null) delete env.CMEC_HEALTH_BASE_URL;
  for (const key of dropEnv) delete env[key];
  return spawnSync(process.execPath, [AGENT, ...args], {
    encoding: 'utf8',
    timeout: 90000,
    env,
  });
}

const reportOf = (staging, commit = COMMIT) =>
  JSON.parse(fs.readFileSync(path.join(staging, 'incoming', commit, 'report.json'), 'utf8'));

/* ------------------------------------------------------- manifest rules */

test('a well-formed manifest is accepted and every malformed variant is refused', async () => {
  const { validateManifest } = await loadAgent();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const options = { provenance: { publicKey, repository: 'hgd/xdars' } };
  const body = {
    format: 2,
    channel: 'production',
    commit: COMMIT,
    repository: 'hgd/xdars',
    ref: 'refs/heads/main',
    workflowRun: WORKFLOW_RUN_A,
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
  const good = {
    ...body,
    provenance: modules.packager.signReleaseProvenance(body, {
      privateKey,
      repository: 'hgd/xdars',
      repositoryOwner: 'hgd',
      ref: 'refs/heads/main',
      runId: '1000',
      runAttempt: '1',
      actor: 'hgd',
      triggeringActor: 'hgd',
    }),
  };
  assert.equal(validateManifest(good, COMMIT, options).ok, true);

  const broken = (mutate) => {
    const copy = JSON.parse(JSON.stringify(good));
    mutate(copy);
    const result = validateManifest(copy, COMMIT, options);
    assert.equal(result.ok, false, 'this manifest must be refused');
    return result.errors.join(' ');
  };

  assert.match(broken((m) => { m.format = 99; }), /unsupported manifest format/);
  assert.match(broken((m) => { m.commit = 'abc'; }), /full 40-character/);
  assert.match(validateManifest(good, OTHER_COMMIT, options).errors.join(' '), /does not match the directory/);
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
  const { gunzipArchive, inspectArchive } = await loadAgent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-archive-'));
  const hostile = (name, entries) => {
    const file = path.join(dir, `${name}.tar.gz`);
    writeHostileArchive(file, entries);
    return file;
  };
  const inspectGzip = async (name, entries) => {
    const compressed = hostile(name, entries);
    const tar = path.join(dir, `${name}.tar`);
    await gunzipArchive(compressed, tar, 1024 * 1024);
    return inspectArchive(tar);
  };
  try {
    await assert.rejects(() => inspectGzip('link', [{ name: './public/index.html', content: 'x' }, { name: './public/link', type: '2', linkname: '/etc/passwd' }]), /symbolic link/);
    await assert.rejects(() => inspectGzip('hardlink', [{ name: './public/index.html', content: 'x' }, { name: './public/hard', type: '1', linkname: './public/index.html' }]), /special file|symbolic link/);
    await assert.rejects(() => inspectGzip('traversal', [{ name: '../outside.txt', content: 'x' }]), /traversal|outside the release paths/);
    await assert.rejects(() => inspectGzip('absolute', [{ name: '/etc/passwd', content: 'x' }]), /absolute/);
    await assert.rejects(() => inspectGzip('dotenv', [{ name: './.env', content: 'SECRET=1' }]), /host configuration file/);
    await assert.rejects(() => inspectGzip('ui', [{ name: './src/ui/settings.js', content: 'x' }]), /outside the release paths/);
    assert.deepEqual(await inspectGzip('clean', [{ name: './public/index.html', content: 'page' }, { name: './public/assets/', type: '5' }]), ['public/index.html']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gzip expansion is bounded and tar inspection uses no gzip subprocess option', tarTest, async () => {
  const { gunzipArchive, inspectArchive } = await loadAgent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-gzip-limit-'));
  try {
    const bomb = path.join(dir, 'expanded.gz');
    fs.writeFileSync(bomb, zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41)));
    await assert.rejects(() => gunzipArchive(bomb, path.join(dir, 'expanded.tar'), 1024 * 1024), /exceeds the 1048576-byte safety limit/);
    const tree = path.join(dir, 'tree');
    writeFile(tree, 'public/index.html', 'page\\n');
    const plainTar = path.join(dir, 'plain.tar');
    const built = spawnSync('tar', ['-cf', plainTar, '-C', tree, '.'], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const wrapper = path.join(dir, 'tar-without-gzip.sh');
    fs.writeFileSync(wrapper, ['#!/bin/sh', 'case "$1" in *z*) echo "gzip option forbidden" >&2; exit 99;; esac', 'exec tar "$@"', ''].join('\n'));
    fs.chmodSync(wrapper, 0o700);
    assert.deepEqual(inspectArchive(plainTar, wrapper), ['public/index.html']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

    const state = JSON.parse(fs.readFileSync(path.join(agentDirOf(staging), 'state.json'), 'utf8'));
    assert.equal(state.payload.deployedSha, COMMIT);
    assert.equal(state.payload.lastResult, 'applied');
    assert.equal(state.payload.deployedRun, WORKFLOW_RUN_A, 'the state names the publish run that deployed it');
    assert.equal(state.payload.sequence, 1, 'the first state is sequence 1');
    assert.equal(state.payload.environment, 'production', 'the signed state records the environment identity');
  } finally {
    await health.close();
  }
});

test('a release is refused when the target health URL is not stated', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  buildRelease({ staging });

  // No CMEC_HEALTH_BASE_URL: the agent used to fall back to the Production API,
  // so a staging release would be certified — or skipped as already deployed —
  // on Production's health. It must refuse before touching the app root.
  const refused = runAgent({ appRoot, staging, healthBase: null });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /CMEC_HEALTH_BASE_URL/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'the previous release is untouched');
  assert.equal(exists(staging, `incoming/${COMMIT}/report.json`), false, 'no report claims a result');
  assert.equal(exists(staging, `incoming/${COMMIT}/release.tar.gz`), true, 'the package stays staged');

  // A dry run publishes nothing and never probes, so it keeps working without
  // the URL — that is what the FTPS staging dry-run workflow relies on.
  const dry = runAgent({ appRoot, staging, healthBase: null, args: ['--dry-run'] });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(reportOf(staging).result, 'dry_run');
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

test('a manifest without its archive is rejected and nothing is applied', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    // The upload stopped after the manifest: the archive never arrived.
    const { dir } = buildRelease({ staging });
    fs.rmSync(path.join(dir, 'release.tar.gz'));
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rejected');
    assert.match(report.errors.join(' '), /the archive is missing/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'nothing is applied');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
  } finally {
    await health.close();
  }
});

test('an upload without a manifest is left alone', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    // The manifest is uploaded last on purpose: an archive on its own is an
    // unfinished upload, never a release.
    const { dir } = buildRelease({ staging });
    fs.rmSync(path.join(dir, 'manifest.json'));
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(exists(path.join(staging, 'incoming'), `${COMMIT}/report.json`), false);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'nothing is applied');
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
    fs.writeFileSync(path.join(agentDirOf(staging), 'lock'), 'someone else\n');
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /another run holds the lock/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
  } finally {
    await health.close();
  }
});

test('a lock left by a crashed run does not block the next run', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const lock = path.join(agentDirOf(staging), 'lock');
    // The lock names a process that has exited, so it is taken over at once.
    // The age of the file plays no part in that decision.
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    fs.writeFileSync(lock, `${Number(dead.stdout)} ${new Date(Date.now() - 60 * 60 * 1000).toISOString()}\n`);
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(reportOf(staging).result, 'applied');
    assert.equal(exists(agentDirOf(staging), 'lock'), false, 'the run releases the lock it took over');
  } finally {
    await health.close();
  }
});

test('a lock that names no readable owner is never taken over, however old it is', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const lock = path.join(agentDirOf(staging), 'lock');
    // An unidentifiable lock may belong to a live run that is still working:
    // the age rule no longer authorises a takeover, so the run refuses.
    fs.writeFileSync(lock, 'crashed run\n');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /another run holds the lock/);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'crashed run\n', 'the lock is left exactly as it was');
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'nothing is applied');
    assert.equal(exists(path.join(staging, 'incoming'), `${COMMIT}/report.json`), false, 'and no report is written');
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
    const report = reportOf(staging);
    // The target is probed BEFORE anything is replaced: a host that cannot be
    // certified is not worth 11k files and a rollback.
    assert.equal(report.result, 'failed');
    assert.equal(report.files, 0);
    assert.match(report.error, /not answering at CMEC_HEALTH_BASE_URL/);
    assert.equal(report.health.lastStatus, 503);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
    assert.equal(exists(appRoot, '.deployed-sha'), false, 'nothing was applied, so no marker was written');
  } finally {
    await health.close();
  }
});

/*
 * The 404 that rolled back three production releases.
 *
 * The exact cause of those three rollbacks is still not proven: the reports
 * carried nothing but "readiness answered 404". The released API cannot answer
 * 404 on `/api/v1/health/ready` by itself — with
 * CMEC_STATIC_ROOT set, `classifyStaticPath()` hands every `/api/…` path to the
 * Nest router, which registers the route. So a 404 on that URL is never the
 * release's own routing: it is either the host answering for an application that
 * is not serving (Passenger starting, or crashed), or a URL that is not the API
 * path at all. The agent used to report both as "readiness answered 404" and
 * burn the whole window on a retry that could never help. These cases pin the
 * three different facts apart.
 */
test('a cold Passenger worker is waited out instead of rolled back', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, readyAfterMs: 600 });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.health.ok, true);
    assert.equal(report.health.note, 'serving the released commit');
    assert.ok(report.health.attempts > 1, `the probe waited for the new worker (attempts: ${report.health.attempts})`);
  } finally {
    await health.close();
  }
});

test('a 404 from the document root is reported as "not the API", with the URL and the answer', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, mode: 'docroot', afterRestart: true });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);

    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(report.health.ok, false);
    assert.equal(report.health.lastStatus, 404);
    assert.equal(report.health.lastClass, 'not-the-api', 'a plain-text 404 is not the API refusing a route');
    assert.match(report.health.url, /\/api\/v1\/health\/ready$/);
    assert.match(report.error, /did not come from the API/);
    assert.match(report.error, /Not found/, 'the answer itself is in the report');
    assert.ok(report.health.attempts > 1, 'a host that may still be starting is retried');

    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'the previous release is back');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
  } finally {
    await health.close();
  }
});

test('a startup failure after the restart is recorded in the report', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, mode: 'startup-failed', afterRestart: true });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);

    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(report.health.lastClass, 'not-serving');
    assert.match(report.startupError, /could not be started/, 'the reason the process did not come up is kept');
    assert.match(report.startupError, /Cannot find module/);
  } finally {
    await health.close();
  }
});

test('a release that stops serving the readiness route fails fast instead of waiting', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, mode: 'ready-missing', afterRestart: true });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);

    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(report.health.lastClass, 'api-route-missing');
    assert.match(report.error, /does not serve this route/);
    // The API answered, so the URL is right and waiting cannot change the route.
    assert.equal(report.health.attempts, 1, 'a JSON 404 ends the wait at once');
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
  } finally {
    await health.close();
  }
});

test('a trailing slash in CMEC_HEALTH_BASE_URL still probes the API path', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    // Concatenation used to produce `<base>//health/ready`, which the API
    // answers with its own 404: one character that makes every attempt fail.
    // Whether that is what the earlier rollbacks hit is not proven, so the
    // defect is fixed and the report is what settles it next time.
    const result = runAgent({ appRoot, staging, healthBase: `${health.base}/` });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.health.url, `${health.base}/health/ready`);
  } finally {
    await health.close();
  }
});

/*
 * The preflight answers one question before anything is written: does
 * CMEC_HEALTH_BASE_URL reach this API? It asks both routes the release is
 * certified on, so a readiness route the API does not serve — or an answer that
 * is not the API at all — has to stop the run with `files: 0`, not after 11k
 * files and a rollback. These cases pin each answer apart.
 */
async function preflightCase(mode, { afterRestart = false, preflightOnly = false } = {}) {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot, mode, afterRestart, preflightOnly });
  try {
    buildRelease({ staging, files: { 'public/preflight-marker.css': 'only a real apply copies this\n' } });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    return { appRoot, staging, result, base: health.base };
  } finally {
    await health.close();
  }
}

test('the preflight passes while the previous release is still serving, then the release applies', tarTest, async () => {
  // The API answering is the release that is live now: it reports no
  // `deployedCommit` of the new commit, and that must not matter before apply.
  const { appRoot, staging, result, base } = await preflightCase(null);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const report = reportOf(staging);
  assert.equal(report.result, 'applied');
  assert.equal(report.health.ok, true);
  assert.equal(report.health.note, 'serving the released commit', 'the applied release proves its own commit afterwards');
  assert.equal(report.health.url, `${base}/health/ready`);
  assert.ok(base.endsWith('/api/v1'), 'the production base shape (/api/v1) is the one probed');
  assert.equal(readFile(appRoot, 'public/preflight-marker.css'), 'only a real apply copies this\n');
});

test('a readiness route answering a JSON 503 does not make the URL wrong', tarTest, async () => {
  // The API is up and a dependency is not: the URL is right, so the release goes
  // ahead. The 503 answers only until Passenger is asked to restart, so the
  // post-restart probe sees a healthy API and the release is certified.
  const { staging, result } = await preflightCase('ready-json-503', { preflightOnly: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'applied');
});

test('a readiness route that is not the API stops the release before any file is replaced', tarTest, async () => {
  const cases = [
    // The API is up and does not serve the route: the base URL or the release is wrong.
    { mode: 'ready-missing', status: 404, cls: 'api-route-missing', why: /does not serve this route/, body: /NOT_FOUND/ },
    // The document root or web server answered: this is not the API path.
    { mode: 'ready-html-404', status: 404, cls: 'not-the-api', why: /did not come from the API/, body: /Not found/ },
    // An unexpected page with a 200: still not the API's health document.
    { mode: 'ready-html-page', status: 200, cls: 'not-the-api', why: /did not come from the API/, body: /Xdars/ },
  ];

  for (const expected of cases) {
    const { appRoot, staging, result } = await preflightCase(expected.mode);
    assert.equal(result.status, 1, `${expected.mode}: a wrong readiness target fails the run`);

    const report = reportOf(staging);
    assert.equal(report.result, 'failed', expected.mode);
    assert.equal(report.files, 0, `${expected.mode}: no file is replaced`);
    assert.equal(report.removed, 0, `${expected.mode}: no file is removed`);
    assert.match(report.error, /not answering at CMEC_HEALTH_BASE_URL/, expected.mode);
    assert.equal(report.health.ok, false, expected.mode);
    assert.equal(report.health.attempts, 1, `${expected.mode}: a wrong target is not retried`);
    assert.equal(report.health.lastStatus, expected.status, expected.mode);
    assert.equal(report.health.lastClass, expected.cls, expected.mode);
    assert.match(report.health.url, /\/api\/v1\/health\/ready$/, `${expected.mode}: the evidence names the route that answered wrongly`);
    assert.match(report.error, expected.why, expected.mode);
    assert.match(report.health.lastBody, expected.body, `${expected.mode}: the answer itself is kept as evidence`);

    // Production is untouched: nothing replaced, nothing added, no restart asked.
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', expected.mode);
    assert.equal(exists(appRoot, 'public/preflight-marker.css'), false, expected.mode);
    assert.equal(exists(appRoot, '.deployed-sha'), false, expected.mode);
    assert.equal(readFile(appRoot, 'tmp/restart.txt'), 'previous restart\n', `${expected.mode}: Passenger is never asked to restart`);
  }
});

test('the probe URL and the answer class are pure functions of what was configured', async () => {
  const { healthUrl, classifyProbeAnswer } = await loadAgent();

  assert.equal(healthUrl('https://exam.xdars.ir/api/v1', 'health/ready'), 'https://exam.xdars.ir/api/v1/health/ready');
  assert.equal(healthUrl('https://exam.xdars.ir/api/v1/', 'health/ready'), 'https://exam.xdars.ir/api/v1/health/ready');
  assert.equal(healthUrl(' https://exam.xdars.ir/api/v1// ', '/health'), 'https://exam.xdars.ir/api/v1/health');
  assert.equal(healthUrl('http://127.0.0.1:9000', 'health'), 'http://127.0.0.1:9000/health');

  assert.throws(() => healthUrl('', 'health'), /is not set/);
  assert.throws(() => healthUrl('exam.xdars.ir/api/v1', 'health'), /not an absolute URL/);
  assert.throws(() => healthUrl('ftp://exam.xdars.ir/api/v1', 'health'), /not an http\(s\) URL/);
  assert.throws(() => healthUrl('https://exam.xdars.ir/api/v1?x=1', 'health'), /query or a fragment/);
  assert.throws(() => healthUrl('https://exam.xdars.ir/api/v1/health/ready', 'health'), /already names a health endpoint/);

  assert.equal(classifyProbeAnswer(200, 'application/json', '{"status":"ok"}'), 'ok');
  assert.equal(classifyProbeAnswer(200, 'text/html', '<html>'), 'not-the-api', 'the page is not the API');
  assert.equal(classifyProbeAnswer(404, 'application/json', '{"error":{"code":"NOT_FOUND"}}'), 'api-route-missing');
  assert.equal(classifyProbeAnswer(404, 'text/plain; charset=utf-8', 'Not found'), 'not-the-api');
  assert.equal(classifyProbeAnswer(503, 'text/html', '<html>'), 'not-serving');
  assert.equal(classifyProbeAnswer(500, 'application/json', '{"error":{}}'), 'api-error');
});

test('preflight refuses a health URL that names an endpoint instead of the API base', async () => {
  const { preflightReport } = await loadAgent();
  const report = preflightReport({
    appRoot: root,
    stagingRoot: path.join(root, '..', 'staging-never-created'),
    agentRoot: path.join(root, '..', 'agent-never-created'),
    environment: 'production',
    healthBaseUrl: 'https://exam.xdars.ir/api/v1/health/ready',
  });
  const check = report.checks.find((entry) => entry.id === 'health-url');
  assert.equal(check.ok, false);
  assert.match(check.detail, /already names a health endpoint/);
});

/* -------------------------------------------- agent outside the FTP root */

test('the agent refuses to run when its directory is inside the FTP staging root', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  buildRelease({ staging });
  const result = runAgent({
    appRoot,
    staging,
    healthBase: 'http://127.0.0.1:9/api/v1',
    extraEnv: { CMEC_AGENT_ROOT: path.join(staging, 'agent') },
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /inside the FTP staging root/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'nothing is applied');
  assert.equal(exists(staging, `incoming/${COMMIT}/report.json`), false, 'no report is written either');
});

test('agent state, reports and the lock live outside the FTP staging root', tarTest, async () => {
  const { appRoot, staging, key } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);
    const agentDir = agentDirOf(staging);
    assert.equal(exists(agentDir, 'state.json'), true, 'the authoritative state lives outside the FTP chroot');
    assert.equal(exists(agentDir, 'reports'), true, 'run reports are kept outside the FTP chroot');
    assert.equal(exists(agentDir, 'lock'), false, 'the lock is released after the run');
    assert.equal(exists(staging, 'agent'), false, 'nothing of the agent is reachable over FTP');
    assert.equal(exists(staging, 'state-signing.key'), false, 'the signing key is never inside the FTP root');

    const mirror = JSON.parse(readFile(staging, 'deployed.json'));
    assert.equal(mirror.payload.deployedSha, COMMIT, 'the workflow can still read the deployed baseline');
    assert.equal(mirror.payload.lastWorkflowRun, WORKFLOW_RUN_A);
    // The mirror is only a mirror: it is worth something because the agent
    // signed it with the key that lives outside the chroot.
    const { verifySignedState } = await loadAgent();
    const verified = verifySignedState(mirror, key.publicKey);
    assert.equal(verified.ok, true, verified.reason);
    assert.equal(verified.baseline, COMMIT);
  } finally {
    await health.close();
  }
});

/* ------------------------------------------------- symlink containment */

test('a symbolic link on a parent directory stops the release before anything is written', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-outside-'));
  const outsidePage = path.join(outside, 'index.html');
  fs.writeFileSync(outsidePage, 'outside page\n');
  // A reachable target: an unreachable one is refused before anything is
  // written, which would hide the symbolic link this case is about.
  const health = await startHealth({ appRoot });
  try {
    fs.rmSync(path.join(appRoot, 'public'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(appRoot, 'public'));
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'failed');
    assert.match(report.errors.join(' '), /symbolic link/);
    assert.equal(fs.readFileSync(outsidePage, 'utf8'), 'outside page\n', 'nothing is written through the link');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
  } finally {
    await health.close();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a symbolic link on a nested directory stops the release', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-outside-'));
  try {
    fs.symlinkSync(outside, path.join(appRoot, 'public', 'assets'));
    buildRelease({ staging, files: { 'public/assets/app.css': 'new css\n' } });
    const health = await startHealth({ appRoot });
    try {
      const result = runAgent({ appRoot, staging, healthBase: health.base });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(reportOf(staging).errors.join(' '), /assets is a symbolic link/);
      assert.equal(fs.existsSync(path.join(outside, 'app.css')), false, 'the write never follows the nested link');
      assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
    } finally {
      await health.close();
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a symbolic link on the target file stops the release', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-outside-'));
  const outsidePage = path.join(outside, 'index.html');
  fs.writeFileSync(outsidePage, 'outside page\n');
  try {
    fs.rmSync(path.join(appRoot, 'public', 'index.html'));
    fs.symlinkSync(outsidePage, path.join(appRoot, 'public', 'index.html'));
    buildRelease({ staging });
    const health = await startHealth({ appRoot });
    try {
      const result = runAgent({ appRoot, staging, healthBase: health.base });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(reportOf(staging).errors.join(' '), /public\/index\.html is a symbolic link/);
      assert.equal(fs.readFileSync(outsidePage, 'utf8'), 'outside page\n', 'the linked file is never replaced');
      assert.equal(exists(appRoot, '.deployed-sha'), false);
    } finally {
      await health.close();
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

/* ------------------------------------------- dry run and report matching */

test('a dry run is reported as dry_run and never fakes or blocks the real release', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const dry = runAgent({ appRoot, staging, healthBase: health.base, args: ['--dry-run'] });
    assert.equal(dry.status, 0, dry.stderr);
    const dryReport = reportOf(staging);
    assert.equal(dryReport.result, 'dry_run');
    assert.equal(dryReport.commit, COMMIT);
    assert.equal(dryReport.workflowRun, WORKFLOW_RUN_A);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'a dry run never touches production');
    assert.equal(exists(appRoot, '.deployed-sha'), false);

    // Same commit, same workflow run, now for real: the dry-run report must not
    // be mistaken for a finished release.
    const real = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(real.status, 0, real.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.workflowRun, WORKFLOW_RUN_A);
    assert.equal(readFile(appRoot, 'public/index.html'), 'released page\n');
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), COMMIT);
  } finally {
    await health.close();
  }
});

test('a report from an earlier workflow run does not satisfy a new run', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging, workflowRun: WORKFLOW_RUN_A });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);
    assert.equal(reportOf(staging).result, 'applied');

    // The workflow is run again for the same commit (a retry, or after a timeout).
    buildRelease({ staging, workflowRun: WORKFLOW_RUN_B });
    const retry = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(retry.status, 0, retry.stderr);
    const report = reportOf(staging);
    assert.equal(report.workflowRun, WORKFLOW_RUN_B, 'the report belongs to the new run, not the stale one');
    assert.equal(report.result, 'noop');
    assert.equal(readFile(appRoot, 'public/index.html'), 'released page\n');
  } finally {
    await health.close();
  }
});

test('a report for another commit never satisfies this release', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    const { dir } = buildRelease({ staging });
    fs.writeFileSync(
      path.join(dir, 'report.json'),
      `${JSON.stringify({ format: 1, result: 'applied', commit: OTHER_COMMIT, workflowRun: WORKFLOW_RUN_A }, null, 2)}\n`,
    );
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.commit, COMMIT);
    assert.equal(readFile(appRoot, 'public/index.html'), 'released page\n');
  } finally {
    await health.close();
  }
});

test('a release that failed in an earlier run is retried for a new run', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const broken = await startHealth({ appRoot, stale: true });
  try {
    buildRelease({ staging, workflowRun: WORKFLOW_RUN_A });
    assert.equal(runAgent({ appRoot, staging, healthBase: broken.base }).status, 1);
    assert.equal(reportOf(staging).result, 'rolled_back');
  } finally {
    await broken.close();
  }
  const healthy = await startHealth({ appRoot });
  try {
    buildRelease({ staging, workflowRun: WORKFLOW_RUN_B });
    const retry = runAgent({ appRoot, staging, healthBase: healthy.base });
    assert.equal(retry.status, 0, retry.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.workflowRun, WORKFLOW_RUN_B);
  } finally {
    await healthy.close();
  }
});

/* ------------------------------------------------------------- rollback */

test('a rollback restores the previous release manifest byte for byte', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const previousManifest = `${JSON.stringify(
    { format: 1, commit: OTHER_COMMIT, appliedAt: '2026-01-01T00:00:00.000Z', files: ['public/index.html', 'backend/dist/main.js'] },
    null,
    2,
  )}\n`;
  writeFile(appRoot, '.release-manifest.json', previousManifest);
  writeFile(appRoot, '.deployed-sha', `${OTHER_COMMIT}\n`);

  const health = await startHealth({ appRoot, stale: true });
  try {
    buildRelease({ staging, files: { 'public/brand-new.css': 'new style\n' } });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(readFile(appRoot, '.release-manifest.json'), previousManifest, 'the previous manifest is restored exactly');
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), OTHER_COMMIT, 'the previous deployed marker is restored exactly');
    assert.equal(exists(appRoot, 'public/brand-new.css'), false);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
  } finally {
    await health.close();
  }
});

test('a failure while writing the tree rolls back the files already replaced', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    // A directory where the release expects a file: the write fails after the
    // files sorted before it have already been replaced.
    fs.mkdirSync(path.join(appRoot, 'public', 'zzz.css'));
    buildRelease({ staging, files: { 'public/zzz.css': 'new style\n' } });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.match(report.error, /not a regular file/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'a file written before the failure is restored');
    assert.equal(readFile(appRoot, 'backend/dist/main.js'), 'main from the previous release\n');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
  } finally {
    await health.close();
  }
});

test('a failure to touch the restart file still rolls back and says why', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    fs.rmSync(path.join(appRoot, 'tmp'), { recursive: true, force: true });
    fs.writeFileSync(path.join(appRoot, 'tmp'), 'not a directory\n');
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.match(report.error, /EEXIST|ENOTDIR|exists/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
    assert.ok(Array.isArray(report.rollbackErrors), 'the report lists any rollback problem');
  } finally {
    await health.close();
  }
});

test('a rollback proves the previous release is serving, and one that cannot finish is critical', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  // The release live before this attempt: its marker is what a rollback has to
  // put back, and then prove is serving.
  writeFile(
    appRoot,
    '.release-manifest.json',
    `${JSON.stringify({ format: 2, commit: OTHER_COMMIT, appliedAt: '2026-01-01T00:00:00.000Z', files: ['public/index.html'] })}\n`,
  );
  writeFile(appRoot, '.deployed-sha', `${OTHER_COMMIT}\n`);
  const health = await startHealth({ appRoot });
  try {
    // The restart marker cannot be written, so the rollback's own restart step
    // fails too: the case where the tree may be left in neither state.
    fs.rmSync(path.join(appRoot, 'tmp'), { recursive: true, force: true });
    fs.writeFileSync(path.join(appRoot, 'tmp'), 'not a directory\n');
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(report.rollbackFailed, true, 'a rollback that could not finish is not a clean rollback');
    assert.equal(report.critical, true, 'the state is reported as critical');
    assert.match(report.rollbackErrors.join('\n'), /restart/);
    // The previous commit is back on disk and the probe proved it is serving.
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), OTHER_COMMIT);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
    assert.equal(report.recoveryOk, true, JSON.stringify(report.recovery));
    assert.equal(report.recovery.deployedCommit, OTHER_COMMIT, 'the recovery probe demands the previous commit');
    // The bytes needed to recover by hand survive: the work directory is kept
    // and the report names the backup that holds them.
    assert.ok(report.recoveryBackup, 'the report names the kept backup');
    assert.ok(fs.existsSync(report.recoveryBackup), 'the backup directory still exists');
    assert.ok(fs.existsSync(path.join(report.recoveryBackup, 'public/index.html')), 'the backup holds the previous bytes');
  } finally {
    await health.close();
  }
});

test('a rollback that cannot prove the previous release is serving says so', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  writeFile(appRoot, '.deployed-sha', `${OTHER_COMMIT}\n`);
  // The process answering reports a commit that is neither the released one nor
  // the previous one, so the old version is NOT proven back.
  const health = await startHealth({ appRoot, stale: true });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(report.recoveryOk, false, 'a green answer from another process is not a recovery');
    assert.match(report.recovery.error, /not the released/);
    // Restoring the files is not recovering the host: nothing proves the
    // previous release is serving, so the state is critical even though every
    // rollback step finished, and the backup it reads from must survive.
    assert.equal(report.rollbackFailed, true, 'a rollback that cannot prove the previous release is a failed rollback');
    assert.equal(report.critical, true, 'a rollback that cannot prove the previous release is serving is critical');
    assert.ok(report.recoveryBackup, 'the report names the kept backup');
  } finally {
    await health.close();
  }
});

test('a rollback that cannot prove the previous release keeps its backup on disk', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  writeFile(appRoot, '.deployed-sha', `${OTHER_COMMIT}\n`);
  // The process answering reports a commit that is neither the released one nor
  // the previous one, so the rollback restores the files but proves nothing.
  const health = await startHealth({ appRoot, stale: true });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.equal(report.recoveryOk, false, JSON.stringify(report.recovery));
    assert.equal(report.critical, true);
    // The work directory holds the only copy of the previous bytes, so it is
    // kept — and the report points at a path that still exists.
    const backup = report.recoveryBackup;
    assert.ok(backup, 'the report names the backup directory');
    assert.ok(backup.startsWith(path.join(agentDirOf(staging), 'work')), 'the backup lives under the agent work directory');
    assert.ok(fs.existsSync(backup), 'the backup directory still exists after the run');
    assert.ok(fs.existsSync(path.join(backup, 'public/index.html')), 'the backup still holds the previous bytes');
    assert.equal(readFile(backup, 'public/index.html'), 'previous page\n');
    assert.deepEqual(
      fs.readdirSync(path.join(agentDirOf(staging), 'work')),
      [path.basename(path.dirname(backup))],
      'the work directory of this run is the one kept',
    );
    // The files themselves were put back, so the operator recovers from a known tree.
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), OTHER_COMMIT);
  } finally {
    await health.close();
  }
});

test('a rollback that restores the files and proves the previous release still clears its work directory', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  writeFile(appRoot, '.deployed-sha', `${OTHER_COMMIT}\n`);
  // A release path the host cannot write (the target is a directory) fails the
  // apply after earlier files were already replaced, without touching the
  // application's health — so the rollback restores the files and can prove the
  // previous commit is serving again.
  fs.rmSync(path.join(appRoot, 'public/index.html'), { force: true });
  fs.mkdirSync(path.join(appRoot, 'public/index.html'), { recursive: true });
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'rolled_back');
    assert.deepEqual(report.rollbackErrors, [], 'every rollback step finished');
    assert.equal(report.recoveryOk, true, JSON.stringify(report.recovery));
    assert.equal(report.recovery.deployedCommit, OTHER_COMMIT);
    assert.equal(report.critical, undefined, 'a rollback that finished and proved the previous release is not critical');
    // Nothing to recover by hand, so the work directory is cleared as before.
    assert.deepEqual(fs.readdirSync(path.join(agentDirOf(staging), 'work')), [], 'a clean rollback deletes its work directory');
    assert.equal(readFile(appRoot, 'backend/dist/main.js'), 'main from the previous release\n');
    assert.equal(readFile(appRoot, '.deployed-sha').trim(), OTHER_COMMIT);
  } finally {
    await health.close();
  }
});

test('a re-uploaded commit is applied again when the tree is not that release', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const first = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(reportOf(staging).result, 'applied');
    // A run that died mid-apply leaves the new marker over a tree that is only
    // partly the release. Uploading the same commit again must converge the
    // tree, never answer "no-op" over it.
    writeFile(appRoot, 'backend/dist/main.js', 'half-written main\n');
    buildRelease({ staging });
    const second = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(reportOf(staging).result, 'applied', 'an unverified tree is re-applied, not certified');
    assert.equal(readFile(appRoot, 'backend/dist/main.js'), 'released main\n');
  } finally {
    await health.close();
  }
});

test('--diagnose reports what the host runs, and changes nothing', tarTest, async () => {
  const { appRoot, staging, agentRoot } = makeWorkspace();
  writeFile(appRoot, '.deployed-sha', `${COMMIT}\n`);
  buildRelease({ staging });
  const restartBefore = readFile(appRoot, 'tmp/restart.txt');
  const healthy = await startHealth({ appRoot });
  try {
    const result = runAgent({ appRoot, staging, healthBase: healthy.base, args: ['--diagnose'] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.verdict.ok, true, JSON.stringify(report.verdict));
    assert.equal(report.health.probed, true);
    assert.equal(report.health.deployedCommit, COMMIT, 'it reports the commit the API says it runs');
    assert.equal(report.appRootMarker, COMMIT);
    assert.equal(report.startup.present, true);
    assert.equal(report.lock.present, false);
    assert.equal(report.releases.length, 1);
    assert.equal(report.releases[0].report, null, 'the pending release has no report yet');
    // Read-only: no lock, no report, no restart, nothing applied.
    assert.equal(exists(agentRoot, 'lock'), false);
    assert.equal(exists(path.join(staging, 'incoming'), `${COMMIT}/report.json`), false);
    assert.equal(readFile(appRoot, 'tmp/restart.txt'), restartBefore);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
  } finally {
    await healthy.close();
  }

  // The same tree, but the process answering reports another commit: the
  // diagnostic names the disagreement instead of implying a healthy release.
  const stale = await startHealth({ appRoot, stale: true });
  try {
    const result = runAgent({ appRoot, staging, healthBase: stale.base, args: ['--diagnose'] });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.verdict.ok, false);
    assert.match(report.verdict.problems.join(' '), /not the tree on disk/);
  } finally {
    await stale.close();
  }
});

/* ------------------------------------------------------------ packaging */

function buildFakeCheckout() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-checkout-'));
  const appAsset = 'app.0123456789abcdef.js';
  const recoveryAsset = 'recovery-token.fedcba9876543210.js';
  const logoAsset = 'brand-logo.1111111111111111.png';
  const iconAsset = 'brand-icon.2222222222222222.png';
  const katexAsset = 'katex.3333333333333333.js';
  writeFile(
    dir,
    'public/index.html',
    '<html><body>' +
      '<script src="/assets/' + recoveryAsset + '"></script>' +
      '<script src="/assets/' + appAsset + '"></script>' +
      '</body></html>\\n'
  );
  writeFile(
    dir,
    'public/assets/' + appAsset,
    "CM.brand.logo='/assets/" + logoAsset + "'; CM.brand.icon='/assets/" + iconAsset +
      "'; CM.mathAsset='/assets/" + katexAsset + "';\\n"
  );
  writeFile(dir, 'public/assets/' + recoveryAsset, '/* recovery */\\n');
  writeFile(dir, 'public/assets/' + katexAsset, '/* deferred KaTeX */\\n');
  writeFile(dir, 'public/.htaccess',
    '<IfModule mod_headers.c>\n' +
    '<FilesMatch "\\.[a-f0-9]{16}\\.(js|css)$">\n' +
    'Header set Cache-Control "no-cache"\n' +
    'Header set Cache-Control "public, max-age=31536000, immutable"\n' +
    '</FilesMatch>\n' +
    '</IfModule>\n');
  writeFile(dir, 'public/assets/' + logoAsset, 'logo\\n');
  writeFile(dir, 'public/assets/' + iconAsset, 'icon\\n');
  writeFile(dir, 'backend/dist/main.js', 'main\n');
  // The built API reports the commit it was started from: a production package
  // that cannot prove that is refused, so a real checkout always carries it.
  writeFile(dir, 'backend/dist/modules/health/health.controller.js', 'deployedCommit\n');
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
  assert.ok(paths.includes('public/.htaccess'), 'LiteSpeed static cache rules ship with the public tree');
  assert.equal(paths.includes('public/assets/.htaccess'), false, 'the cache policy has one root-level rules file');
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

test('the packager records which migration files the release ships', tarTest, async () => {
  const { packageRelease } = await loadPackager();
  const checkout = buildFakeCheckout();
  const result = packageRelease({ root: checkout, outDir: path.join(checkout, 'out'), commit: COMMIT });
  assert.deepEqual(result.manifest.migrationFiles, ['backend/dist/database/migrations/1-init.js']);
  assert.equal(result.manifest.migrations, 1);
  assert.equal(result.manifest.workflowRun, '');
});

/* --------------------------------------- signed deployed baseline */

/*
 * `deployed.json` lives inside the FTP chroot, so whoever holds the FTP account
 * can rewrite it. These cases pin the rule that makes that harmless: a baseline
 * is used only when the agent's Ed25519 signature verifies with the trusted
 * public key AND the state matches the newest successful publish run. Anything
 * else — edited, forged, truncated, replayed or unsigned — must leave the
 * migration gate closed.
 */
const VERIFY_TOOL = path.join(root, 'tools/verify-deployed-state.mjs');
const loadVerify = () => import(pathToFileURL(VERIFY_TOOL).href);

const newKeyPair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
};

// The replay anchor is job-level, so the fixtures carry the real workflow and
// job names — read from publish.yml, never invented here.
const publishWorkflowText = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
const PUBLISH_WORKFLOW_NAME = /^name:[ \t]*(.+?)[ \t]*$/m.exec(publishWorkflowText)[1];
const PUBLISH_JOB_NAME = /^ {4}name:[ \t]*(.+?)[ \t]*$/m.exec(publishWorkflowText)[1];

/** A publish run as `gh run list` plus its job outcomes would report it. */
const publishRun = (overrides = {}) => ({
  workflowName: PUBLISH_WORKFLOW_NAME,
  headBranch: 'main',
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
  createdAt: '2026-01-01T00:00:00Z',
  jobs: [{ name: PUBLISH_JOB_NAME, conclusion: 'success' }],
  ...overrides,
});

const PUBLISH_RUN_A = publishRun({ databaseId: 1000, headSha: COMMIT });
const PUBLISH_RUN_B = publishRun({ databaseId: 2000, headSha: OTHER_COMMIT, createdAt: '2026-02-01T00:00:00Z' });

/** A well-formed signed payload; `overrides` build the broken variants. */
function statePayload(overrides = {}) {
  return {
    sequence: 1,
    stateId: 'a'.repeat(32),
    issuedAt: '2026-01-01T00:00:00.000Z',
    agent: '/home/xdars/xdars-deploy-agent',
    deployedSha: COMMIT,
    deployedAt: '2026-01-01T00:00:00.000Z',
    deployedSequence: 1,
    deployedRun: WORKFLOW_RUN_A,
    previousDeployedSha: null,
    previousDeployedSequence: 0,
    lastResult: 'applied',
    lastCommit: COMMIT,
    lastRunId: '1-1',
    lastWorkflowRun: WORKFLOW_RUN_A,
    ...overrides,
  };
}

test('the agent publishes a signed state the workflow can authenticate', tarTest, async () => {
  const { appRoot, staging, key } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);
    const { verifyBaseline } = await loadVerify();
    const mirror = JSON.parse(readFile(staging, 'deployed.json'));

    const verdict = verifyBaseline({ document: mirror, publicKeyPem: key.publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
    assert.equal(verdict.problem, null, verdict.problem);
    assert.equal(verdict.baseline, COMMIT);
    assert.equal(verdict.deployedRun, WORKFLOW_RUN_A, 'the state names the publish run that deployed it');
    assert.equal(verdict.sequence, 1);

    // The same file without its signature proves nothing at all.
    const stripped = { ...mirror };
    delete stripped.signature;
    const unsigned = verifyBaseline({ document: stripped, publicKeyPem: key.publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
    assert.equal(unsigned.baseline, null);
    assert.match(unsigned.problem, /not authentic/);
  } finally {
    await health.close();
  }
});

test('an edited deployedSha is refused: the signature no longer matches', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = JSON.parse(JSON.stringify(signDeployedState(statePayload(), privateKey)));
  document.payload.deployedSha = OTHER_COMMIT;

  const verdict = verifyBaseline({ document, publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /not authentic/);
  assert.match(verdict.problem, /signature does not match the payload/);
});

test('a state signed by a different key is refused even when it is well formed', async () => {
  const trusted = newKeyPair();
  const attacker = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = signDeployedState(statePayload(), attacker.privateKey);

  const verdict = verifyBaseline({ document, publicKeyPem: trusted.publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /different key/);
});

test('a state whose signature was altered is refused', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = signDeployedState(statePayload(), privateKey);
  const signature = Buffer.from(document.signature, 'base64');
  signature[0] ^= 0xff;

  const verdict = verifyBaseline({ document: { ...document, signature: signature.toString('base64') }, publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /signature does not match the payload/);
});

test('a correctly signed but incomplete state is refused', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();

  const noSequence = statePayload();
  delete noSequence.sequence;
  const missing = verifyBaseline({ document: signDeployedState(noSequence, privateKey), publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(missing.baseline, null);
  assert.match(missing.problem, /inconsistent/);
  assert.match(missing.problem, /sequence is not a positive integer/);

  const noPayload = signDeployedState(statePayload(), privateKey);
  delete noPayload.payload;
  const empty = verifyBaseline({ document: noPayload, publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(empty.baseline, null);
  assert.match(empty.problem, /payload is missing/);

  const contradictory = verifyBaseline({
    document: signDeployedState(statePayload({ previousDeployedSha: OTHER_COMMIT, previousDeployedSequence: 0 }), privateKey),
    publicKeyPem,
    runs: [PUBLISH_RUN_A],
    currentRunId: '9999',
  });
  assert.equal(contradictory.baseline, null);
  assert.match(contradictory.problem, /previousDeployedSha and previousDeployedSequence disagree/);
});

test('a state dated in the future is refused', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const issuedAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  const verdict = verifyBaseline({ document: signDeployedState(statePayload({ issuedAt }), privateKey), publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /issuedAt is in the future/);
});

test('an old signed state replayed after a newer publish is refused', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const runs = [PUBLISH_RUN_A, PUBLISH_RUN_B];

  // The host really published COMMIT in run 1000 and OTHER_COMMIT in run 2000;
  // the attacker puts the older signed file back.
  const replayed = signDeployedState(statePayload(), privateKey);
  const verdict = verifyBaseline({ document: replayed, publicKeyPem, runs, currentRunId: '3000' });
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /newest successful publish run deployed/);

  // The right commit, but issued by an older run than the newest one.
  const staleRun = signDeployedState(statePayload({ deployedSha: OTHER_COMMIT, lastCommit: OTHER_COMMIT }), privateKey);
  const staleVerdict = verifyBaseline({ document: staleRun, publicKeyPem, runs, currentRunId: '3000' });
  assert.equal(staleVerdict.baseline, null);
  assert.match(staleVerdict.problem, /issued by publish attempt 1000\/1, but the newest confirmed publish attempt is 2000\/1/);

  // A run in progress cannot vouch for the state it is about to produce.
  const selfVouched = verifyBaseline({ document: replayed, publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '1000' });
  assert.equal(selfVouched.baseline, null);
  assert.match(selfVouched.problem, /no earlier confirmed publish attempt/);

  // No history at all is not a baseline either.
  const noHistory = verifyBaseline({ document: replayed, publicKeyPem, runs: null, currentRunId: '3000' });
  assert.equal(noHistory.baseline, null);
  assert.match(noHistory.problem, /run history could not be read/);
});

test('the replay anchor names come from the workflow file, not from a guess', async () => {
  const { readPublishContract } = await loadVerify();
  const contract = readPublishContract();
  assert.equal(contract.problem, null, contract.problem);
  assert.equal(contract.workflowName, PUBLISH_WORKFLOW_NAME);
  assert.equal(contract.jobName, PUBLISH_JOB_NAME);
  assert.match(contract.jobName, /verify production/, 'the publish job is the one that deploys');

  // A workflow file we cannot read, or one that no longer has a single job,
  // cannot anchor anything: that has to fail closed, not pass silently.
  const missing = readPublishContract(path.join(os.tmpdir(), 'cmec-no-such-publish.yml'));
  assert.equal(missing.jobName, null);
  assert.match(missing.problem, /could not be read/);

  const ambiguousFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-wf-')), 'publish.yml');
  fs.writeFileSync(ambiguousFile, 'name: Two jobs\njobs:\n  a:\n    name: one\n  b:\n    name: two\n');
  const ambiguous = readPublishContract(ambiguousFile);
  assert.equal(ambiguous.jobName, null);
  assert.match(ambiguous.problem, /exactly one job/);

  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const verdict = verifyBaseline({
    document: signDeployedState(statePayload(), privateKey),
    publicKeyPem,
    runs: [PUBLISH_RUN_A],
    currentRunId: '9999',
    contract: missing,
  });
  assert.equal(verdict.baseline, null, 'no anchor, no baseline');
  assert.match(verdict.problem, /could not be read/);
});

test('a skipped publish job never invalidates the signed state', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = signDeployedState(statePayload(), privateKey);
  const verify = (runs) => verifyBaseline({ document, publicKeyPem, runs, currentRunId: '9999' });

  // The workflow-level conclusion of a run whose only job was skipped is
  // `success`. Nothing was published: the dispatch carried no deploy
  // confirmation, or it was not on main. The state the host really wrote is
  // still the newest deployment.
  const skippedJob = publishRun({ databaseId: 3000, headSha: OTHER_COMMIT, jobs: [{ name: PUBLISH_JOB_NAME, conclusion: 'skipped' }] });
  const skipped = verify([PUBLISH_RUN_A, skippedJob]);
  assert.equal(skipped.problem, null, skipped.problem);
  assert.equal(skipped.baseline, COMMIT);

  // Same run, but GitHub reports the workflow itself as skipped.
  const skippedWorkflow = publishRun({ databaseId: 3001, headSha: OTHER_COMMIT, conclusion: 'skipped', jobs: [{ name: PUBLISH_JOB_NAME, conclusion: 'skipped' }] });
  assert.equal(verify([PUBLISH_RUN_A, skippedWorkflow]).baseline, COMMIT);

  // Another branch, a run that has not finished, and a non-dispatch trigger are
  // all incapable of publishing to production.
  const otherBranch = publishRun({ databaseId: 3002, headSha: OTHER_COMMIT, headBranch: 'feature/x' });
  const running = publishRun({ databaseId: 3003, headSha: OTHER_COMMIT, status: 'in_progress', conclusion: null });
  const pushed = publishRun({ databaseId: 3004, headSha: OTHER_COMMIT, event: 'push' });
  const ignored = verify([PUBLISH_RUN_A, otherBranch, running, pushed]);
  assert.equal(ignored.problem, null, ignored.problem);
  assert.equal(ignored.baseline, COMMIT);

  // A run of another workflow that happens to be listed is not this one.
  const otherWorkflow = publishRun({ databaseId: 3005, headSha: OTHER_COMMIT, workflowName: 'CI' });
  assert.equal(verify([PUBLISH_RUN_A, otherWorkflow]).baseline, COMMIT);
});

test('a failed or incomplete publish job is not a successful deployment', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = signDeployedState(statePayload(), privateKey);
  const verify = (runs) => verifyBaseline({ document, publicKeyPem, runs, currentRunId: '9999' });

  // The job ran and failed: nothing was deployed, so the older state stands.
  const failedJob = publishRun({ databaseId: 3000, headSha: OTHER_COMMIT, jobs: [{ name: PUBLISH_JOB_NAME, conclusion: 'failure' }] });
  const failed = verify([PUBLISH_RUN_A, failedJob]);
  assert.equal(failed.problem, null, failed.problem);
  assert.equal(failed.baseline, COMMIT);

  // A run that claims success but carries no job record at all is incomplete:
  // its outcome cannot be confirmed, so the baseline is refused.
  const incomplete = verify([PUBLISH_RUN_A, publishRun({ databaseId: 3007, headSha: OTHER_COMMIT, jobs: [] })]);
  assert.equal(incomplete.baseline, null);
  assert.match(incomplete.problem, /could not be confirmed/);
});

test('an unconfirmable publish job outcome fails closed', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = signDeployedState(statePayload(), privateKey);

  // `jobs` is absent whenever the Actions API could not be asked (or answered
  // without the job list). The run looks like a successful publish, so a
  // replayed state cannot be ruled out and there is no baseline.
  const noJobs = publishRun({ databaseId: 3000, headSha: OTHER_COMMIT });
  delete noJobs.jobs;

  const newer = verifyBaseline({ document, publicKeyPem, runs: [PUBLISH_RUN_A, noJobs], currentRunId: '9999' });
  assert.equal(newer.baseline, null);
  assert.match(newer.problem, /could not be confirmed/);

  // Even when it is the only run there is: silence is not a success.
  const blind = verifyBaseline({ document, publicKeyPem, runs: [publishRun({ databaseId: 1002, headSha: COMMIT, jobs: undefined })], currentRunId: '9999' });
  assert.equal(blind.baseline, null);
  assert.match(blind.problem, /could not be confirmed/);

  // An older unconfirmed run cannot be the newest deployment, so it is harmless.
  const olderUnknown = verifyBaseline({
    document,
    publicKeyPem,
    runs: [PUBLISH_RUN_A, publishRun({ databaseId: 500, headSha: OTHER_COMMIT, jobs: undefined })],
    currentRunId: '9999',
  });
  assert.equal(olderUnknown.problem, null, olderUnknown.problem);
  assert.equal(olderUnknown.baseline, COMMIT);
});

test('a newer real deployment still rejects the signed state it replaced', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();
  const document = signDeployedState(statePayload(), privateKey);

  const verdict = verifyBaseline({ document, publicKeyPem, runs: [PUBLISH_RUN_A, PUBLISH_RUN_B], currentRunId: '9999' });
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /newest successful publish run deployed/);
});

test('a forged or legacy mirror cannot open the migration gate', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline, evaluateGate } = await loadVerify();

  // The genuine state, no migration change: this is the only path that opens
  // the gate without the operator's attestation.
  const genuine = verifyBaseline({ document: signDeployedState(statePayload(), privateKey), publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(genuine.baseline, COMMIT);
  assert.deepEqual(
    evaluateGate({ baseline: genuine.baseline, problem: genuine.problem, migrationsChanged: false, migrationPreapproved: false }),
    { allowed: true, highRisk: false, reason: `no migration file changed since the authenticated deployed commit ${COMMIT}` },
  );

  // The classic bypass: point the baseline at the commit being released, so the
  // migration diff looks empty. The signature fails, so the gate stays shut.
  const forged = JSON.parse(JSON.stringify(signDeployedState(statePayload(), privateKey)));
  forged.payload.deployedSha = OTHER_COMMIT;
  const forgedVerdict = verifyBaseline({ document: forged, publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(forgedVerdict.baseline, null);
  for (const migrationsChanged of [true, false]) {
    const gate = evaluateGate({ baseline: forgedVerdict.baseline, problem: forgedVerdict.problem, migrationsChanged, migrationPreapproved: false });
    assert.equal(gate.allowed, false, 'a forged baseline must never open the gate');
    assert.equal(gate.highRisk, true);
  }

  // The pre-signature mirror shape (plain JSON, no signature) is refused too.
  const legacy = { format: 1, deployedSha: COMMIT, lastResult: 'applied', lastWorkflowRun: WORKFLOW_RUN_A };
  const legacyVerdict = verifyBaseline({ document: legacy, publicKeyPem, runs: [PUBLISH_RUN_A], currentRunId: '9999' });
  assert.equal(legacyVerdict.baseline, null);
  assert.equal(evaluateGate({ baseline: legacyVerdict.baseline, problem: legacyVerdict.problem, migrationsChanged: false, migrationPreapproved: false }).allowed, false);

  // A replayed old state cannot open it either.
  const replayed = verifyBaseline({ document: signDeployedState(statePayload(), privateKey), publicKeyPem, runs: [PUBLISH_RUN_A, PUBLISH_RUN_B], currentRunId: '3000' });
  assert.equal(evaluateGate({ baseline: replayed.baseline, problem: replayed.problem, migrationsChanged: true, migrationPreapproved: false }).allowed, false);

  // Only the operator's own attestation still lets a High Risk release through,
  // and it never turns it into a low risk one.
  const attestedWithoutEvidence = evaluateGate({
    baseline: forgedVerdict.baseline,
    problem: forgedVerdict.problem,
    migrationsChanged: true,
    migrationPreapproved: true,
  });
  assert.equal(attestedWithoutEvidence.allowed, false, 'an owner checkbox alone cannot prove a database migration');

  const attested = evaluateGate({
    baseline: forgedVerdict.baseline,
    problem: forgedVerdict.problem,
    migrationsChanged: true,
    migrationPreapproved: true,
    migrationEvidence: 'ok',
  });
  assert.equal(attested.allowed, true);
  assert.equal(attested.highRisk, true);
});

test('the signed state chains each publish to the one before it', tarTest, async () => {
  const { appRoot, staging, key } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);
    buildRelease({ staging, commit: OTHER_COMMIT, builtAt: '2026-02-01T00:00:00.000Z' });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);

    const mirror = JSON.parse(readFile(staging, 'deployed.json'));
    const { verifySignedState } = await loadAgent();
    const verified = verifySignedState(mirror, key.publicKey);
    assert.equal(verified.ok, true, verified.reason);
    assert.equal(verified.baseline, OTHER_COMMIT);
    assert.equal(mirror.payload.sequence, 2);
    assert.equal(mirror.payload.deployedSequence, 2);
    assert.equal(mirror.payload.previousDeployedSha, COMMIT, 'the previous deployment is recorded in the signed chain');
    assert.equal(mirror.payload.previousDeployedSequence, 1);
    assert.notEqual(mirror.payload.stateId, 'a'.repeat(32), 'each write carries its own random state id');
  } finally {
    await health.close();
  }
});

test('the FTP mirror carries the signature, never the private key', tarTest, async () => {
  const { appRoot, staging, key } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);

    const mirror = readFile(staging, 'deployed.json');
    assert.equal(mirror.includes('PRIVATE KEY'), false, 'no private key material may be written into the FTP root');
    const body = fs
      .readFileSync(key.keyFile, 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('-----'))
      .join('');
    assert.ok(body.length >= 64, 'the test key has a body to look for');
    assert.equal(mirror.includes(body.slice(0, 64)), false, 'the mirror holds no part of the private key');
    assert.match(JSON.parse(mirror).keyId, /^[0-9a-f]{64}$/, 'only the public key id travels');

    // Nothing anywhere in the staging tree is the key.
    const found = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(absolute);
        else if (fs.readFileSync(absolute, 'utf8').includes(body.slice(0, 64))) found.push(absolute);
      }
    };
    walk(staging);
    assert.deepEqual(found, []);
  } finally {
    await health.close();
  }
});

test('the agent refuses to run without a usable signing key', tarTest, async () => {
  const { appRoot, staging, key } = makeWorkspace();
  buildRelease({ staging });
  const base = { appRoot, staging, healthBase: 'http://127.0.0.1:9/api/v1' };

  const missing = runAgent({ ...base, extraEnv: { CMEC_STATE_KEY_FILE: path.join(agentDirOf(staging), 'nope.key') } });
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /signing key .* is missing/);

  const inside = path.join(staging, 'leaked.key');
  fs.copyFileSync(key.keyFile, inside);
  const contained = runAgent({ ...base, extraEnv: { CMEC_STATE_KEY_FILE: inside } });
  assert.equal(contained.status, 2, contained.stdout + contained.stderr);
  assert.match(contained.stderr, /inside the FTP staging root/);

  const loose = path.join(agentDirOf(staging), 'loose.key');
  fs.copyFileSync(key.keyFile, loose);
  fs.chmodSync(loose, 0o644);
  const readable = runAgent({ ...base, extraEnv: { CMEC_STATE_KEY_FILE: loose } });
  assert.equal(readable.status, 2, readable.stdout + readable.stderr);
  assert.match(readable.stderr, /chmod 600/);

  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'no usable key, no release');
  assert.equal(exists(staging, `incoming/${COMMIT}/report.json`), false, 'nothing is reported either');
});

/* -------------------------------------- migration gate shell step */

/*
 * The gate that decides whether a release needs the migration attestation is a
 * shell step in publish.yml. These cases run the shipped step body itself, in a
 * throwaway git repository, so a change to the block is covered by the same
 * tests: the block is extracted from the workflow and its verdict read from the
 * files it writes. A `git diff` that fails used to be swallowed by `|| true`
 * and read as "no migration changed"; that is the defect these pin.
 */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Gate Test',
  GIT_AUTHOR_EMAIL: 'gate@example.test',
  GIT_COMMITTER_NAME: 'Gate Test',
  GIT_COMMITTER_EMAIL: 'gate@example.test',
};

const GATE_STEP = 'Refuse an unreviewed migration change and report the risk';

/** The `run:` body of one publish.yml step, dedented. */
function publishStepScript(stepName) {
  const lines = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `publish.yml has a "${stepName}" step`);
  let index = start;
  while (index < lines.length && !/^\s*run: \|$/.test(lines[index])) index += 1;
  assert.ok(index < lines.length, `the "${stepName}" step has a run block`);
  const indent = lines[index].search(/\S/) + 2;
  const body = [];
  for (index += 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() !== '' && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n') + '\n';
}

/** Every shell block in publish.yml, for the syntax sweep. */
function publishRunBlocks() {
  const lines = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8').split('\n');
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*run: \|$/.test(lines[index])) continue;
    const indent = lines[index].search(/\S/) + 2;
    const body = [];
    let next = index + 1;
    for (; next < lines.length; next += 1) {
      const line = lines[next];
      if (line.trim() !== '' && line.search(/\S/) < indent) break;
      body.push(line.slice(indent));
    }
    blocks.push({ line: index + 1, script: body.join('\n') + '\n' });
    index = next - 1;
  }
  return blocks;
}

/** A throwaway repository holding one deployed commit. */
function makeGateRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-gate-'));
  const env = { ...process.env, ...GIT_ENV };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git('init', '-q');
  writeFile(dir, 'backend/src/database/migrations/001-init.js', 'module.exports = {};\n');
  writeFile(dir, 'src/app.js', 'console.log(1);\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'the deployed commit');
  return { dir, git, env, baseline: git('rev-parse', 'HEAD') };
}

/** Run the shipped gate block against that repository. */
function runMigrationGate(repo, { sha, preapproved = false, pathPrefix, problem = '', migrationEvidence = 'missing' }) {
  const runner = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-runner-'));
  fs.mkdirSync(path.join(runner, 'release'));
  fs.writeFileSync(
    path.join(runner, 'release', 'manifest.json'),
    JSON.stringify({ format: 1, commit: sha, fileCount: 1, migrationFiles: [], workflowRun: '1/1' }),
  );
  const envFile = path.join(runner, 'github-env');
  const summaryFile = path.join(runner, 'summary');
  fs.writeFileSync(envFile, '');
  fs.writeFileSync(summaryFile, '');
  const script = path.join(runner, 'gate.sh');
  fs.writeFileSync(script, publishStepScript(GATE_STEP));

  const result = spawnSync('bash', [script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...GIT_ENV,
      GIT_DIR: path.join(repo.dir, '.git'),
      GIT_WORK_TREE: repo.dir,
      PATH: pathPrefix ? `${pathPrefix}:${process.env.PATH}` : process.env.PATH,
      RUNNER_TEMP: runner,
      GITHUB_ENV: envFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_SHA: sha,
      PREVIOUS_SHA: repo.baseline,
      BASELINE_PROBLEM: problem,
      MIGRATION_PREAPPROVED: preapproved ? 'true' : 'false',
      MIGRATION_EVIDENCE: migrationEvidence,
    },
  });
  return {
    ...result,
    envFile: fs.readFileSync(envFile, 'utf8'),
    summary: fs.readFileSync(summaryFile, 'utf8'),
  };
}

test('every shell block in the publish workflow parses', () => {
  const blocks = publishRunBlocks();
  assert.ok(blocks.length >= 8, `the publish workflow still has its shell steps (found ${blocks.length})`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-sh-'));
  blocks.forEach((block, position) => {
    const file = path.join(dir, `step-${position}.sh`);
    fs.writeFileSync(file, block.script);
    const check = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, `publish.yml line ${block.line} does not parse: ${check.stderr}`);
  });
});

test('a release that changes no migration file passes the gate without attestation', () => {
  const repo = makeGateRepo();
  writeFile(repo.dir, 'src/app.js', 'console.log(2);\n');
  repo.git('commit', '-qam', 'no migration change');
  const sha = repo.git('rev-parse', 'HEAD');

  const clean = runMigrationGate(repo, { sha });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.envFile, /^MIGRATIONS_CHANGED=0$/m);
  assert.match(clean.envFile, /^BASELINE_UNKNOWN=0$/m);
  assert.match(clean.summary, /No migration file changed since the deployed commit\./);
});

test('a whitespace-only BASELINE_PROBLEM does not hide an authenticated baseline', () => {
  const repo = makeGateRepo();
  writeFile(repo.dir, 'src/app.js', 'console.log(2);\n');
  repo.git('commit', '-qam', 'no migration change');
  const sha = repo.git('rev-parse', 'HEAD');

  // Run 50107851916: the verifier authenticated the baseline and its empty
  // problem reached this step as one space through `tr '\n' ' '`. The gate read
  // that space as a problem and reported "the deployed baseline is unknown ( )".
  const clean = runMigrationGate(repo, { sha, problem: ' ' });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.envFile, /^BASELINE_UNKNOWN=0$/m, 'the authenticated baseline is used');
  assert.match(clean.envFile, /^MIGRATIONS_CHANGED=0$/m);
  assert.match(clean.envFile, /^BASELINE_PROBLEM=$/m, 'a whitespace problem is not passed on as one');
  assert.doesNotMatch(clean.stdout + clean.stderr, /\(\s*\)/, 'no message renders an empty reason');
});

test('a migration change needs both the operator attestation and verified host evidence', () => {
  const repo = makeGateRepo();
  writeFile(repo.dir, 'backend/src/database/migrations/002-extra.js', 'module.exports = {};\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'add a migration');
  const sha = repo.git('rev-parse', 'HEAD');

  const blocked = runMigrationGate(repo, { sha });
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.match(blocked.envFile, /^MIGRATIONS_CHANGED=1$/m);
  assert.match(blocked.stdout, /002-extra\.js/, 'the operator sees which migration files changed');

  const attestedWithoutEvidence = runMigrationGate(repo, { sha, preapproved: true });
  assert.equal(attestedWithoutEvidence.status, 1, attestedWithoutEvidence.stdout + attestedWithoutEvidence.stderr);
  assert.match(attestedWithoutEvidence.stdout + attestedWithoutEvidence.stderr, /no verified host migration report/i);

  const attested = runMigrationGate(repo, { sha, preapproved: true, migrationEvidence: 'ok' });
  assert.equal(attested.status, 0, attested.stdout + attested.stderr);
  assert.match(attested.summary, /changes migration files/);
  assert.match(attested.summary, /verified host migration report/i);
});

test('a failing git diff blocks the release instead of reading as no change', () => {
  const repo = makeGateRepo();
  writeFile(repo.dir, 'src/app.js', 'console.log(2);\n');
  repo.git('commit', '-qam', 'no migration change');
  const sha = repo.git('rev-parse', 'HEAD');

  // `git diff` fails, the other git commands keep working: exactly the case
  // `|| true` used to turn into an empty diff.
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-shim-'));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const shimPath = path.join(shim, 'git');
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh\nif [ "$1" = "diff" ]; then\n  echo "fatal: simulated git diff failure" >&2\n  exit 128\nfi\nexec "${realGit}" "$@"\n`,
  );
  fs.chmodSync(shimPath, 0o755);

  const blocked = runMigrationGate(repo, { sha, pathPrefix: shim });
  assert.notEqual(blocked.status, 0, `a failed diff must not open the gate: ${blocked.stdout}${blocked.stderr}`);
  assert.match(blocked.stdout + blocked.stderr, /migration diff .* failed/i);
  assert.match(blocked.envFile, /^BASELINE_UNKNOWN=1$/m, 'the change set is unknown, not empty');
  assert.match(blocked.envFile, /^MIGRATIONS_CHANGED=0$/m);

  // Only the operator's own attestation lets it through, and it stays High Risk.
  const attestedWithoutEvidence = runMigrationGate(repo, { sha, preapproved: true, pathPrefix: shim });
  assert.equal(attestedWithoutEvidence.status, 1, attestedWithoutEvidence.stdout + attestedWithoutEvidence.stderr);
  assert.match(attestedWithoutEvidence.stdout + attestedWithoutEvidence.stderr, /no verified host migration report/i);

  const attested = runMigrationGate(repo, { sha, preapproved: true, pathPrefix: shim, migrationEvidence: 'ok' });
  assert.equal(attested.status, 0, attested.stdout + attested.stderr);
  assert.match(attested.summary, /\*\*HIGH\*\*/);
  assert.match(attested.summary, /could not be computed/);
});

/* ------------------------------------------------ environment identity (R11) */

test('a real release must state its environment identity', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });

    // Without CMEC_ENV the signed state could not say which host it belongs
    // to, so a staging and a production host could share a baseline. Refuse.
    const missing = runAgent({ appRoot, staging, healthBase: health.base, dropEnv: ['CMEC_ENV'] });
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /CMEC_ENV is not set/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'the refusal happens before any copy');
    assert.equal(exists(staging, `incoming/${COMMIT}/report.json`), false, 'no report claims a result');

    const unknown = runAgent({ appRoot, staging, healthBase: health.base, extraEnv: { CMEC_ENV: 'prodution' } });
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /not a known release environment/);

    // The staging dry-run workflow publishes nothing, so it stays usable
    // without a stated environment (the behaviour the workflow relies on).
    const dry = runAgent({ appRoot, staging, healthBase: null, args: ['--dry-run'], dropEnv: ['CMEC_ENV'] });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(reportOf(staging).result, 'dry_run');
  } finally {
    await health.close();
  }
});

test('a signed state from another environment is not a baseline for this one', tarTest, async () => {
  const { appRoot, staging, agentRoot, key } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    const { signDeployedState } = await loadAgent();
    // Same signing key, wrong identity: authentic, but not this host's state.
    const stagingState = signDeployedState(statePayload({ environment: 'staging' }), key.privateKey);
    fs.writeFileSync(path.join(agentRoot, 'state.json'), JSON.stringify(stagingState, null, 2));

    buildRelease({ staging, commit: COMMIT });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stderr);
    // A noop would have skipped the copy; the chain restart must apply it.
    assert.equal(reportOf(staging).result, 'applied');

    const state = JSON.parse(fs.readFileSync(path.join(agentRoot, 'state.json'), 'utf8'));
    assert.equal(state.payload.environment, 'production');
    assert.equal(state.payload.deployedSha, COMMIT);
    assert.equal(state.payload.sequence, 1, 'the chain restarted under the production identity');
  } finally {
    await health.close();
  }
});

test('the workflow verifier rejects a state from the other environment', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyBaseline } = await loadVerify();

  const productionState = signDeployedState(statePayload({ environment: 'production' }), privateKey);
  const matching = verifyBaseline({
    document: productionState,
    publicKeyPem,
    runs: [PUBLISH_RUN_A],
    currentRunId: '9999',
    expectedEnvironment: 'production',
  });
  assert.equal(matching.problem, null, matching.problem);
  assert.equal(matching.baseline, COMMIT);

  const mismatched = verifyBaseline({
    document: productionState,
    publicKeyPem,
    runs: [PUBLISH_RUN_A],
    currentRunId: '9999',
    expectedEnvironment: 'staging',
  });
  assert.equal(mismatched.baseline, null);
  assert.match(mismatched.problem, /belongs to "production", not "staging"/);
});

test('the publish workflow states the environment it verifies and gates for', () => {
  // The verifier can only bind a state to an environment when the caller says
  // which one it is. Without the flag the R11 check is inert and a staging
  // state would be accepted as a production baseline, so the wiring is pinned
  // here rather than left to review.
  const text = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
  // Three invocations: the deployed baseline, the migration gate, and the
  // publication proof that decides whether the release is announced at all.
  const invocations = text.split('tools/verify-deployed-state.mjs').slice(1);
  assert.equal(invocations.length, 3, 'publish.yml has the three expected verify-deployed-state invocations');
  for (const invocation of invocations) {
    const command = invocation.split('\n').slice(0, 9).join('\n');
    assert.match(command, /--environment production/, `each invocation states its expected environment: ${command}`);
  }
});

test('the gate is scoped to the environment it is told to evaluate', async () => {
  const { evaluateGate } = await loadVerify();
  const base = { baseline: COMMIT, problem: '', migrationsChanged: false, migrationPreapproved: false };

  // Stating the environment never opens the gate by itself.
  assert.equal(evaluateGate({ ...base, environment: 'production' }).allowed, true);
  const changed = evaluateGate({ ...base, migrationsChanged: true, environment: 'production' });
  assert.equal(changed.allowed, false);
  assert.equal(changed.highRisk, true);

  // A typo, an empty value or a non-release identity is refused, not ignored:
  // that is what stops a step copied from production from silently gating as
  // production on a staging host.
  for (const environment of ['prodution', '', '   ', 'development', 'test']) {
    const refused = evaluateGate({ ...base, environment });
    assert.equal(refused.allowed, false, JSON.stringify(environment));
    assert.equal(refused.highRisk, true);
    assert.match(refused.reason, /not a release environment/);
  }

  // Unstated keeps the documented behaviour the direct callers rely on.
  assert.equal(evaluateGate(base).allowed, true);
});

test('the verify CLI honours --environment, the flag publish.yml passes', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const tool = path.join(root, 'tools/verify-deployed-state.mjs');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-verify-cli-'));
  try {
    const stateFile = path.join(work, 'deployed.json');
    const keyFile = path.join(work, 'state-public-key.pem');
    const runsFile = path.join(work, 'publish-runs.json');
    fs.writeFileSync(stateFile, JSON.stringify(signDeployedState(statePayload({ environment: 'production' }), privateKey)));
    fs.writeFileSync(keyFile, publicKeyPem);
    fs.writeFileSync(runsFile, JSON.stringify([PUBLISH_RUN_A]));
    const args = ['--state', stateFile, '--public-key', keyFile, '--runs', runsFile, '--current-run', '9999'];

    const production = spawnSync(process.execPath, [tool, ...args, '--environment', 'production'], { encoding: 'utf8' });
    assert.equal(production.status, 0, production.stdout + production.stderr);
    assert.equal(JSON.parse(production.stdout).baseline, COMMIT);

    // The same authentic state is not a staging baseline.
    const staging = spawnSync(process.execPath, [tool, ...args, '--environment', 'staging'], { encoding: 'utf8' });
    assert.equal(staging.status, 1, staging.stdout + staging.stderr);
    const verdict = JSON.parse(staging.stdout);
    assert.equal(verdict.baseline, null);
    assert.match(verdict.problem, /belongs to "production", not "staging"/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the gate CLI refuses an unknown environment before it decides anything', () => {
  const tool = path.join(root, 'tools/verify-deployed-state.mjs');
  const args = ['--gate', '--baseline', COMMIT, '--problem', '', '--migrations-changed', '0', '--migration-preapproved', 'false'];

  const production = spawnSync(process.execPath, [tool, ...args, '--environment', 'production'], { encoding: 'utf8' });
  assert.equal(production.status, 0, production.stdout + production.stderr);
  assert.equal(JSON.parse(production.stdout).allowed, true);

  // The staging host's invocation is the same command with its own identity.
  const staging = spawnSync(process.execPath, [tool, ...args, '--environment', 'staging'], { encoding: 'utf8' });
  assert.equal(staging.status, 0, staging.stdout + staging.stderr);
  assert.equal(JSON.parse(staging.stdout).allowed, true);

  const unknown = spawnSync(process.execPath, [tool, ...args, '--environment', 'prodution'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1, unknown.stdout + unknown.stderr);
  assert.match(JSON.parse(unknown.stdout).reason, /not a release environment/);
});

/* --------------------------------------------- release provenance (P0-1) */

/*
 * P0-1: the staging dry run uploads into the same `incoming/<sha>` directory
 * the production cron reads, so "which workflow produced this package" cannot
 * be a manifest field — whoever can upload a package can write one. The
 * manifest is signed with a key that exists only in the owner-gated publish
 * job, and these cases pin every way a package can fail to prove it came from
 * that workflow: no provenance, a staging channel, a forged owner, another
 * run, another key, a tampered body or signature, an old format, a replay, and
 * a host with no trusted key at all.
 */

/** Runs the agent on a dead health URL: a refused package never probes. */
const runRefusingAgent = (appRoot, staging) =>
  runAgent({ appRoot, staging, healthBase: 'http://127.0.0.1:9/api/v1' });

test('a production package signed by the approved workflow is applied', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = reportOf(staging);
    assert.equal(report.result, 'applied');
    assert.equal(report.channel, 'production');
    assert.equal(readFile(appRoot, 'public/index.html'), 'released page\n');
  } finally {
    await health.close();
  }
});

test('a production package that cannot report its commit is refused before it is applied', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging, files: { 'backend/dist/modules/health/health.controller.js': 'no probe here\n' } });
    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1);
    const report = reportOf(staging);
    // Readiness alone would certify whichever process answered — possibly the
    // previous release. Without the commit probe there is nothing to prove, so
    // the package is refused instead of applied and rolled back.
    assert.equal(report.result, 'rejected');
    assert.match(report.errors.join(' '), /cannot prove which commit is running/);
    assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'nothing was replaced');
    assert.equal(exists(appRoot, '.deployed-sha'), false);
  } finally {
    await health.close();
  }
});

test('a package built by the real packager is applied by the agent', tarTest, async () => {
  const { appRoot, staging, release } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    const checkout = buildFakeCheckout();
    const built = modules.packager.packageRelease({
      root: checkout,
      outDir: path.join(checkout, 'release'),
      commit: COMMIT,
      repository: 'hgd/xdars',
      ref: 'refs/heads/main',
      workflowRun: WORKFLOW_RUN_A,
      channel: 'production',
      provenance: {
        privateKey: release.privateKey,
        repository: 'hgd/xdars',
        repositoryOwner: 'hgd',
        ref: 'refs/heads/main',
        runId: '1000',
        runAttempt: '1',
        actor: 'hgd',
        triggeringActor: 'hgd',
      },
    });
    const dir = path.join(staging, 'incoming', COMMIT);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(built.archivePath, path.join(dir, 'release.tar.gz'));
    fs.copyFileSync(built.manifestPath, path.join(dir, 'manifest.json'));

    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(reportOf(staging).result, 'applied', 'the producer and the agent agree on the signed contract');
  } finally {
    await health.close();
  }
});

test('a package staged by the staging dry run is refused and never applied', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  buildRelease({ staging, channel: 'staging' });
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const report = reportOf(staging);
  assert.equal(report.result, 'rejected');
  assert.equal(report.channel, 'staging');
  assert.match(report.errors.join(' '), /never applied/);
  assert.match(report.errors.join(' '), /publish\.yml/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n', 'nothing was written');
  assert.equal(exists(appRoot, '.deployed-sha'), false);
});

test('the production scanner never selects a staging-only package', async () => {
  const { staging } = makeWorkspace();
  const { pendingReleases, selectPendingRelease } = await loadAgent();

  buildRelease({ staging, channel: 'staging', builtAt: '2026-02-01T00:00:00.000Z' });
  const stagingOnly = pendingReleases(path.join(staging, 'incoming'));
  assert.equal(stagingOnly.length, 1);
  const refused = selectPendingRelease(stagingOnly);
  assert.equal(refused.candidate, null, 'a staging package is never a production candidate');
  assert.equal(refused.refused.length, 1);
  // A dry run may look at it; a real release never may.
  assert.equal(selectPendingRelease(stagingOnly, { allowStaging: true }).candidate.name, COMMIT);

  // Even when a staging upload is newer, the production package is the one a
  // real release acts on.
  buildRelease({ staging, builtAt: '2026-01-01T00:00:00.000Z' });
  buildRelease({ staging, commit: OTHER_COMMIT, channel: 'staging', builtAt: '2026-03-01T00:00:00.000Z' });
  const mixed = pendingReleases(path.join(staging, 'incoming'));
  const selected = selectPendingRelease(mixed);
  assert.equal(selected.candidate.manifest.commit, COMMIT);
  assert.equal(selected.refused.length, 1);
  assert.equal(selected.refused[0].release.manifest.commit, OTHER_COMMIT);
});

test('a dry run validates a staging package and still publishes nothing', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  buildRelease({ staging, channel: 'staging' });
  const result = runAgent({ appRoot, staging, healthBase: null, args: ['--dry-run'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'dry_run');
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
});

test('a package whose provenance names another owner is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  buildRelease({ staging, provenanceOverrides: { actor: 'collaborator', triggeringActor: 'collaborator' } });
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const report = reportOf(staging);
  assert.equal(report.result, 'rejected');
  assert.match(report.errors.join(' '), /the provenance actor/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
});

test('a package whose provenance names another workflow run is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const built = buildRelease({ staging });
  const privateKey = crypto.createPrivateKey(fs.readFileSync(releaseKeyFileOf(staging)));
  rewriteManifest(
    built.dir,
    resignProvenance(built.manifest, privateKey, (payload) => {
      payload.runId = '9999';
      payload.runAttempt = '7';
      payload.workflowRun = '9999/7';
    }),
  );
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /the provenance workflow run/);
});

test('a production package with no provenance is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  buildRelease({ staging, signed: false });
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /no provenance/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
});

test('a package signed by a key this host does not trust is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const untrusted = crypto.generateKeyPairSync('ed25519').privateKey;
  buildRelease({ staging, provenanceOverrides: { privateKey: untrusted } });
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /different key/);
});

test('a tampered manifest body is refused: the signed digest no longer matches', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const built = buildRelease({ staging });
  const edited = JSON.parse(JSON.stringify(built.manifest));
  edited.archive.sha256 = sha256('a different archive');
  rewriteManifest(built.dir, edited);
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /manifest digest/);
});

test('a tampered signature is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const built = buildRelease({ staging });
  const edited = JSON.parse(JSON.stringify(built.manifest));
  edited.provenance.signature = Buffer.from('not the real signature').toString('base64');
  rewriteManifest(built.dir, edited);
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /signature does not match/);
});

test('an old format-1 package cannot bypass the provenance gate', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const built = buildRelease({ staging });
  const legacy = {
    format: 1,
    commit: built.manifest.commit,
    builtAt: built.manifest.builtAt,
    workflowRun: built.manifest.workflowRun,
    migrationFiles: [],
    archive: built.manifest.archive,
    fileCount: built.manifest.files.length,
    files: built.manifest.files,
  };
  rewriteManifest(built.dir, legacy);
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  // It never even reaches the archive: an unsigned manifest claims no channel
  // this agent releases, so the scanner refuses it outright.
  assert.match(reportOf(staging).errors.join(' '), /never applied/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');

  // The manifest validator refuses the format itself, with the reason spelled
  // out, so an operator is never left guessing why an old package is refused.
  const { validateManifest } = await loadAgent();
  const verdict = validateManifest(legacy, COMMIT, { allowStaging: true });
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join(' '), /unsupported manifest format/);
});

test('a replayed package older than the freshness window is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const issuedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  buildRelease({ staging, provenanceOverrides: { issuedAt } });
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /older than/);
});

test('a host without the release public key refuses every production package', tarTest, async () => {
  const { appRoot, staging, release } = makeWorkspace();
  fs.rmSync(release.publicFile);
  buildRelease({ staging });
  const result = runRefusingAgent(appRoot, staging);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(reportOf(staging).result, 'rejected');
  assert.match(reportOf(staging).errors.join(' '), /no trusted release signing key/);
  assert.equal(readFile(appRoot, 'public/index.html'), 'previous page\n');
});

test('the workflows keep the provenance contract', () => {
  const publish = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
  const staging = fs.readFileSync(path.join(root, '.github/workflows/staging-dry-run.yml'), 'utf8');

  assert.match(publish, /--channel production/, 'the publish workflow signs a production package');
  assert.match(publish, /--provenance-key-file/, 'the publish workflow signs with the release key');
  assert.match(publish, /secrets\.RELEASE_PROVENANCE_KEY/, 'the key comes from a repository secret');

  assert.match(staging, /--channel staging/, 'the staging dry run packages the staging channel');
  assert.doesNotMatch(staging, /secrets\.RELEASE_PROVENANCE_KEY/, 'the staging dry run never receives the signing key');
  assert.doesNotMatch(staging, /--provenance-key-file/, 'the staging dry run cannot sign');
});

/* ------------------------- staging isolation (local-only dry run) */

/*
 * The staging dry run must have no way to touch production. Before this
 * section it uploaded into the same `incoming/<sha>` the production agent
 * consumes, with the production FTP account: even a package the agent refuses
 * could overwrite a pending production manifest, archive or report. These cases
 * pin the isolation — the workflow holds no credential and no upload client,
 * and the validation it runs stays inside its own package directory.
 */
const STAGING_WORKFLOW = path.join(root, '.github/workflows/staging-dry-run.yml');
const VALIDATOR = path.join(root, 'tools/validate-release-package.mjs');
const loadValidator = () => import(pathToFileURL(VALIDATOR).href);
const stagingWorkflow = () => fs.readFileSync(STAGING_WORKFLOW, 'utf8');

/** Every file under `dir` with its digest, for "nothing changed" comparisons. */
function snapshotTree(dir) {
  const snapshot = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      snapshot[path.relative(dir, absolute).split(path.sep).join('/')] = sha256File(absolute);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return snapshot;
}

test('the staging dry run holds no production credential and no upload path', () => {
  const text = stagingWorkflow();

  // No secret of any kind: it can neither sign a production package nor log in
  // anywhere.
  assert.doesNotMatch(text, /secrets\.[A-Za-z_]+/, 'the staging dry run uses no repository secret');
  assert.doesNotMatch(text, /FTP_(?:SERVER|USERNAME|PASSWORD|PORT)|FTP_TLS_HOST|RELEASE_PROVENANCE_KEY/, 'no FTP or signing secret is referenced');
  assert.doesNotMatch(text, /--provenance-key-file/, 'the staging dry run cannot sign');

  // No remote client, so there is no upload mechanism to reach a host with.
  for (const tool of ['lftp', 'curl', 'wget', 'sftp', 'scp', 'rsync', 'ftp://', 'sftp://']) {
    assert.equal(text.includes(tool), false, `the staging dry run never invokes ${tool}`);
  }

  // No production staging path, and no upload or delete verb.
  assert.doesNotMatch(text, /incoming\//, 'the staging dry run never names the production staging area');
  for (const verb of ['put -O', 'mirror ', 'mget ', 'rm -f', 'mkdir -p']) {
    assert.equal(text.includes(verb), false, `the staging dry run never runs "${verb}"`);
  }

  // It still builds, packages and validates what it produced, and reports it.
  assert.match(text, /deploy\/cpanel\/build\.sh/);
  assert.match(text, /tools\/package-cpanel-release\.mjs/);
  assert.match(text, /--channel staging/);
  assert.match(text, /tools\/validate-release-package\.mjs/);
  assert.match(text, /GITHUB_STEP_SUMMARY/, 'the result is reported in the job summary');
});

test('a staging run cannot overwrite a production manifest, archive or report', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const { staging } = makeWorkspace();

  // A production package is pending in the production staging area, with a
  // report from its publish run.
  buildRelease({ staging });
  const incoming = path.join(staging, 'incoming', COMMIT);
  fs.writeFileSync(path.join(incoming, 'report.json'), `${JSON.stringify({ commit: COMMIT, workflowRun: WORKFLOW_RUN_A, result: 'applied' })}\n`);
  const before = snapshotTree(staging);
  assert.ok(Object.keys(before).some((rel) => rel.endsWith('manifest.json')));

  // The dry run validates its own package, built and kept elsewhere.
  const checkout = buildFakeCheckout();
  const outDir = path.join(checkout, 'release');
  modules.packager.packageRelease({
    root: checkout,
    outDir,
    commit: OTHER_COMMIT,
    repository: 'hgd/xdars',
    ref: 'refs/heads/main',
    workflowRun: WORKFLOW_RUN_B,
    channel: 'staging',
  });
  const result = validatePackage({ dir: outDir, commit: OTHER_COMMIT, channel: 'staging' });
  assert.equal(result.ok, true, result.errors.join('; '));

  assert.deepEqual(snapshotTree(staging), before, 'the production staging area is byte-for-byte unchanged');
  assert.equal(fs.existsSync(path.join(staging, 'incoming', OTHER_COMMIT)), false, 'the dry run created nothing under incoming/');
  assert.equal(reportOf(staging).result, 'applied', 'the production report still says what the production run said');
});

test('the local staging validator checks the generated manifest and archive', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const build = () => {
    const checkout = buildFakeCheckout();
    const outDir = path.join(checkout, 'release');
    modules.packager.packageRelease({
      root: checkout,
      outDir,
      commit: COMMIT,
      repository: 'hgd/xdars',
      ref: 'refs/heads/main',
      workflowRun: WORKFLOW_RUN_A,
      channel: 'staging',
    });
    return outDir;
  };

  const good = validatePackage({ dir: build(), commit: COMMIT, channel: 'staging' });
  assert.equal(good.ok, true, good.errors.join('; '));
  assert.equal(good.manifest.channel, 'staging');
  assert.equal(good.manifest.provenance, undefined, 'a staging package is never signed');
  assert.equal(good.archive.sha256, sha256File(good.archive.path));
  for (const check of good.checks) assert.equal(check.ok, true, `${check.name}: ${check.detail}`);
  assert.ok(good.checks.some((check) => /archive members/.test(check.name)), 'archive members are inspected');
  assert.ok(good.checks.some((check) => /digest and size/.test(check.name)), 'every file digest and size is checked');

  // A manifest that misdescribes its archive is refused.
  const tampered = build();
  const manifestFile = path.join(tampered, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.archive.sha256 = sha256('another archive');
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const refused = validatePackage({ dir: tampered, commit: COMMIT, channel: 'staging' });
  assert.equal(refused.ok, false);
  assert.match(refused.errors.join(' '), /archive sha256/);

  // An archive that carries a link is refused, exactly as the agent refuses it.
  const linked = build();
  const evil = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-evil-'));
  fs.symlinkSync('/etc/passwd', path.join(evil, 'escape'));
  const tar = spawnSync('tar', ['-czf', path.join(evil, 'release.tar.gz'), '-C', evil, 'escape'], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  fs.copyFileSync(path.join(evil, 'release.tar.gz'), path.join(linked, 'release.tar.gz'));
  const withLink = validatePackage({ dir: linked, commit: COMMIT, channel: 'staging' });
  assert.equal(withLink.ok, false);
  assert.match(withLink.errors.join(' '), /symbolic link/);

  // A package built for another commit is refused.
  const wrongCommit = validatePackage({ dir: build(), commit: OTHER_COMMIT, channel: 'staging' });
  assert.equal(wrongCommit.ok, false);
  assert.match(wrongCommit.errors.join(' '), /commit does not match/);

  // A production package is never validated as a staging one.
  const mislabelled = build();
  const wrongChannel = validatePackage({ dir: mislabelled, commit: COMMIT, channel: 'production' });
  assert.equal(wrongChannel.ok, false);
  assert.match(wrongChannel.errors.join(' '), /channel|public key/);
});

test('the staging validator CLI reports its result and fails a bad package', tarTest, () => {
  const checkout = buildFakeCheckout();
  const outDir = path.join(checkout, 'release');
  modules.packager.packageRelease({
    root: checkout,
    outDir,
    commit: COMMIT,
    repository: 'hgd/xdars',
    ref: 'refs/heads/main',
    workflowRun: WORKFLOW_RUN_A,
    channel: 'staging',
  });
  const summary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-summary-')), 'summary.md');

  const ok = spawnSync(process.execPath, [VALIDATOR, '--dir', outDir, '--commit', COMMIT, '--channel', 'staging', '--summary', summary], {
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const parsed = JSON.parse(ok.stdout.trim().split('\n').pop());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.channel, 'staging');
  assert.ok(parsed.files > 0);
  const written = fs.readFileSync(summary, 'utf8');
  assert.match(written, /VALIDATED LOCALLY; NOTHING WAS UPLOADED/);
  assert.match(written, /does \*\*not\*\* test the real host agent/);

  const bad = spawnSync(process.execPath, [VALIDATOR, '--dir', outDir, '--commit', OTHER_COMMIT, '--channel', 'staging'], {
    encoding: 'utf8',
  });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /commit/);
});

/* ------------------- extraction safety (fail-closed validator) */

/*
 * The validator inspects an archive's members before it unpacks it, and that
 * inspection can reject a package: a symbolic link, a special file, a path that
 * leaves the release root. Unpacking an archive already classified as unsafe
 * would defeat the inspection entirely — the members were refused, then written
 * to disk anyway. These cases pin the ordering rather than the verdict: a
 * recording tar wrapper proves the extraction command is never invoked once any
 * earlier stage has failed, so a regression that re-introduces "inspect, then
 * extract regardless" fails here even though the package is refused either way.
 */

const TEMP_EXTRACT_PREFIX = 'cmec-validate-';
const tempExtractDirs = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(TEMP_EXTRACT_PREFIX));

/** A tar that logs every invocation, then runs the real one. */
function recordingTar() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-faketar-'));
  const log = path.join(dir, 'calls.log');
  const bin = path.join(dir, 'tar');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec tar "$@"\n`, { mode: 0o755 });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return {
    bin,
    calls,
    extractions: () => calls().filter((line) => line.split(/\s+/)[0].startsWith('-x')),
  };
}

/** A minimal ustar writer, so a fixture can carry any member type and any name. */
function ustar(members) {
  const blocks = [];
  for (const member of members) {
    const body = member.type === '0' ? Buffer.from(member.content || '', 'utf8') : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    header.write(member.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8);
    header.write('0000000\0', 108, 8);
    header.write('0000000\0', 116, 8);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    header.write('00000000000\0', 136, 12);
    header.write('        ', 148, 8);
    header.write(member.type, 156, 1);
    if (member.linkname) header.write(member.linkname, 157, 100, 'utf8');
    header.write('ustar\0', 257, 6);
    header.write('00', 263, 2);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

/** A valid staging package, built by the real packager. */
function buildStagingPackage() {
  const checkout = buildFakeCheckout();
  const outDir = path.join(checkout, 'release');
  modules.packager.packageRelease({
    root: checkout,
    outDir,
    commit: COMMIT,
    repository: 'hgd/xdars',
    ref: 'refs/heads/main',
    workflowRun: WORKFLOW_RUN_A,
    channel: 'staging',
  });
  return outDir;
}

/**
 * Rebuilds a package's archive from its own members plus crafted ones, and
 * keeps the manifest's archive digest and size true so the only check left to
 * fail is the one under test.
 */
function rebuildArchive(outDir, extraMembers) {
  const archivePath = path.join(outDir, 'release.tar.gz');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-rebuild-'));
  try {
    const tree = path.join(scratch, 'tree');
    fs.mkdirSync(tree);
    const unpacked = spawnSync('tar', ['-xzf', archivePath, '-C', tree], { encoding: 'utf8' });
    assert.equal(unpacked.status, 0, unpacked.stderr);

    const members = [];
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const absolute = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(absolute);
          continue;
        }
        assert.ok(entry.isFile(), `the built package holds only regular files: ${absolute}`);
        members.push({ name: path.relative(tree, absolute).split(path.sep).join('/'), type: '0', content: fs.readFileSync(absolute) });
      }
    };
    walk(tree);
    members.push(...extraMembers);
    fs.writeFileSync(archivePath, zlib.gzipSync(ustar(members), { level: 1 }));

    const manifestFile = path.join(outDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.archive.sha256 = sha256File(archivePath);
    manifest.archive.size = fs.statSync(archivePath).size;
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** A refused package that never reached tar, with its temporary tree cleaned up. */
function assertRefusedBeforeExtraction(result, tar, label) {
  // The extraction command first: that is the security claim, and the failure
  // message then names the tar invocation a regression actually made.
  assert.deepEqual(tar.extractions(), [], `${label}: the archive must never reach the extraction command`);
  assert.equal(result.ok, false, `${label}: the package must be refused`);
  assert.equal(result.extracted, false, `${label}: the result must record that nothing was unpacked`);
  assert.deepEqual(tempExtractDirs(), [], `${label}: no extraction directory may be left behind`);
}

test('the validator extracts a valid package exactly once', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const tar = recordingTar();
  const result = validatePackage({ dir: buildStagingPackage(), commit: COMMIT, channel: 'staging', tarBin: tar.bin });

  assert.equal(tar.extractions().length, 1, 'the archive is unpacked once, after every check has passed');
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.extracted, true);
  for (const check of result.checks) assert.equal(check.ok, true, `${check.name}: ${check.detail}`);
  assert.deepEqual(tempExtractDirs(), [], 'no temporary extraction directory survives a successful run');
});

test('a package carrying a symbolic link is refused and never extracted', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const tar = recordingTar();
  const dir = buildStagingPackage();
  rebuildArchive(dir, [{ name: 'public/escape', type: '2', linkname: '/etc/passwd' }]);

  const result = validatePackage({ dir, commit: COMMIT, channel: 'staging', tarBin: tar.bin });
  assert.match(result.errors.join(' '), /symbolic link/);
  assertRefusedBeforeExtraction(result, tar, 'symbolic link');
});

test('a package carrying a special file is refused and never extracted', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const tar = recordingTar();
  const dir = buildStagingPackage();
  // Type '6' is a FIFO: not a link, but still a file a release may never carry.
  rebuildArchive(dir, [{ name: 'public/pipe', type: '6' }]);

  const result = validatePackage({ dir, commit: COMMIT, channel: 'staging', tarBin: tar.bin });
  assert.match(result.errors.join(' '), /special file/);
  assertRefusedBeforeExtraction(result, tar, 'special file');
});

test('an archive with an unsafe member path is refused and never extracted', tarTest, async () => {
  const { validatePackage } = await loadValidator();

  for (const [label, name] of [
    ['traversal', '../escaped.txt'],
    ['absolute', '/tmp/escaped.txt'],
    ['host config', '.env'],
  ]) {
    const tar = recordingTar();
    const dir = buildStagingPackage();
    rebuildArchive(dir, [{ name, type: '0', content: 'escaped\n' }]);

    const result = validatePackage({ dir, commit: COMMIT, channel: 'staging', tarBin: tar.bin });
    assert.match(result.errors.join(' '), /archive entry/, `${label}: inspection must reject the member`);
    assertRefusedBeforeExtraction(result, tar, label);
  }
});

test('a rejected archive never writes outside the extraction directory', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const tar = recordingTar();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-outside-'));
  const dir = buildStagingPackage();
  // The shape that made the old flow dangerous: a link out of the tree, plus a
  // member that lands through it. Unpacking this writes outside the package.
  rebuildArchive(dir, [
    { name: 'public/escape', type: '2', linkname: outside },
    { name: 'public/escape/pwned.txt', type: '0', content: 'pwned\n' },
  ]);

  const result = validatePackage({ dir, commit: COMMIT, channel: 'staging', tarBin: tar.bin });
  assert.match(result.errors.join(' '), /symbolic link/);
  assertRefusedBeforeExtraction(result, tar, 'escape through a link');
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was created outside the package');
});

test('an archive whose digest or size does not match the manifest is never extracted', tarTest, async () => {
  const { validatePackage } = await loadValidator();

  for (const [label, mutate, expected] of [
    ['digest', (manifest) => { manifest.archive.sha256 = sha256('another archive'); }, /archive sha256/],
    ['size', (manifest) => { manifest.archive.size += 1; }, /archive size/],
  ]) {
    const tar = recordingTar();
    const dir = buildStagingPackage();
    const manifestFile = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    mutate(manifest);
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

    const result = validatePackage({ dir, commit: COMMIT, channel: 'staging', tarBin: tar.bin });
    assert.match(result.errors.join(' '), expected, `${label}: the mismatch must be reported`);
    assertRefusedBeforeExtraction(result, tar, `${label} mismatch`);
  }
});

test('an archive that disagrees with the manifest file list is never extracted', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  const tar = recordingTar();
  const dir = buildStagingPackage();
  const manifestFile = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const dropped = manifest.files.splice(manifest.files.findIndex((entry) => entry.path === 'public/assets/app.0123456789abcdef.js'), 1);
  assert.equal(dropped.length, 1, 'the fixture drops a real, non-required file');
  manifest.fileCount = manifest.files.length;
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  const result = validatePackage({ dir, commit: COMMIT, channel: 'staging', tarBin: tar.bin });
  assert.match(result.errors.join(' '), /exactly the files the manifest lists/);
  assertRefusedBeforeExtraction(result, tar, 'file list mismatch');
});

test('temporary extraction directories are cleaned up after success and failure', tarTest, async () => {
  const { validatePackage } = await loadValidator();
  assert.deepEqual(tempExtractDirs(), [], 'the run starts with no leftover extraction directory');

  const good = validatePackage({ dir: buildStagingPackage(), commit: COMMIT, channel: 'staging' });
  assert.equal(good.ok, true, good.errors.join('; '));
  assert.equal(good.extracted, true);
  assert.deepEqual(tempExtractDirs(), [], 'success leaves no extraction directory');

  // A package that passes inspection but fails on the extracted contents: the
  // tree is created, then removed, and the failure is still reported.
  const tampered = buildStagingPackage();
  const manifestFile = path.join(tampered, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.files.find((entry) => entry.path === 'public/index.html').sha256 = sha256('not the file');
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const bad = validatePackage({ dir: tampered, commit: COMMIT, channel: 'staging' });
  assert.equal(bad.ok, false);
  assert.equal(bad.extracted, true, 'this package is extracted, then refused on its contents');
  assert.match(bad.errors.join(' '), /digest and size/);
  assert.deepEqual(tempExtractDirs(), [], 'failure leaves no extraction directory');
});

/* ------------- the agent unpacks a private copy, never the upload ---------- */

/*
 * The upload lives in the FTP-writable staging root. Hashing that file and then
 * handing the same path to `tar` leaves a window: whoever can write the staging
 * directory can replace the archive between the checksum and the extraction,
 * and `tar` writes the next entry *through* a symbolic link member — outside the
 * extraction directory, as the application user, before any per-file check runs.
 * These cases pin the fix: the agent verifies and unpacks one private copy
 * inside the agent root, so the bytes checked are the bytes extracted.
 */

/** A tar that swaps the upload for a hostile archive whenever it unpacks it. */
function swappingTar({ staging, hostile }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-swaptar-'));
  const log = path.join(dir, 'calls.log');
  const bin = path.join(dir, 'tar');
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$1" in\n  -x*)\n    case "$2" in\n      "${staging}"/*) cp "${hostile}" "$2" ;;\n    esac\n    ;;\nesac\nexec tar "$@"\n`,
    { mode: 0o755 },
  );
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return {
    bin,
    calls,
    extractions: () => calls().filter((line) => line.split(/\s+/)[0].startsWith('-x')),
  };
}

test('the agent verifies and unpacks a private copy, not the FTP-writable upload', tarTest, async () => {
  const { base, appRoot, staging, agentRoot } = makeWorkspace();
  const health = await startHealth({ appRoot });
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  // The archive an FTP writer would swap in: a symbolic link out of the
  // extraction directory, then a file written through it.
  const hostile = path.join(base, 'hostile.tar.gz');
  writeHostileArchive(hostile, [
    { name: './escape', type: '2', linkname: outside },
    { name: './escape/pwned.txt', content: 'written outside the extraction directory\n' },
  ]);
  const swapTar = swappingTar({ staging, hostile });
  try {
    buildRelease({ staging });
    const result = runAgent({
      appRoot,
      staging,
      healthBase: health.base,
      extraEnv: { CMEC_TAR_BIN: swapTar.bin },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(reportOf(staging).result, 'applied', 'the signed package itself is still applied');

    // The swap rule is armed against every path under the staging root; it only
    // fires when the agent hands that path to `tar`. An empty directory here is
    // the guarantee: the upload can change after the checksum without changing
    // what is unpacked.
    assert.deepEqual(fs.readdirSync(outside), [], 'an FTP writer must not be able to swap the archive that is unpacked');

    const extractions = swapTar.extractions();
    assert.equal(extractions.length, 1, 'the archive is unpacked exactly once');
    const source = extractions[0].split(/\s+/)[1];
    assert.ok(
      !path.resolve(source).startsWith(path.resolve(staging) + path.sep),
      `the extraction source must be outside the FTP staging root, got ${source}`,
    );
    assert.ok(
      path.resolve(source).startsWith(path.resolve(agentRoot) + path.sep),
      `the extraction source must be the agent's private copy, got ${source}`,
    );
  } finally {
    await health.close();
  }
});

test('the agent refuses a hostile archive before it is unpacked', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  const tar = recordingTar();
  try {
    const { dir, manifest } = buildRelease({ staging });
    // A package whose manifest agrees with its archive byte for byte, so only
    // the member inspection can refuse it: the digest and size gates pass.
    const hostile = path.join(dir, 'release.tar.gz');
    writeHostileArchive(hostile, [
      { name: './public/index.html', content: 'released page\n' },
      { name: './escape', type: '2', linkname: '/tmp' },
    ]);
    manifest.archive.sha256 = sha256File(hostile);
    manifest.archive.size = fs.statSync(hostile).size;
    const privateKey = crypto.createPrivateKey(fs.readFileSync(releaseKeyFileOf(staging)));
    const resigned = resignProvenance(manifest, privateKey, (payload) => {
      payload.archiveSha256 = manifest.archive.sha256;
      payload.manifestDigest = modules.agent.manifestDigest(manifest);
    });
    rewriteManifest(dir, resigned);

    const result = runAgent({
      appRoot,
      staging,
      healthBase: health.base,
      extraEnv: { CMEC_TAR_BIN: tar.bin },
    });
    assert.equal(result.status, 1, result.stderr);
    const report = reportOf(staging);
    // Inspection refuses the archive; either refusal result is a package that
    // was not applied. The ordering claim below is the security one.
    assert.ok(['rejected', 'failed'].includes(report.result), `expected a refusal, got ${report.result}`);
    assert.match(report.errors.join(' '), /symbolic link/);
    assert.deepEqual(tar.extractions(), [], 'a refused archive must never reach the extraction command');
  } finally {
    await health.close();
  }
});

test('an archive that is not a regular file is refused', tarTest, async () => {
  const { appRoot, staging } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    const { dir, archive } = buildRelease({ staging });
    const elsewhere = path.join(dir, 'uploaded-elsewhere.tar.gz');
    fs.copyFileSync(archive, elsewhere);
    fs.rmSync(archive);
    fs.symlinkSync(elsewhere, archive);

    const result = runAgent({ appRoot, staging, healthBase: health.base });
    assert.equal(result.status, 1, result.stderr);
    assert.match(reportOf(staging).errors.join(' '), /not a regular file/);
  } finally {
    await health.close();
  }
});

test('a truncated gzip archive is refused instead of unpacked', tarTest, async () => {
  const { gunzipArchive } = await loadAgent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-truncated-'));
  try {
    const tree = path.join(dir, 'tree');
    writeFile(tree, 'public/index.html', 'page\\n');
    const full = path.join(dir, 'full.tar.gz');
    const built = spawnSync('tar', ['-czf', full, '-C', tree, '.'], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const truncated = path.join(dir, 'truncated.tar.gz');
    fs.writeFileSync(truncated, fs.readFileSync(full).subarray(0, 120));
    await assert.rejects(() => gunzipArchive(truncated, path.join(dir, 'truncated.tar'), 1024 * 1024), /gzip decompression failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------- publication proof (signed state) */

/*
 * The workflow's trigger is `report.json`, a file inside the FTP staging root
 * that the FTP account can write. Matching it to the commit and the run narrows
 * that but does not authenticate it: a report that names both, written by
 * anyone holding the FTP credential, would announce a release the host never
 * applied. These cases pin the rule that closes that hole — the release counts
 * only when the agent's Ed25519-signed state records this run's applied/noop
 * result, this commit and this run.
 */

test('a genuine publish is proved by the signed state the agent writes', tarTest, async () => {
  const { appRoot, staging, key } = makeWorkspace();
  const health = await startHealth({ appRoot });
  try {
    buildRelease({ staging });
    assert.equal(runAgent({ appRoot, staging, healthBase: health.base }).status, 0);

    const { verifyPublishedProof } = await loadVerify();
    const mirror = JSON.parse(readFile(staging, 'deployed.json'));
    const proof = verifyPublishedProof({
      document: mirror,
      publicKeyPem: key.publicKeyPem,
      expectedCommit: COMMIT,
      expectedRun: WORKFLOW_RUN_A,
      expectedEnvironment: 'production',
    });
    assert.equal(proof.problem, null, proof.problem);
    assert.equal(proof.ok, true);
    assert.equal(proof.deployedSha, COMMIT);
    assert.equal(proof.deployedRun, WORKFLOW_RUN_A, 'the state names the run that deployed it');
    assert.equal(proof.lastCommit, COMMIT);
    assert.equal(proof.lastResult, 'applied');
  } finally {
    await health.close();
  }
});

test('a report written into the staging root proves nothing without the signed state', tarTest, async () => {
  // No agent run: this is exactly what a writer with the FTP credential can
  // produce — a report that names the commit and the run the workflow expects.
  const { staging, key } = makeWorkspace();
  const { dir } = buildRelease({ staging });
  fs.writeFileSync(
    path.join(dir, 'report.json'),
    `${JSON.stringify({ format: 1, result: 'applied', commit: COMMIT, workflowRun: WORKFLOW_RUN_A, health: { ok: true, deployedCommit: COMMIT } }, null, 2)}\n`,
  );
  assert.equal(exists(staging, 'deployed.json'), false, 'no agent ran, so no signed state exists');

  const { verifyPublishedProof } = await loadVerify();
  const proof = verifyPublishedProof({
    document: null,
    publicKeyPem: key.publicKeyPem,
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(proof.ok, false, 'the report on its own must never be a proof');
  assert.match(proof.problem, /no signed deployment state/);
});

test('the proof refuses a state from another run, another commit, a dry run or another environment', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const { verifyPublishedProof } = await loadVerify();
  const signed = (overrides = {}) => {
    const payload = statePayload({ environment: 'production', ...overrides });
    return JSON.parse(JSON.stringify(signDeployedState(payload, privateKey)));
  };
  const prove = (overrides, expectations = {}) =>
    verifyPublishedProof({
      document: signed(overrides),
      publicKeyPem,
      expectedCommit: COMMIT,
      expectedRun: WORKFLOW_RUN_A,
      expectedEnvironment: 'production',
      ...expectations,
    });

  // A replay of an older run for the same commit.
  const otherRun = prove({ deployedRun: WORKFLOW_RUN_B, lastWorkflowRun: WORKFLOW_RUN_B });
  assert.equal(otherRun.ok, false);
  assert.match(otherRun.problem, /names publish run 1000\/2 for .* not this run \(1000\/1\)/);

  // A state that names another commit as the deployed or the last one.
  const otherCommit = prove({ deployedSha: OTHER_COMMIT, lastCommit: OTHER_COMMIT });
  assert.equal(otherCommit.ok, false);
  assert.match(otherCommit.problem, /last release was b{40}/);

  // A dry run is a validation, not a publish.
  const dryRun = prove({ lastResult: 'dry_run' });
  assert.equal(dryRun.ok, false);
  assert.match(dryRun.problem, /"dry_run"/);

  // A failed release wrote a state too; it never proves a publish.
  const failed = prove({ lastResult: 'failed' });
  assert.equal(failed.ok, false);

  // A staging host's state cannot prove a production publish.
  const staging = prove({ environment: 'staging' });
  assert.equal(staging.ok, false);
  assert.match(staging.problem, /belongs to "staging", not "production"/);

  // An edited payload no longer verifies.
  const edited = signed();
  edited.payload.deployedSha = OTHER_COMMIT;
  const forged = verifyPublishedProof({
    document: edited,
    publicKeyPem,
    expectedCommit: OTHER_COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(forged.ok, false);
  assert.match(forged.problem, /not authentic/);

  // No trusted key configured: refused, never assumed.
  const noKey = verifyPublishedProof({
    document: signed(),
    publicKeyPem: '',
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
  });
  assert.equal(noKey.ok, false);
  assert.match(noKey.problem, /no trusted signing key/);

  // A malformed expectation is an error, not a pass.
  assert.throws(
    () => verifyPublishedProof({ document: signed(), publicKeyPem, expectedCommit: 'abc1234', expectedRun: WORKFLOW_RUN_A }),
    /full 40-character/,
  );
  assert.throws(
    () => verifyPublishedProof({ document: signed(), publicKeyPem, expectedCommit: COMMIT, expectedRun: 'latest' }),
    /<run id>\/<attempt>/,
  );
});

test('the publish workflow can run the proof from the command line', async () => {
  const { privateKey, publicKeyPem } = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-proof-'));
  try {
    const stateFile = path.join(dir, 'deployed.json');
    const keyFile = path.join(dir, 'state-public-key.pem');
    fs.writeFileSync(keyFile, publicKeyPem);
    fs.writeFileSync(stateFile, JSON.stringify(signDeployedState(statePayload({ environment: 'production' }), privateKey)));

    const run = (commit, runPair) =>
      spawnSync(
        process.execPath,
        [
          VERIFY_TOOL,
          '--published',
          '--state',
          stateFile,
          '--public-key',
          keyFile,
          '--expected-commit',
          commit,
          '--expected-run',
          runPair,
          '--environment',
          'production',
        ],
        { encoding: 'utf8' },
      );

    const proved = run(COMMIT, WORKFLOW_RUN_A);
    assert.equal(proved.status, 0, proved.stdout + proved.stderr);
    const verdict = JSON.parse(proved.stdout);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.deployedRun, WORKFLOW_RUN_A);

    // The same state, a different run: the workflow must not go green.
    const wrongRun = run(COMMIT, WORKFLOW_RUN_B);
    assert.equal(wrongRun.status, 1);
    assert.equal(JSON.parse(wrongRun.stdout).ok, false);

    const wrongCommit = run(OTHER_COMMIT, WORKFLOW_RUN_A);
    assert.equal(wrongCommit.status, 1);
    assert.equal(JSON.parse(wrongCommit.stdout).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------- the shipped state-read step body */

/*
 * The pre-flight reads `<staging>/deployed.json` over FTPS. It used to
 * pre-create that file and run lftp with `|| true`, so a connection failure, a
 * timeout, a permission denial or a partial body arrived at the verifier as an
 * empty file — indistinguishable from a host that has no state yet, i.e. a
 * first-install bootstrap. These cases run the shipped step body with a fake
 * `lftp` on PATH and read the outcome it writes, so the transport failures are
 * covered by the same tests as the block itself.
 */

const STATE_READ_STEP = 'Read and verify the deployed baseline';

// A stand-in for lftp: `lftp -f <script>`, with the outcome chosen by env.
const FAKE_LFTP = [
  '#!/bin/sh',
  'script="$2"',
  'mode="${FAKE_LFTP_MODE:-present}"',
  'state="${FAKE_LFTP_STATE_FILE:-}"',
  "if grep -q 'cls -1' \"$script\"; then",
  '  case "$mode" in',
  "    absent) printf 'other.txt\\n'; exit 0 ;;",
  "    perm) printf 'deployed.json\\nother.txt\\n'; exit 0 ;;",
  "    connfail) echo 'open: Connection refused' >&2; exit 1 ;;",
  "    timeout) echo 'Operation timed out' >&2; exit 1 ;;",
  "    partial) echo 'open: Connection reset by peer' >&2; exit 1 ;;",
  "    *) printf 'deployed.json\\n'; exit 0 ;;",
  '  esac',
  'fi',
  'case "$mode" in',
  '  present) [ -n "$state" ] && cat "$state"; exit 0 ;;',
  '  empty) exit 0 ;;',
  "  absent) echo 'cat: deployed.json: No such file or directory' >&2; exit 1 ;;",
  "  connfail) echo 'open: Connection refused for user deploy@host' >&2; exit 1 ;;",
  "  timeout) echo 'Operation timed out' >&2; exit 1 ;;",
  "  perm) echo 'cat: Access denied' >&2; exit 1 ;;",
  "  partial) printf '{\"format\":1'; echo 'read error: connection reset' >&2; exit 1 ;;",
  'esac',
  '',
].join('\n');

/** Runs the shipped state-read step with a fake lftp and reads its outcome. */
function runStateReadStep({ mode, stateDocument, publicKeyPem = '', extraEnv = {} }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-state-read-'));
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'lftp'), FAKE_LFTP, { mode: 0o755 });
  // gh is not what this step is about; keep its absence deterministic.
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // The preceding step writes the FTPS connection script.
  fs.writeFileSync(path.join(work, 'ftps-head.txt'), 'set cmd:verbose off\nopen -u user host\n');
  const stateFile = path.join(work, 'host-state.json');
  if (stateDocument !== undefined) fs.writeFileSync(stateFile, stateDocument);
  const envFile = path.join(work, 'github-env');
  fs.writeFileSync(envFile, '');
  const script = path.join(work, 'step.sh');
  fs.writeFileSync(script, publishStepScript(STATE_READ_STEP));

  const result = spawnSync('bash', [script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: work,
      GITHUB_ENV: envFile,
      GITHUB_STEP_SUMMARY: path.join(work, 'summary'),
      FTP_PASSWORD: 'not-a-real-password',
      STATE_SIGNING_PUBLIC_KEY: publicKeyPem,
      GH_REPO: 'owner/repo',
      GH_TOKEN: '',
      CURRENT_RUN_ID: '9999',
      CURRENT_RUN_ATTEMPT: '1',
      FAKE_LFTP_MODE: mode,
      FAKE_LFTP_STATE_FILE: stateFile,
      ...extraEnv,
    },
  });
  return { ...result, envFile: fs.readFileSync(envFile, 'utf8') };
}

test('the state read is neither pre-created nor swallowed', () => {
  const script = publishStepScript(STATE_READ_STEP);
  // Comments explain the old defect, so only executable lines are checked.
  const body = script
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(body, /lftp[^\n]*\|\| true/, 'a failed read must not be ignored');
  assert.ok(!script.includes(': > "$RUNNER_TEMP/deployed.json"'), 'the state file must not be pre-created empty');
  assert.match(script, /--state-status/, 'the observed read outcome reaches the verifier');
  assert.match(script, /cls -1/, 'absence is proved by a listing, not by an empty file');
});

test('a present state is read and authenticated before the build', async () => {
  const key = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const document = JSON.stringify(signDeployedState(statePayload({ environment: 'production' }), key.privateKey));

  const run = runStateReadStep({ mode: 'present', stateDocument: document, publicKeyPem: key.publicKeyPem });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=present$/m);
  assert.doesNotMatch(run.stdout, /::error::/, 'a readable, authentic state never stops the release');
});

test('an absent state on a reachable host is the explicit bootstrap', () => {
  // The key is still required: the bootstrap skips the state, not the trust root.
  const run = runStateReadStep({ mode: 'absent', publicKeyPem: newKeyPair().publicKeyPem });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=absent$/m);
  assert.match(run.stdout, /has no deployed\.json/);
});

test('a connection failure stops the release and is never a first install', () => {
  const run = runStateReadStep({ mode: 'connfail' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=unreadable$/m);
  assert.match(run.stdout, /could not be read/);
  assert.match(run.stdout, /connection failed/);
  assert.match(run.stdout, /nothing was built, uploaded or applied/);
  // The raw FTPS stderr is classified, never printed: it names the account.
  assert.doesNotMatch(run.stdout, /deploy@host/);
});

test('a timeout stops the release', () => {
  const run = runStateReadStep({ mode: 'timeout' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=unreadable$/m);
  assert.match(run.stdout, /timed out/);
});

test('a permission denial on an existing state stops the release', () => {
  const run = runStateReadStep({ mode: 'perm' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=unreadable$/m);
  assert.match(run.stdout, /exists on the host but could not be read/);
});

test('a partial body stops the release', () => {
  const run = runStateReadStep({ mode: 'partial' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=unreadable$/m);
  assert.match(run.stdout, /partial body/);
});

test('an existing but empty state file stops the release', () => {
  const run = runStateReadStep({ mode: 'empty' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=present$/m);
  assert.match(run.stdout, /empty/);
  assert.match(run.stdout, /not a first install/);
});

test('a present state the configured key cannot authenticate stops the release', async () => {
  const hostKey = newKeyPair();
  const { signDeployedState } = await loadAgent();
  const document = JSON.stringify(signDeployedState(statePayload({ environment: 'production' }), hostKey.privateKey));

  const run = runStateReadStep({ mode: 'present', stateDocument: document, publicKeyPem: newKeyPair().publicKeyPem });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Release pre-flight refused/);
});

test('no migration attestation can step around a failed state read', () => {
  const run = runStateReadStep({ mode: 'connfail', extraEnv: { MIGRATION_PREAPPROVED: 'true', INPUT_MIGRATION_PREAPPROVED: 'true' } });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.envFile, /^STATE_STATUS=unreadable$/m);
  assert.doesNotMatch(run.envFile, /^PREVIOUS_SHA=/m);
});
