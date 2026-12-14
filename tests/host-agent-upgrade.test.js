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

test('a lock whose process is gone is stale at once; a live one is not', async () => {
  const { lockIsStale } = await load();
  const now = Date.now();

  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const deadPid = Number(child.stdout);
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);

  assert.equal(lockIsStale(`${deadPid} ${new Date(now).toISOString()}\n`, now, { now, staleMs: 30 * 60 * 1000 }), true);
  assert.equal(lockIsStale(`${process.pid} ${new Date(now).toISOString()}\n`, now, { now, staleMs: 30 * 60 * 1000 }), false);
  assert.equal(lockIsStale('', now, { now, staleMs: 30 * 60 * 1000 }), false, 'an unreadable owner keeps the age rule');
  assert.equal(lockIsStale('', now - 60 * 60 * 1000, { now, staleMs: 30 * 60 * 1000 }), true, 'an old lock expires');
  assert.equal(lockIsStale('not a pid', now, { now, staleMs: 0 }), false);
  assert.equal(lockIsStale('not a pid', Number.NaN, { now, staleMs: 0 }), true, 'an unknown age is stale');
});

test('acquireLock takes over an interrupted run and refuses a live one', async () => {
  const { acquireLock } = await load();
  const agentRoot = tempDir('cmec-lock-');
  const lockPath = path.join(agentRoot, 'lock');

  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(lockPath, `${Number(child.stdout)} 2026-01-01T00:00:00.000Z\n`);
  assert.equal(acquireLock(agentRoot, 30 * 60 * 1000), lockPath, 'a dead owner is taken over immediately');
  fs.rmSync(lockPath, { force: true });

  fs.writeFileSync(lockPath, `${process.pid} ${new Date().toISOString()}\n`);
  assert.equal(acquireLock(agentRoot, 30 * 60 * 1000), null, 'a live owner keeps the lock');
  fs.rmSync(lockPath, { force: true });
});

/** A pid that belonged to a process which has already exited. */
function deadProcessPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(child.stdout);
  assert.ok(Number.isInteger(pid) && pid > 0);
  return pid;
}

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

test('a dead, a live, a corrupt and an old lock are each judged on their own evidence', async () => {
  const { acquireLock, releaseLock } = await load();
  const agentRoot = tempDir('cmec-lock-state-');
  const lockPath = path.join(agentRoot, 'lock');

  // A dead owner is taken over at once, and the new lock names this run.
  fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
  assert.equal(acquireLock(agentRoot, STALE_MS), lockPath, 'a dead owner is taken over immediately');
  assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid} `), 'the new lock names this run');
  assert.equal(releaseLock(lockPath), true);
  assert.equal(fs.existsSync(lockPath), false, "releasing removes this run's own lock");

  // A live owner keeps the lock, and the live lock is not rewritten.
  const live = lockText(process.pid);
  fs.writeFileSync(lockPath, live);
  assert.equal(acquireLock(agentRoot, STALE_MS), null, 'a live owner keeps the lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), live, 'the live lock is left byte for byte');
  assert.equal(releaseLock(lockPath), true);

  // A corrupt lock that is still young is not taken over on a guess.
  fs.writeFileSync(lockPath, 'not a pid at all\n');
  assert.equal(acquireLock(agentRoot, STALE_MS), null, 'a fresh unreadable lock is not taken over');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'not a pid at all\n', 'the corrupt lock is left as it was');

  // A corrupt lock past the stale window expires on its age alone.
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(lockPath, old, old);
  assert.equal(acquireLock(agentRoot, STALE_MS), lockPath, 'an old unreadable lock expires');
  assert.equal(releaseLock(lockPath), true);

  // An old lock expires even when its pid still exists: a hung run is not trusted.
  fs.writeFileSync(lockPath, lockText(process.pid));
  fs.utimesSync(lockPath, old, old);
  assert.equal(acquireLock(agentRoot, STALE_MS), lockPath, 'an old lock expires even with a live pid');
  assert.equal(releaseLock(lockPath), true);

  // Something that is not a plain file is never guessed at.
  fs.mkdirSync(lockPath);
  assert.equal(acquireLock(agentRoot, STALE_MS), null, 'a directory named lock is refused');
  assert.equal(fs.lstatSync(lockPath).isDirectory(), true, 'and left in place');
  fs.rmdirSync(lockPath);

  assert.deepEqual(fs.readdirSync(agentRoot), [], 'no claim file is left behind');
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

test('concurrent runs cannot both take over one stale lock', async () => {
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

const lockPath = acquireLock(root, ${STALE_MS});
const result = { pid: process.pid, acquired: Boolean(lockPath), lost: false, released: false };
if (lockPath) {
  const deadline = Date.now() + Number(holdMs);
  while (Date.now() < deadline) {
    let owner = '';
    try { owner = fs.readFileSync(lockPath, 'utf8').trim(); } catch { owner = 'missing'; }
    if (!owner.startsWith(process.pid + ' ')) result.lost = true;
    wait(2);
  }
  result.released = releaseLock(lockPath);
}
process.stdout.write(JSON.stringify(result) + '\\n');
`,
  );

  const ROUNDS = 4;
  const CONTENDERS = 3;
  const observedOwners = [];

  for (let round = 0; round < ROUNDS; round += 1) {
    fs.writeFileSync(lockPath, lockText(deadProcessPid(), '2026-01-01T00:00:00.000Z'));
    fs.rmSync(barrier, { force: true });

    const runs = [];
    const ready = [];
    for (let index = 0; index < CONTENDERS; index += 1) {
      const child = spawn(process.execPath, [contender, agentRoot, barrier, '80'], { stdio: ['ignore', 'pipe', 'pipe'] });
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
    assert.equal(owners[0].lost, false, `round ${round}: the owner never loses the lock it created`);
    assert.equal(owners[0].released, true, `round ${round}: the owner releases its own lock`);
    for (const entry of reported.filter((candidate) => !candidate.acquired)) {
      assert.equal(entry.released, false, `round ${round}: a run without the lock releases nothing`);
    }
    observedOwners.push(owners[0].pid);
    assert.equal(fs.existsSync(lockPath), false, `round ${round}: no lock outlives the round`);
    assert.deepEqual(
      fs.readdirSync(agentRoot).filter((name) => name.includes('.takeover.')),
      [],
      `round ${round}: no takeover claim is left behind`,
    );
  }

  assert.equal(new Set(observedOwners).size >= 1, true);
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
