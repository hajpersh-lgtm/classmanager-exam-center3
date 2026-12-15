'use strict';
/*
 * Host agent upgrade readiness (deploy/cpanel/agent/apply-release.mjs).
 *
 * What this suite proves, without a host:
 *   - the command line is a boundary: `--version`, `--preflight` and `--help`
 *     are answered before any configuration is read, and an argument the agent
 *     does not understand is a configuration error (exit 2) instead of being
 *     ignored — an ignored flag is how a dry run becomes a real release;
 *   - `--version` and `--preflight` write nothing, take no lock and probe no URL;
 *   - a lock left behind by a killed run is taken over immediately instead of
 *     blocking the next run for the full stale window, and when several real
 *     processes race for that takeover exactly one of them ends up owning it;
 *   - the preflight checks the upgrade depends on (application root, agent
 *     containment, both keys, release-path symlinks, environment, health URL,
 *     existing state) are a pure function of the file system, so they run here
 *     against throwaway directories;
 *   - the fail-closed contract is intact: a format-1 manifest, a staging
 *     package, a tampered provenance, a tampered or foreign state are all
 *     refused, and a state written before the `environment` field still verifies.
 *
 * Nothing here reaches a host, a network, FTP or Production: every path is a
 * temporary directory and every key is generated inside the test.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const AGENT = path.join(root, 'deploy', 'cpanel', 'agent', 'apply-release.mjs');

const TAR_AVAILABLE = spawnSync('tar', ['--version'], { encoding: 'utf8' }).status === 0;
const tarTest = { skip: TAR_AVAILABLE ? false : 'tar is not installed here' };
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

let modulePromise;
const load = () => (modulePromise ??= import('../deploy/cpanel/agent/apply-release.mjs'));

/* --------------------------------------------------------------- fixtures */

const REQUIRED_RELEASE_FILES = [
  'public/index.html',
  'backend/dist/main.js',
  'deploy/cpanel/server.js',
  'src/core/grading.js',
];

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A throwaway host layout: app root, staging root, agent root and both keys. */
function makeHost() {
  const dir = tempDir('cmec-upgrade-');
  const appRoot = path.join(dir, 'xdars');
  const stagingRoot = path.join(dir, 'xdars-deploy');
  const agentRoot = path.join(dir, 'xdars-deploy-agent');

  fs.mkdirSync(path.join(appRoot, 'deploy', 'cpanel'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'deploy', 'cpanel', 'server.js'), '// passenger entry\n');
  fs.mkdirSync(path.join(stagingRoot, 'incoming'), { recursive: true });
  fs.mkdirSync(agentRoot, { recursive: true });

  const statePair = crypto.generateKeyPairSync('ed25519');
  const stateKey = path.join(agentRoot, 'state-signing.key');
  fs.writeFileSync(stateKey, statePair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });

  const releasePair = crypto.generateKeyPairSync('ed25519');
  const releaseKey = path.join(agentRoot, 'release-signing.pub');
  fs.writeFileSync(releaseKey, releasePair.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });

  return { dir, appRoot, stagingRoot, agentRoot, stateKey, releaseKey, statePair, releasePair };
}

/** The environment a real run would see, with every CMEC_* variable removed. */
function agentEnv(overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('CMEC_')) env[key] = value;
  return Object.assign(env, overrides);
}

const runAgent = (args, env) => spawnSync(process.execPath, [AGENT, ...args], { encoding: 'utf8', env });

const listing = (dir) => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

/* ------------------------------------------------------------ arguments */

test('the parser accepts one mode at a time and refuses everything else', async () => {
  const { parseAgentArguments } = await load();

  for (const [flag, key] of [
    ['--version', 'version'],
    ['--preflight', 'preflight'],
    ['--dry-run', 'dryRun'],
    ['--help', 'help'],
  ]) {
    const parsed = parseAgentArguments([flag]);
    assert.equal(parsed.ok, true, parsed.errors.join('; '));
    assert.equal(parsed[key], true, flag);
  }
  assert.equal(parseAgentArguments(['-h']).help, true, '-h is the short form of --help');

  for (const argv of [['--versoin'], ['--version=1'], ['--dryrun'], ['apply'], [''], ['--preflight', '--version']]) {
    const parsed = parseAgentArguments(argv);
    assert.equal(parsed.ok, false, `${JSON.stringify(argv)} must be refused`);
    assert.ok(parsed.errors.length > 0, `${JSON.stringify(argv)} must name a problem`);
  }
});

test('--version answers the contract before config(), and creates nothing', () => {
  const host = makeHost();
  const missingAgentRoot = path.join(host.dir, 'agent-root-that-does-not-exist');
  // A hostile environment: an invalid CMEC_ENV and roots that do not exist would
  // make a release run fail, and must not make --version fail or write anything.
  const run = runAgent(['--version'], agentEnv({
    CMEC_ENV: 'not-a-real-environment',
    CMEC_APP_ROOT: path.join(host.dir, 'no-app-root'),
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: missingAgentRoot,
  }));

  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stderr, '');
  const identity = JSON.parse(run.stdout);
  assert.equal(identity.manifestFormat, 2);
  assert.equal(identity.stateFormat, 2);
  assert.equal(identity.checks, undefined, '--version does not run the preflight');
  assert.equal(fs.existsSync(missingAgentRoot), false, 'nothing is created in the agent root');
});

test('an unknown argument is refused before the lock, the file system or a release run', () => {
  const host = makeHost();
  const run = runAgent(['--versoin'], agentEnv({
    CMEC_ENV: 'production',
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
    CMEC_HEALTH_BASE_URL: 'https://example.test/api/v1',
  }));

  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /unknown argument "--versoin"/);
  assert.match(run.stderr, /usage:/);
  assert.equal(run.stdout, '', 'a refused run prints no report');
  assert.deepEqual(listing(host.agentRoot).filter((name) => name === 'lock' || name === 'reports'), []);
});

test('--help prints the usage and exits 0 without touching anything', () => {
  const run = runAgent(['--help'], agentEnv());
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^usage:/);
  assert.match(run.stdout, /--preflight/);
});

test('--dry-run is parsed as a dry run, so it does not require CMEC_ENV', () => {
  const host = makeHost();
  const run = runAgent(['--dry-run'], agentEnv({
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
  }));

  // An empty incoming directory: a clean dry run prints nothing and exits 0.
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stderr, /CMEC_ENV is not set/);
  assert.equal(run.stdout, '');
  assert.equal(fs.existsSync(path.join(host.agentRoot, 'lock')), false, 'the lock is released');
});

test('a real run without CMEC_ENV still refuses, so the dry-run flag is what changes the rule', () => {
  const host = makeHost();
  const run = runAgent([], agentEnv({
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
  }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /CMEC_ENV is not set/);
});

/*
 * The run's arguments are the ones handed to `main(argv)`, never the ones the
 * process happened to be started with. These cases call `main()` from a process
 * whose `process.argv` is `['node', '--input-type=module', '-e', ...]`, so a
 * mode read from `process.argv` cannot satisfy them by accident.
 */
const runMain = (argv, env, { pushToProcessArgv = [] } = {}) =>
  spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      // Same wrapper the shipped entry point uses: a configuration error is a
      // refused run (exit 2), never an unhandled crash.
      `const { main } = await import(${JSON.stringify(pathToFileURL(AGENT).href)});
       process.argv.push(...${JSON.stringify(pushToProcessArgv)});
       try {
         process.exit(await main(${JSON.stringify(argv)}));
       } catch (error) {
         process.stderr.write(\`release agent: \${error && error.stack ? error.stack : String(error)}\\n\`);
         process.exit(2);
       }`,
    ],
    { encoding: 'utf8', env },
  );

/** Every file and directory under `dir`, relative to it, for "nothing changed" checks. */
const treeOf = (dir) => {
  const entries = [];
  const walk = (current) => {
    const children = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const child of children) {
      const full = path.join(current, child.name);
      const rel = path.relative(dir, full);
      entries.push(child.isDirectory() ? `${rel}/` : rel);
      if (child.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return entries;
};

/**
 * Stages a production-eligible package in `incoming/`: a real archive, the
 * manifest that describes it, and provenance signed by the key this host
 * trusts — everything a real release needs, so a dry run is refused or accepted
 * for the right reason.
 */
async function stageProductionRelease(host, { commit = 'e'.repeat(40), workflowRun = '4242/1' } = {}) {
  const { manifestDigest, canonicalJson, keyIdOf } = await load();
  const dir = path.join(host.stagingRoot, 'incoming', commit);
  fs.mkdirSync(dir, { recursive: true });

  const tree = tempDir('cmec-release-tree-');
  const contents = {
    'public/index.html': '<!doctype html><title>release</title>\n',
    'backend/dist/main.js': '// built bundle\n',
    'deploy/cpanel/server.js': '// passenger entry\n',
    'src/core/grading.js': 'export const grade = () => 20;\n',
  };
  const files = [];
  for (const [rel, content] of Object.entries(contents)) {
    const target = path.join(tree, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    files.push({ path: rel, sha256: sha256(content), size: Buffer.byteLength(content) });
  }
  const archivePath = path.join(dir, 'release.tar.gz');
  const tar = spawnSync('tar', ['-czf', archivePath, '-C', tree, '.']);
  assert.equal(tar.status, 0, String(tar.stderr));
  fs.rmSync(tree, { recursive: true, force: true });

  const body = {
    format: 2,
    channel: 'production',
    commit,
    builtAt: new Date().toISOString(),
    workflowRun,
    archive: { name: 'release.tar.gz', sha256: sha256(fs.readFileSync(archivePath)), size: fs.statSync(archivePath).size },
    fileCount: files.length,
    files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
  const payload = {
    schema: 'cmec-release-provenance/1',
    channel: 'production',
    repository: 'hajpersh-lgtm/classmanager-exam-center3',
    repositoryOwner: 'hajpersh-lgtm',
    workflow: '.github/workflows/publish.yml',
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    actor: 'hajpersh-lgtm',
    triggeringActor: 'hajpersh-lgtm',
    commit,
    workflowRun,
    runId: workflowRun.split('/')[0],
    runAttempt: workflowRun.split('/')[1],
    archiveSha256: body.archive.sha256,
    manifestDigest: manifestDigest(body),
    issuedAt: new Date().toISOString(),
  };
  const manifest = {
    ...body,
    provenance: {
      format: 1,
      algorithm: 'ed25519',
      keyId: keyIdOf(host.releasePair.publicKey),
      payload,
      signature: crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), host.releasePair.privateKey).toString('base64'),
    },
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, commit };
}

const hostEnv = (host) => agentEnv({
  CMEC_APP_ROOT: host.appRoot,
  CMEC_STAGING_ROOT: host.stagingRoot,
  CMEC_AGENT_ROOT: host.agentRoot,
});

test('main(argv) runs the explicit --dry-run it is given and applies nothing', tarTest, async () => {
  const host = makeHost();
  const release = await stageProductionRelease(host);
  const appBefore = treeOf(host.appRoot);

  // No CMEC_ENV and no health URL: only a dry run may proceed this way.
  const run = runMain(['--dry-run'], hostEnv(host));

  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(release.dir, 'report.json'), 'utf8'));
  assert.equal(report.result, 'dry_run', JSON.stringify(report));
  assert.equal(report.commit, release.commit);
  assert.deepEqual(treeOf(host.appRoot), appBefore, 'the application tree is untouched');
  assert.equal(fs.existsSync(path.join(host.appRoot, 'public', 'index.html')), false, 'no release file is written');
  assert.equal(fs.existsSync(path.join(host.appRoot, 'tmp', 'restart.txt')), false, 'nothing is restarted');
  assert.equal(fs.existsSync(path.join(release.dir, 'release.tar.gz')), true, 'the upload is kept for the real run');
  assert.equal(fs.existsSync(path.join(host.agentRoot, 'lock')), false, 'the lock is released');
});

test('a --dry-run on process.argv cannot turn a real run into a dry run', () => {
  const host = makeHost();
  // The flag is on the process, not in argv: the run is a real one and must
  // fail closed without CMEC_ENV, exactly as it does with no flag at all.
  const run = runMain([], hostEnv(host), { pushToProcessArgv: ['--dry-run'] });

  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /CMEC_ENV is not set/);
  assert.equal(run.stdout, '', 'no release is attempted');
});

/* ------------------------------------------------------------------ lock */

const STALE_MS = 30 * 60 * 1000;
const lockText = (pid, iso = new Date().toISOString()) => `${pid} ${iso}\n`;
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms);
      timer.unref();
    }),
  ]);

/** A pid that belonged to a process which has already exited. */
function deadProcessPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(child.stdout);
  assert.ok(Number.isInteger(pid) && pid > 0);
  return pid;
}

/** A separate process that tries `acquireLock` once and reports the verdict. */
function acquireInChild(agentRoot) {
  const run = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { acquireLock } = await import(${JSON.stringify(pathToFileURL(AGENT).href)});
       const lockPath = acquireLock(${JSON.stringify(agentRoot)}, ${STALE_MS}, { warn: () => {} });
       process.stdout.write(JSON.stringify({ pid: process.pid, acquired: Boolean(lockPath) }));`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim());
}

/** Whether a directory entry exists, without following a symbolic link. */
const entryExists = (target) => {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
};

/*
 * Wait for a JSON readiness file to be *complete*, not merely present.
 *
 * `fs.writeFileSync` creates the file (zero length) and only then writes the
 * bytes, so a reader that waits on `existsSync` alone can open the file in
 * between and parse `''` — "Unexpected end of JSON input". Waiting for a body
 * that parses removes the race without weakening anything: a file that never
 * completes still fails, with the label.
 */
const waitForJson = async (file, label, ms = 15000) => {
  let parsed;
  await withTimeout(
    (async () => {
      for (;;) {
        try {
          parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    })(),
    ms,
    label,
  );
  return parsed;
};

/*
 * Issue 1: the age of the lock file must never decide a takeover. A release
 * that runs longer than the stale window is still the owner, and evicting it
 * would put two runs on one host.
 */
test('a lock is stale only when its owner is provably gone, never because it is old', async () => {
  const { lockIsStale } = await load();

  assert.equal(lockIsStale(lockText(deadProcessPid())), true, 'a dead owner is stale at once');
  assert.equal(lockIsStale(lockText(process.pid)), false, 'a live owner is never stale');
  assert.equal(
    lockIsStale(lockText(process.pid), { pidState: () => 'dead' }),
    true,
    'the verdict follows the pid state, and nothing else',
  );

  // Corrupt, empty and out-of-range owners are not evidence of death.
  for (const contents of ['', '\n', 'not a pid\n', '-7 2026-01-01T00:00:00.000Z\n', '0 2026-01-01T00:00:00.000Z\n']) {
    assert.equal(lockIsStale(contents), false, `${JSON.stringify(contents)} is never taken over`);
  }
  assert.equal(lockIsStale(lockText(deadProcessPid()), { pidState: () => 'unknown' }), false, 'an undecidable owner is not dead');
  assert.equal(lockIsStale(lockText(deadProcessPid()), { pidState: () => 'alive' }), false, 'EPERM is reported as alive');
});

test('EPERM and unexplained process errors are never read as death', async () => {
  const { processState } = await load();
  const thrown = (code) => () => {
    const error = new Error(code);
    error.code = code;
    throw error;
  };

  assert.equal(processState(process.pid), 'alive');
  assert.equal(processState(deadProcessPid()), 'dead');
  assert.equal(processState(12345, { kill: thrown('EPERM') }), 'alive', 'EPERM means the process exists, so it is alive');
  assert.equal(processState(12345, { kill: thrown('ESRCH') }), 'dead');
  assert.equal(processState(12345, { kill: thrown('EINVAL') }), 'unknown', 'an unexplained error is not death');
  for (const pid of [0, -1, Number.NaN, '42', null]) {
    assert.equal(processState(pid), 'unknown', `${JSON.stringify(pid)} is not a pid`);
  }
});

/*
 * Issue 3 — the pid in a lock is parsed strictly. `parseInt` read `123garbage`,
 * `123.4` and `+123` as 123, so a corrupt lock that merely *started* with the
 * pid of a run that has since died was read as that run's lock and could be
 * taken over. Only a canonical decimal pid inside the kernel's range names an
 * owner; every other shape is unidentifiable, and an unidentifiable lock is
 * never stale.
 *
 * Issue 4 — a lock *file* must carry the whole `<pid> <iso timestamp>` body.
 * Reading its first field alone made a file that holds nothing but a pid look
 * like a lock, so a bare `<dead pid>` was stale and could be taken over. The
 * claim link is the one place a bare pid is the format, and it has its own
 * parser; the two must not accept each other's shape.
 */
test('a lock owner pid is parsed strictly, never leniently', async () => {
  const { lockOwnerPid } = await load();

  // Only the lock file's whole `<pid> <iso>` body names an owner here.
  assert.equal(lockOwnerPid(lockText(4321)), 4321, 'the current lock format still names its owner');
  assert.equal(lockOwnerPid(lockText(4321, '2026-01-01T00:00:00.000Z')), 4321, 'any real instant is accepted');
  assert.equal(lockOwnerPid(lockText(1)), 1, 'pid 1 is a valid pid');
  assert.equal(lockOwnerPid(lockText(4194304)), 4194304, 'the largest pid the kernel can assign is valid');
  assert.equal(lockOwnerPid(`4321 2026-01-01T00:00:00.000Z`), 4321, 'the trailing newline is optional');

  // A bare pid is the claim link's format, never the lock file's.
  assert.equal(lockOwnerPid('4321'), null, 'a bare pid is not the lock file format');
  assert.equal(lockOwnerPid('4321\n'), null, 'nor is a bare pid with a newline');
  assert.equal(lockOwnerPid(`${process.pid}`), null, 'not even this run’s own pid');

  const invalid = [
    '123garbage',
    '123garbage 2026-01-01T00:00:00.000Z\n',
    '123junk 2026-01-01T00:00:00.000Z\n',
    '123.4',
    '123.4 2026-01-01T00:00:00.000Z\n',
    '+123',
    '-123',
    '+123 2026-01-01T00:00:00.000Z\n',
    '-123 2026-01-01T00:00:00.000Z\n',
    '0',
    '0 2026-01-01T00:00:00.000Z\n',
    '0123',
    '0123 2026-01-01T00:00:00.000Z\n',
    '4194305',
    '4194305 2026-01-01T00:00:00.000Z\n',
    '999999999999999999999999',
    '9007199254740992',
    '12\0',
    ' ',
    '',
    '\n',
    '  \n',
    // The pid alone, in every spacing, is still not a lock body.
    '4321',
    ' 4321 ',
    '4321\n\n',
    // A body whose second field is missing, malformed or not an instant.
    '4321 ',
    '4321 2026-01-01\n',
    '4321 2026-01-01T00:00:00Z',
    '4321 2026-01-01T00:00:00.000+00:00',
    '4321 2026-01-01 00:00:00.000Z',
    '4321 2026-13-01T00:00:00.000Z',
    '4321 2026-02-30T00:00:00.000Z',
    '4321 2026-01-01T00:00:00.000Zjunk',
    '4321 2026-01-01T00:00:00.000Z 2026-01-01T00:00:00.000Z',
    '4321 2026-01-01T00:00:00.000Z extra',
    '4321\t2026-01-01T00:00:00.000Z\nextra',
    // Whitespace `createLock()` never writes: leading, doubled, tabbed, trailing.
    ' 4321 2026-01-01T00:00:00.000Z\n',
    '\t4321 2026-01-01T00:00:00.000Z\n',
    '\n4321 2026-01-01T00:00:00.000Z\n',
    '4321  2026-01-01T00:00:00.000Z\n',
    '4321\t2026-01-01T00:00:00.000Z\n',
    '4321 \t2026-01-01T00:00:00.000Z\n',
    '4321 2026-01-01T00:00:00.000Z ',
    '4321 2026-01-01T00:00:00.000Z\t',
    '4321 2026-01-01T00:00:00.000Z\r\n',
    '4321 2026-01-01T00:00:00.000Z\n ',
    '4321 2026-01-01T00:00:00.000Z\n\n',
    '4321 2026-01-01T00:00:00.000Z\n\n\n',
    '4321 2026-01-01T00:00:00.000Z\n2026-01-01T00:00:00.000Z\n',
    // A truncated or shifted instant.
    '4321 2026-1-01T00:00:00.000Z\n',
    '4321 2026-01-01T00:00:00.00Z\n',
    '4321 2026-01-01T00:00:00.0000Z\n',
    '4321 2026-01-01T00:00:00.000z\n',
  ];
  for (const contents of invalid) {
    assert.equal(lockOwnerPid(contents), null, `${JSON.stringify(contents)} does not name an owner`);
  }
  assert.equal(lockOwnerPid(null), null, 'a missing lock body names no owner');
  assert.equal(lockOwnerPid(undefined), null, 'an undefined lock body names no owner');
});

/*
 * The same rule on a real lock file: a corrupt lock that begins with the pid of
 * a run that is provably gone must not be stale, and must not be taken over —
 * while a *valid* lock with a dead owner is still reclaimed at once and a valid
 * lock with a live owner is still kept.
 */
test('a corrupt lock that starts with a dead pid is never stale and never taken over', async () => {
  const { acquireLock, lockIsStale, releaseLock } = await load();
  const agentRoot = tempDir('cmec-lock-prefix-');
  const lockPath = path.join(agentRoot, 'lock');
  const quiet = { warn: () => {} };
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const dead = deadProcessPid();
  const iso = new Date().toISOString();

  // Each of these begins with the pid of a run that is provably gone: exactly
  // the shape a lenient `parseInt` used to accept as that run's lock.
  const corrupt = [
    `${dead}garbage ${iso}\n`,
    `${dead}junk\n`,
    `${dead}.4 ${iso}\n`,
    `+${dead} ${iso}\n`,
    `-${dead} ${iso}\n`,
    `4194305 ${iso}\n`,
  ];
  for (const contents of corrupt) {
    fs.writeFileSync(lockPath, contents);
    fs.utimesSync(lockPath, longAgo, longAgo);
    const ino = fs.lstatSync(lockPath).ino;
    assert.equal(lockIsStale(contents), false, `${JSON.stringify(contents)} is never stale`);
    assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, `${JSON.stringify(contents)} is not taken over`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), contents, 'the unidentifiable lock is left byte for byte');
    assert.equal(fs.lstatSync(lockPath).ino, ino, 'and it is the very file that was there');
    assert.deepEqual(fs.readdirSync(agentRoot), ['lock'], 'no takeover claim is left behind');
  }

  // A valid lock with a dead owner is still stale at once, and taken over.
  fs.writeFileSync(lockPath, lockText(dead, '2026-01-01T00:00:00.000Z'));
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), lockPath, 'a valid lock with a dead owner is taken over immediately');
  assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid} `), 'the new lock names this run');
  assert.equal(releaseLock(lockPath), true);

  // A valid lock with a live owner is valid however old the file is.
  const live = lockText(process.pid);
  fs.writeFileSync(lockPath, live);
  fs.utimesSync(lockPath, longAgo, longAgo);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a live owner keeps its lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), live, 'and the lock is left byte for byte');
  fs.rmSync(lockPath);
  assert.deepEqual(fs.readdirSync(agentRoot), [], 'no claim or lock artefact is left behind');
});

/*
 * Issue 4 on a real lock file: a `lock` that holds nothing but the pid of a run
 * that is provably gone is *not* this agent's lock. It used to be read as that
 * run's lock — stale, and taken over — so a truncated or foreign file could be
 * evicted. It must now be left exactly as it was: same bytes, same inode, no
 * takeover claim, and the run must refuse to start.
 */
test('a lock file holding only a dead pid is never stale and never taken over', async () => {
  const { acquireLock, lockIsStale, releaseLock } = await load();
  const agentRoot = tempDir('cmec-lock-pidonly-');
  const lockPath = path.join(agentRoot, 'lock');
  const quiet = { warn: () => {} };
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const dead = deadProcessPid();

  // The bare pid alone, with every trailing newline the writer might leave.
  for (const contents of [`${dead}`, `${dead}\n`, `${dead}\n\n`, ` ${dead} \n`]) {
    fs.writeFileSync(lockPath, contents);
    fs.utimesSync(lockPath, longAgo, longAgo);
    const ino = fs.lstatSync(lockPath).ino;

    assert.equal(lockIsStale(contents), false, `${JSON.stringify(contents)} names no lock owner, so it is never stale`);
    assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, `${JSON.stringify(contents)} is not taken over`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), contents, 'the pid-only lock is left byte for byte');
    assert.equal(fs.lstatSync(lockPath).ino, ino, 'and it is the very file that was there');
    assert.deepEqual(fs.readdirSync(agentRoot), ['lock'], 'no takeover claim is left behind');
    fs.rmSync(lockPath);
  }

  // The same pid in the format this agent actually writes is still reclaimed.
  fs.writeFileSync(lockPath, lockText(dead, '2026-01-01T00:00:00.000Z'));
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), lockPath, 'the full lock body with a dead owner is still taken over');
  assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid} \\d{4}-`), 'the new lock names this run');
  assert.equal(releaseLock(lockPath), true);

  // And a bare pid for a *live* process is no more a lock than a dead one.
  const livePidOnly = `${process.pid}\n`;
  fs.writeFileSync(lockPath, livePidOnly);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a pid-only lock is not taken over even when that pid is alive');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), livePidOnly, 'and it is left byte for byte');
  fs.rmSync(lockPath);
  assert.deepEqual(fs.readdirSync(agentRoot), [], 'no claim or lock artefact is left behind');
});

/*
 * The parser matches the writer's body as a whole, so whitespace the writer
 * never produces is not "normalized away": a lock with a leading space, several
 * spaces or a tab between the fields, or trailing blanks and extra newlines is
 * an unknown file. On a real lock file that means no stale verdict, no takeover,
 * the same bytes, the same inode and no leftover claim.
 */
test('a lock with whitespace the writer never produces is never stale and never taken over', async () => {
  const { acquireLock, lockIsStale, releaseLock } = await load();
  const agentRoot = tempDir('cmec-lock-whitespace-');
  const lockPath = path.join(agentRoot, 'lock');
  const quiet = { warn: () => {} };
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const dead = deadProcessPid();
  const iso = '2026-01-01T00:00:00.000Z';

  const corrupt = [
    ` ${dead} ${iso}\n`,
    `\t${dead} ${iso}\n`,
    `\n${dead} ${iso}\n`,
    `${dead}  ${iso}\n`,
    `${dead}\t${iso}\n`,
    `${dead} \t${iso}\n`,
    `${dead} ${iso} `,
    `${dead} ${iso}\t`,
    `${dead} ${iso}\r\n`,
    `${dead} ${iso}\n `,
    `${dead} ${iso}\n\n`,
    `${dead} ${iso}\n\n\n`,
  ];
  for (const contents of corrupt) {
    fs.writeFileSync(lockPath, contents);
    fs.utimesSync(lockPath, longAgo, longAgo);
    const ino = fs.lstatSync(lockPath).ino;

    assert.equal(lockIsStale(contents), false, `${JSON.stringify(contents)} names no lock owner, so it is never stale`);
    assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, `${JSON.stringify(contents)} is not taken over`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), contents, 'the malformed lock is left byte for byte');
    assert.equal(fs.lstatSync(lockPath).ino, ino, 'and it is the very file that was there');
    assert.deepEqual(fs.readdirSync(agentRoot), ['lock'], 'no takeover claim is left behind');
    fs.rmSync(lockPath);
  }

  // Exactly the writer's body — with and without its final newline — still
  // names its owner, so a valid lock with a dead owner is reclaimed at once.
  for (const body of [`${dead} ${iso}\n`, `${dead} ${iso}`]) {
    fs.writeFileSync(lockPath, body);
    fs.utimesSync(lockPath, longAgo, longAgo);
    assert.equal(lockIsStale(body), true, `${JSON.stringify(body)} is the writer's format, so a dead owner is stale`);
    assert.equal(acquireLock(agentRoot, STALE_MS, quiet), lockPath, 'and the lock is taken over immediately');
    assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid} \\d{4}-`), 'the new lock names this run');
    assert.equal(releaseLock(lockPath), true);
  }

  // A valid lock with a live owner is kept, however old the file is.
  const live = lockText(process.pid, iso);
  fs.writeFileSync(lockPath, live);
  fs.utimesSync(lockPath, longAgo, longAgo);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a live owner keeps its lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), live, 'and the lock is left byte for byte');
  fs.rmSync(lockPath);
  assert.deepEqual(fs.readdirSync(agentRoot), [], 'no claim or lock artefact is left behind');
});

/*
 * Test A — a live run whose lock is older than the stale window keeps it, and
 * the second run is refused without touching the file. The clock is moved by
 * backdating the lock instead of waiting thirty minutes.
 */
test('a live run keeps its lock past the stale window, and a second run is refused', async (t) => {
  const agentRoot = tempDir('cmec-lock-live-');
  const lockPath = path.join(agentRoot, 'lock');
  const gate = path.join(agentRoot, 'gate');
  const owner = path.join(agentRoot, 'owner.mjs');

  fs.writeFileSync(
    owner,
    `import fs from 'node:fs';
import { acquireLock, releaseLock } from ${JSON.stringify(pathToFileURL(AGENT).href)};
const [root, gate] = process.argv.slice(2);
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockPath = acquireLock(root, ${STALE_MS}, { warn: () => {} });
const ready = gate + '.ready';
fs.writeFileSync(ready + '.tmp', JSON.stringify({ pid: process.pid, acquired: Boolean(lockPath) }));
fs.renameSync(ready + '.tmp', ready);
while (!fs.existsSync(gate + '.release')) wait(2);
const released = releaseLock(lockPath);
process.stdout.write(JSON.stringify({ pid: process.pid, acquired: Boolean(lockPath), released }) + '\\n');
`,
  );

  const child = spawn(process.execPath, [owner, agentRoot, gate], { stdio: ['ignore', 'pipe', 'pipe'] });
  // A failed assertion must not leave the owner waiting at its gate: that would
  // hang the run instead of failing it.
  t.after(() => {
    try {
      fs.writeFileSync(`${gate}.release`, '');
    } catch {
      /* the directory is gone: nothing to release */
    }
    child.kill('SIGKILL');
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const finished = new Promise((resolve) => child.on('close', (code) => resolve(code)));

  const ready = await waitForJson(`${gate}.ready`, 'the first process never took the lock');
  assert.equal(ready.acquired, true, 'the first process takes the lock');

  // The run has now held the lock for far longer than the stale window.
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(lockPath, longAgo, longAgo);
  const before = fs.lstatSync(lockPath);
  const beforeText = fs.readFileSync(lockPath, 'utf8');
  assert.match(beforeText, new RegExp(`^${ready.pid} `), 'the lock names the live owner');

  const contender = acquireInChild(agentRoot);
  assert.equal(contender.acquired, false, 'an old lock with a live owner is never taken over');

  const after = fs.lstatSync(lockPath);
  assert.equal(after.ino, before.ino, "the live owner's lock is the same file");
  assert.equal(fs.readFileSync(lockPath, 'utf8'), beforeText, 'and it is left byte for byte');

  // The owner is still working, and releases its own lock when it is done.
  fs.writeFileSync(`${gate}.release`, '');
  const code = await withTimeout(finished, 15000, 'the lock owner never finished');
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(report.released, true, 'the live owner releases its own lock');
  assert.equal(fs.existsSync(lockPath), false, 'and the lock is gone');
  assert.deepEqual(
    fs.readdirSync(agentRoot).filter((name) => name !== 'owner.mjs' && !name.startsWith('gate')),
    [],
    'no claim or release artefact is left behind',
  );
});

/*
 * Test D — every state is decided explicitly, and the undecidable ones fail
 * closed: the lock is left exactly as it was and the run does not start.
 */
test('a dead, a live, a corrupt and an unreadable lock are each decided explicitly', async () => {
  const { acquireLock, releaseLock } = await load();
  const agentRoot = tempDir('cmec-lock-state-');
  const lockPath = path.join(agentRoot, 'lock');
  const quiet = { warn: () => {} };

  // A dead owner is taken over at once, and the new lock names this run.
  fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), lockPath, 'a dead owner is taken over immediately');
  assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid} `), 'the new lock names this run');
  assert.equal(releaseLock(lockPath), true);
  assert.equal(fs.existsSync(lockPath), false, "releasing removes this run's own lock");

  // A live owner keeps the lock however old the file is, and the file is not rewritten.
  const live = lockText(process.pid);
  fs.writeFileSync(lockPath, live);
  const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(lockPath, longAgo, longAgo);
  const liveIno = fs.lstatSync(lockPath).ino;
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a live owner keeps the lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), live, 'the live lock is left byte for byte');
  assert.equal(fs.lstatSync(lockPath).ino, liveIno, 'and it is never replaced');
  assert.equal(releaseLock(lockPath), true);

  // A corrupt or unreadable lock is never taken over, however old it is.
  for (const corrupt of ['not a pid at all\n', '', '-4 2026-01-01T00:00:00.000Z\n']) {
    fs.writeFileSync(lockPath, corrupt);
    fs.utimesSync(lockPath, longAgo, longAgo);
    const ino = fs.lstatSync(lockPath).ino;
    assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, `${JSON.stringify(corrupt)} is not taken over`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), corrupt, 'the unidentifiable lock is left as it was');
    assert.equal(fs.lstatSync(lockPath).ino, ino);
  }
  fs.rmSync(lockPath, { force: true });

  // An owner whose liveness cannot be determined is not dead.
  fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
  const unknown = fs.readFileSync(lockPath, 'utf8');
  assert.equal(acquireLock(agentRoot, STALE_MS, { ...quiet, pidState: () => 'unknown' }), null, 'an undecidable owner fails closed');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), unknown, 'and its lock is untouched');
  // The same lock, with the same owner, is taken over as soon as the answer is `dead`.
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), lockPath, 'a provably dead owner is reclaimed');
  assert.equal(releaseLock(lockPath), true);

  // Something that is not a plain file is never guessed at.
  fs.mkdirSync(lockPath);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a directory named lock is refused');
  assert.equal(fs.lstatSync(lockPath).isDirectory(), true, 'and left in place');
  fs.rmdirSync(lockPath);
  fs.symlinkSync(path.join(agentRoot, 'does-not-exist'), lockPath);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a dangling link named lock is refused');
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true, 'and left in place');
  fs.rmSync(lockPath);

  // A root that cannot hold a lock aborts the run instead of running unlocked.
  const notADir = path.join(tempDir('cmec-not-a-dir-'), 'file');
  fs.writeFileSync(notADir, '');
  assert.throws(() => acquireLock(notADir, STALE_MS, quiet), 'a file system error fails closed');

  assert.deepEqual(fs.readdirSync(agentRoot), [], 'no claim file is left behind');
});

/*
 * Test C — releasing must never delete a lock that replaced this run's own. The
 * replacement is interleaved deterministically through the inspected identity,
 * so the test does not depend on winning a timing race.
 */
test('releasing never deletes a lock that replaced this run\'s own', async () => {
  const { inspectLockForRelease, releaseLock } = await load();
  const agentRoot = tempDir('cmec-release-');
  const lockPath = path.join(agentRoot, 'lock');

  // A owns the lock and has inspected it; B then replaces it at the same path.
  fs.writeFileSync(lockPath, lockText(process.pid));
  const inspected = inspectLockForRelease(lockPath);
  assert.ok(inspected, 'the lock is recognisably this run\'s');

  const foreign = lockText(deadProcessPid(), '2026-02-02T00:00:00.000Z');
  fs.rmSync(lockPath);
  fs.writeFileSync(lockPath, foreign);
  const foreignIno = fs.lstatSync(lockPath).ino;

  assert.equal(releaseLock(lockPath, inspected), false, 'A refuses to release the lock that replaced its own');
  assert.equal(fs.existsSync(lockPath), true, "B's lock is still there");
  assert.equal(fs.lstatSync(lockPath).ino, foreignIno, "and it is the very file B created");
  assert.equal(fs.readFileSync(lockPath, 'utf8'), foreign, 'byte for byte');
  assert.deepEqual(fs.readdirSync(agentRoot), ['lock'], 'and nothing else is left behind');

  // A lock that names another run is never released, even without an inspection.
  assert.equal(releaseLock(lockPath), false, 'a foreign lock is not released');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), foreign, 'and is left untouched');

  // Ownership is the file's identity, not just the pid it carries: a *different*
  // file that happens to name this process is not the lock this run inspected,
  // and deleting it would delete a file this run does not own. The replacement
  // is written while the real lock exists, so its inode cannot be a reused one.
  fs.rmSync(lockPath, { force: true });
  fs.writeFileSync(lockPath, lockText(process.pid));
  const ours = inspectLockForRelease(lockPath);
  assert.ok(ours);
  const replacement = path.join(agentRoot, 'replacement');
  fs.writeFileSync(replacement, lockText(process.pid));
  assert.notEqual(fs.lstatSync(replacement).ino, ours.ino, 'the replacement is a different file');
  fs.rmSync(lockPath);
  fs.renameSync(replacement, lockPath);
  const replacedIno = fs.lstatSync(lockPath).ino;
  assert.equal(releaseLock(lockPath, ours), false, 'a same-pid file this run did not create is not released');
  assert.equal(fs.lstatSync(lockPath).ino, replacedIno, 'and it is left where it is');
  fs.rmSync(lockPath, { force: true });

  // The lock this run owns is still released normally.
  fs.writeFileSync(lockPath, lockText(process.pid));
  assert.equal(releaseLock(lockPath), true, "this run's own lock is released");
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(fs.readdirSync(agentRoot), [], 'no release artefact is left behind');

  // Releasing twice, or a lock that vanished, is not an error and removes nothing.
  assert.equal(releaseLock(lockPath), false, 'a second release finds nothing to remove');
});

test('a takeover never removes a lock another run created meanwhile', async () => {
  const { takeOverStaleLock } = await load();
  const agentRoot = tempDir('cmec-takeover-');
  const lockPath = path.join(agentRoot, 'lock');

  fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
  const stale = fs.lstatSync(lockPath);
  const observed = { dev: stale.dev, ino: stale.ino, mtimeMs: stale.mtimeMs, contents: fs.readFileSync(lockPath, 'utf8') };

  // Another run wins the takeover and writes its own lock before this one acts.
  const winner = lockText(process.pid);
  fs.rmSync(lockPath);
  fs.writeFileSync(lockPath, winner);

  assert.equal(takeOverStaleLock(lockPath, observed), false, 'the stale observation no longer describes the lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), winner, "the new owner's lock is untouched");
  assert.deepEqual(fs.readdirSync(agentRoot), ['lock'], 'the claim is cleaned up and nothing else is left');

  // A lock that vanished entirely is not "taken over" back into existence.
  fs.rmSync(lockPath);
  assert.equal(takeOverStaleLock(lockPath, observed), false);
  assert.equal(fs.existsSync(lockPath), false, 'a lost takeover creates nothing');
});

/*
 * Issue 2 — the takeover itself must have exactly one winner. Every process
 * here inspects the same stale lock and calls `takeOverStaleLock` with that same
 * observation; only one may report that it removed it. A per-process claim name
 * would let each of them "win" its own claim, which is what this pins down.
 */
test('exactly one process wins the takeover of one stale lock', async (t) => {
  const agentRoot = tempDir('cmec-takeover-race-');
  const lockPath = path.join(agentRoot, 'lock');
  const gate = path.join(agentRoot, 'go');
  const observation = path.join(agentRoot, 'observed.json');
  const contender = path.join(agentRoot, 'takeover-contender.mjs');

  fs.writeFileSync(
    contender,
    `import fs from 'node:fs';
import { takeOverStaleLock } from ${JSON.stringify(pathToFileURL(AGENT).href)};

const [lockPath, gate, observation] = process.argv.slice(2);
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const observed = JSON.parse(fs.readFileSync(observation, 'utf8'));
fs.writeFileSync(gate + '.ready.' + process.pid, '');
while (!fs.existsSync(gate)) wait(1);
const won = takeOverStaleLock(lockPath, observed);
process.stdout.write(JSON.stringify({ pid: process.pid, won }) + '\\n');
`,
  );

  const ROUNDS = 3;
  const CONTENDERS = 6;
  const children = [];
  t.after(() => {
    try {
      fs.writeFileSync(gate, '');
    } catch {
      /* the directory is gone */
    }
    for (const child of children) child.kill('SIGKILL');
  });

  for (let round = 0; round < ROUNDS; round += 1) {
    fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
    const stale = fs.lstatSync(lockPath);
    fs.writeFileSync(
      observation,
      JSON.stringify({ dev: stale.dev, ino: stale.ino, mtimeMs: stale.mtimeMs, contents: fs.readFileSync(lockPath, 'utf8') }),
    );
    fs.rmSync(gate, { force: true });

    const runs = [];
    const ready = [];
    for (let index = 0; index < CONTENDERS; index += 1) {
      const child = spawn(process.execPath, [contender, lockPath, gate, observation], { stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      runs.push(
        new Promise((resolve) => {
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += chunk;
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk;
          });
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        }),
      );
      ready.push(
        new Promise((resolve) => {
          const deadline = Date.now() + 15000;
          const poll = () => {
            if (fs.existsSync(`${gate}.ready.${child.pid}`) || Date.now() > deadline) return resolve();
            setTimeout(poll, 5);
          };
          poll();
        }),
      );
    }

    await withTimeout(Promise.all(ready), 20000, `round ${round}: the takeover contenders never reached the gate`);
    fs.writeFileSync(gate, '');
    const results = await withTimeout(Promise.all(runs), 30000, `round ${round}: the takeover contenders`);

    const winners = results
      .map((run) => {
        assert.equal(run.code, 0, run.stderr);
        return JSON.parse(run.stdout.trim().split('\n').pop());
      })
      .filter((entry) => entry.won === true);

    assert.equal(winners.length, 1, `round ${round}: exactly one contender may remove the stale lock, ${winners.length} did`);
    assert.equal(fs.existsSync(lockPath), false, `round ${round}: the stale lock is gone`);
    assert.deepEqual(
      fs
        .readdirSync(agentRoot)
        .filter((name) => !['go', 'observed.json', 'takeover-contender.mjs'].includes(name) && !name.startsWith('go.ready')),
      [],
      `round ${round}: no claim is left behind`,
    );
  }
});

test('an interrupted takeover is recovered only when its claimant is provably gone', async () => {
  const { acquireLock, releaseLock } = await load();
  const agentRoot = tempDir('cmec-claim-');
  const lockPath = path.join(agentRoot, 'lock');
  const claim = `${lockPath}.takeover`;
  const quiet = { warn: () => {} };

  // A claim left by a process killed mid-takeover is cleared, and the takeover proceeds.
  const staleText = lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z');
  fs.writeFileSync(lockPath, staleText);
  fs.symlinkSync(String(deadProcessPid()), claim);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), lockPath, 'a dead claimant does not wedge the lock');
  assert.equal(entryExists(claim), false, 'the dead claim is gone');
  assert.equal(releaseLock(lockPath), true);

  // A claim held by a live process keeps every other takeover out.
  fs.writeFileSync(lockPath, staleText);
  fs.symlinkSync(String(process.pid), claim);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a live claim keeps the takeover out');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), staleText, 'the stale lock is untouched while another takeover runs');
  assert.equal(entryExists(claim), true, 'and the live claim is left in place');
  fs.rmSync(claim, { force: true });

  // A claim whose owner cannot be read — here a directory left by an older
  // build — is not assumed abandoned either.
  fs.mkdirSync(claim);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a claim of unknown ownership fails closed');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), staleText, 'the stale lock is untouched');
  fs.rmSync(claim, { recursive: true, force: true });

  // The claim's target is a *bare* pid. A target carrying the lock file's
  // `<pid> <iso>` body is a different format, so it names no claimant and is
  // left in place instead of being cleared as a dead owner's claim.
  fs.symlinkSync(lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z').trim(), claim);
  assert.equal(acquireLock(agentRoot, STALE_MS, quiet), null, 'a claim in the lock file format fails closed');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), staleText, 'the stale lock is untouched');
  assert.equal(entryExists(claim), true, 'and the unreadable claim is left in place');
  fs.rmSync(claim, { force: true });

  fs.rmSync(lockPath, { force: true });
  assert.deepEqual(fs.readdirSync(agentRoot), []);
});

/*
 * Test B — several real processes race for one stale lock behind a barrier.
 * Exactly one may own it, and the winner's lock must never be removed or
 * replaced while it works.
 */
test('concurrent runs cannot both take over one stale lock', async (t) => {
  const agentRoot = tempDir('cmec-race-');
  const lockPath = path.join(agentRoot, 'lock');
  const barrier = path.join(agentRoot, 'go');
  const contender = path.join(agentRoot, 'contender.mjs');

  // A real second process: it waits on a shared gate so every contender reaches
  // acquireLock at the same instant, then holds the lock it won and samples it.
  fs.writeFileSync(
    contender,
    `import fs from 'node:fs';
import { acquireLock, releaseLock } from ${JSON.stringify(pathToFileURL(AGENT).href)};

const [root, gate, holdMs] = process.argv.slice(2);
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
fs.writeFileSync(gate + '.ready.' + process.pid, '');
while (!fs.existsSync(gate)) wait(1);

const lockPath = acquireLock(root, ${STALE_MS}, { warn: () => {} });
const result = { pid: process.pid, acquired: Boolean(lockPath), lost: false, released: false, samples: 0 };
if (lockPath) {
  const created = fs.lstatSync(lockPath);
  const deadline = Date.now() + Number(holdMs);
  while (Date.now() < deadline) {
    let owner = 'missing';
    let ino = null;
    try {
      owner = fs.readFileSync(lockPath, 'utf8').trim();
      ino = fs.lstatSync(lockPath).ino;
    } catch {
      owner = 'missing';
    }
    result.samples += 1;
    if (!owner.startsWith(process.pid + ' ') || ino !== created.ino) result.lost = true;
    wait(2);
  }
  result.released = releaseLock(lockPath);
}
process.stdout.write(JSON.stringify(result) + '\\n');
`,
  );

  const ROUNDS = 5;
  const CONTENDERS = 4;
  const observedOwners = new Set();
  const children = [];
  // A failed assertion must not leave contenders waiting at the barrier.
  t.after(() => {
    try {
      fs.writeFileSync(barrier, '');
    } catch {
      /* the directory is gone */
    }
    for (const child of children) child.kill('SIGKILL');
  });

  for (let round = 0; round < ROUNDS; round += 1) {
    fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
    fs.rmSync(barrier, { force: true });

    const runs = [];
    const ready = [];
    for (let index = 0; index < CONTENDERS; index += 1) {
      const child = spawn(process.execPath, [contender, agentRoot, barrier, '80'], { stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      runs.push(
        new Promise((resolve) => {
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += chunk;
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk;
          });
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        }),
      );
      ready.push(
        new Promise((resolve) => {
          const deadline = Date.now() + 15000;
          const poll = () => {
            if (fs.existsSync(`${barrier}.ready.${child.pid}`) || Date.now() > deadline) return resolve();
            setTimeout(poll, 5);
          };
          poll();
        }),
      );
    }

    await withTimeout(Promise.all(ready), 20000, `round ${round} contenders never reached the gate`);
    fs.writeFileSync(barrier, '');
    const results = await withTimeout(Promise.all(runs), 30000, `round ${round} contenders`);

    const reported = results.map((run) => {
      assert.equal(run.code, 0, run.stderr);
      assert.ok(run.stdout.trim(), `round ${round}: the contender reported nothing`);
      return JSON.parse(run.stdout.trim().split('\n').pop());
    });

    const owners = reported.filter((entry) => entry.acquired);
    assert.equal(owners.length, 1, `round ${round}: exactly one run may own the lock, ${owners.length} did`);
    assert.ok(owners[0].samples > 0, `round ${round}: the owner sampled the lock while it held it`);
    assert.equal(owners[0].lost, false, `round ${round}: the owner never loses the lock it created`);
    assert.equal(owners[0].released, true, `round ${round}: the owner releases its own lock`);
    for (const entry of reported.filter((candidate) => !candidate.acquired)) {
      assert.equal(entry.released, false, `round ${round}: a run without the lock releases nothing`);
    }
    observedOwners.add(owners[0].pid);
    assert.equal(fs.existsSync(lockPath), false, `round ${round}: no lock outlives the round`);
    assert.deepEqual(
      fs.readdirSync(agentRoot).filter((name) => name !== 'go' && !name.startsWith('go.ready') && name !== 'contender.mjs'),
      [],
      `round ${round}: no claim or release artefact is left behind`,
    );
  }

  assert.equal(observedOwners.size >= 1, true);
});

/* ------------------------------------------------------------- preflight */

const preflightFor = (host, overrides = {}) => ({
  appRoot: host.appRoot,
  stagingRoot: host.stagingRoot,
  agentRoot: host.agentRoot,
  environment: 'production',
  healthBaseUrl: 'https://exam.example.test/api/v1',
  stateKeyFile: host.stateKey,
  releasePublicKeyFile: host.releaseKey,
  selfPath: AGENT,
  ...overrides,
});

const problemIds = (report) => report.problems.map((problem) => problem.split(':')[0]);

test('a ready host passes every preflight check', async () => {
  const { preflightReport } = await load();
  const report = preflightReport(preflightFor(makeHost()));

  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.equal(report.environment, 'production');
  assert.equal(report.agent.manifestFormat, 2);
  for (const id of ['app-root', 'containment', 'environment', 'state-key', 'release-public-key', 'release-paths', 'health-url']) {
    assert.ok(report.checks.some((check) => check.id === id && check.ok), `${id} must be checked and pass`);
  }
  assert.equal(report.checks.find((check) => check.id === 'state').ok, true, 'no state yet is not a problem');
});

test('the preflight blocks on a missing application root, key, environment or health URL', async () => {
  const { preflightReport } = await load();
  const host = makeHost();

  assert.deepEqual(problemIds(preflightReport(preflightFor(host, { appRoot: path.join(host.dir, 'elsewhere') }))), ['app-root']);
  assert.deepEqual(problemIds(preflightReport(preflightFor(host, { environment: '' }))), ['environment']);
  assert.deepEqual(problemIds(preflightReport(preflightFor(host, { healthBaseUrl: '' }))), ['health-url']);
  assert.deepEqual(problemIds(preflightReport(preflightFor(host, { releasePublicKeyFile: path.join(host.dir, 'absent.pub') }))), [
    'release-public-key',
  ]);
});

test('the preflight refuses a state key inside the FTP chroot, and a symbolic link on a release path', async () => {
  const { preflightReport } = await load();
  const host = makeHost();

  const stagedKey = path.join(host.stagingRoot, 'state-signing.key');
  fs.copyFileSync(host.stateKey, stagedKey);
  fs.chmodSync(stagedKey, 0o600);
  assert.deepEqual(problemIds(preflightReport(preflightFor(host, { stateKeyFile: stagedKey }))), ['state-key']);

  const elsewhere = path.join(host.dir, 'elsewhere-dist');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(path.join(host.appRoot, 'backend'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(host.appRoot, 'backend', 'dist'));
  const linked = preflightReport(preflightFor(host));
  assert.deepEqual(problemIds(linked), ['release-paths']);
  assert.match(linked.problems[0], /backend\/dist/);
});

test('a state left by the installed 1.0.0 build is reported as a valid baseline', async () => {
  const { preflightReport, signDeployedState } = await load();
  const host = makeHost();
  const commit = 'c'.repeat(40);
  const payload = {
    sequence: 2,
    stateId: crypto.randomBytes(16).toString('hex'),
    issuedAt: new Date().toISOString(),
    agent: host.agentRoot,
    deployedSha: commit,
    deployedAt: new Date().toISOString(),
    deployedSequence: 1,
    deployedRun: '1234/1',
    previousDeployedSha: null,
    previousDeployedSequence: 0,
    lastResult: 'applied',
    lastCommit: commit,
    lastRunId: '1-1',
    lastWorkflowRun: '1234/1',
  };
  fs.writeFileSync(
    path.join(host.agentRoot, 'state.json'),
    `${JSON.stringify(signDeployedState(payload, host.statePair.privateKey), null, 2)}\n`,
  );

  const report = preflightReport(preflightFor(host));
  const state = report.checks.find((check) => check.id === 'state');
  assert.equal(state.ok, true, state.detail);
  assert.match(state.detail, new RegExp(commit));
});

test('--preflight is read-only and reports the same verdict the operator sees', () => {
  const host = makeHost();
  const before = listing(host.agentRoot);
  const run = runAgent(['--preflight'], agentEnv({
    CMEC_ENV: 'production',
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
    CMEC_HEALTH_BASE_URL: 'https://exam.example.test/api/v1',
  }));

  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.deepEqual(listing(host.agentRoot), before, 'the preflight writes nothing');
  assert.equal(fs.existsSync(path.join(host.agentRoot, 'lock')), false);
  assert.equal(fs.existsSync(path.join(host.agentRoot, 'reports')), false);
});

test('--preflight exits 2 and names the blocker on an unprepared host', () => {
  const host = makeHost();
  fs.rmSync(path.join(host.appRoot, 'deploy', 'cpanel', 'server.js'));
  const run = runAgent(['--preflight'], agentEnv({
    CMEC_ENV: 'production',
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
    CMEC_HEALTH_BASE_URL: 'https://exam.example.test/api/v1',
  }));

  assert.equal(run.status, 2, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(problemIds(report), ['app-root']);
  assert.equal(fs.existsSync(path.join(host.agentRoot, 'lock')), false);
});

/* ------------------------------------------------- fail-closed contract */

test('a signed state is refused when its format, payload or key is wrong', async () => {
  const { signDeployedState, verifySignedState } = await load();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const other = crypto.generateKeyPairSync('ed25519');
  const commit = 'd'.repeat(40);
  const payload = {
    sequence: 1,
    stateId: crypto.randomBytes(16).toString('hex'),
    issuedAt: new Date().toISOString(),
    agent: '/tmp/agent',
    environment: 'production',
    deployedSha: commit,
    deployedAt: new Date().toISOString(),
    deployedSequence: 1,
    deployedRun: '1234/1',
    previousDeployedSha: null,
    previousDeployedSequence: 0,
    lastResult: 'applied',
    lastCommit: commit,
    lastRunId: '1-1',
    lastWorkflowRun: '1234/1',
  };
  const document = signDeployedState(payload, privateKey);
  assert.equal(verifySignedState(document, publicKey).ok, true);

  assert.equal(verifySignedState({ ...document, format: 1 }, publicKey).ok, false, 'format 1 is refused');
  assert.equal(verifySignedState(document, other.publicKey).ok, false, 'another key is refused');
  assert.equal(verifySignedState({ ...document, signature: '' }, publicKey).ok, false, 'a missing signature is refused');
  assert.equal(
    verifySignedState({ ...document, payload: { ...payload, deployedSha: 'e'.repeat(40) } }, publicKey).ok,
    false,
    'a payload edited after signing is refused',
  );
});

test('a state that names another environment is refused, and a legacy state without one is not', async () => {
  const { statePayloadProblems } = await load();
  const base = {
    sequence: 1,
    stateId: crypto.randomBytes(16).toString('hex'),
    issuedAt: new Date().toISOString(),
    deployedSha: null,
    deployedSequence: 0,
    deployedRun: null,
    previousDeployedSha: null,
    previousDeployedSequence: 0,
    lastResult: 'applied',
    lastCommit: null,
    lastWorkflowRun: null,
  };
  assert.deepEqual(statePayloadProblems(base), [], 'no environment field is accepted for compatibility');
  assert.deepEqual(statePayloadProblems({ ...base, environment: 'production' }), []);
  assert.match(statePayloadProblems({ ...base, environment: 'prod' }).join('; '), /environment is not a known release environment/);
});

test('a format-1 or staging manifest is refused, and provenance is bound to the manifest body', async () => {
  const { validateManifest, verifyReleaseProvenance, manifestDigest, canonicalJson, keyIdOf } = await load();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const commit = 'f'.repeat(40);
  const now = Date.now();

  const files = REQUIRED_RELEASE_FILES.map((filePath) => ({ path: filePath, sha256: 'a'.repeat(64), size: 1 }));
  const body = {
    format: 2,
    channel: 'production',
    commit,
    workflowRun: '1234/1',
    archive: { name: 'release.tar.gz', sha256: 'b'.repeat(64), size: 10 },
    fileCount: files.length,
    files,
    builtAt: new Date(now).toISOString(),
  };
  const payload = {
    schema: 'cmec-release-provenance/1',
    channel: 'production',
    repository: 'hajpersh-lgtm/classmanager-exam-center3',
    repositoryOwner: 'hajpersh-lgtm',
    workflow: '.github/workflows/publish.yml',
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    actor: 'hajpersh-lgtm',
    triggeringActor: 'hajpersh-lgtm',
    commit,
    workflowRun: '1234/1',
    runId: '1234',
    runAttempt: '1',
    archiveSha256: body.archive.sha256,
    manifestDigest: manifestDigest(body),
    issuedAt: new Date(now).toISOString(),
  };
  const provenance = {
    format: 1,
    algorithm: 'ed25519',
    keyId: keyIdOf(publicKey),
    payload,
    signature: crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64'),
  };
  const manifest = { ...body, provenance };

  const valid = verifyReleaseProvenance(manifest, { publicKey, now });
  assert.equal(valid.ok, true, valid.errors.join('; '));
  assert.equal(validateManifest(manifest, commit, { provenance: { publicKey, now } }).ok, true);

  assert.equal(
    verifyReleaseProvenance({ ...manifest, files: [{ ...files[0], sha256: 'c'.repeat(64) }, ...files.slice(1)] }, { publicKey, now }).ok,
    false,
    'a file list edited after signing is refused',
  );
  assert.equal(
    verifyReleaseProvenance({ ...manifest, provenance: { ...provenance, keyId: keyIdOf(crypto.generateKeyPairSync('ed25519').publicKey) } }, { publicKey, now }).ok,
    false,
    'provenance from another key is refused',
  );
  assert.equal(verifyReleaseProvenance(body, { publicKey, now }).ok, false, 'a manifest with no provenance is refused');

  const legacy = validateManifest({ ...body, format: 1, provenance: undefined }, commit, { provenance: { publicKey, now } });
  assert.equal(legacy.ok, false);
  assert.match(legacy.errors.join('; '), /unsupported manifest format 1/);

  const staging = validateManifest({ ...body, channel: 'staging', provenance: undefined }, commit);
  assert.equal(staging.ok, false, 'a staging package is never applied');
  assert.match(staging.errors.join('; '), /not a production release/);
});
