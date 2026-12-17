'use strict';
/*
 * The host agent upgrade package (tools/upgrade-host-agent.mjs).
 *
 * What this suite proves, without a host:
 *   - the artifact gate is the only thing that authorises execution: a file
 *     whose sha256 is not the pinned 2.2.0 digest is never started, and the
 *     installed build is only ever read before the upgrade — so the 1.0.0
 *     program, which ignores its arguments and would fall through into a real
 *     release, cannot be invoked by this tool in any mode;
 *   - the bytes that run are the bytes that were hashed: the child is started on
 *     a descriptor, so replacing the candidate, the installed file or the staged
 *     copy by name — rename, hard link or symlink — cannot change what executes,
 *     and an in-place rewrite of the staged inode is detected and discarded;
 *   - the tool spawns only read-only agent modes (`--version`, `--preflight`),
 *     so no readiness check can become a release;
 *   - the lock is read strictly: only `ENOENT` means "no lock", and an
 *     unreadable lock (`EACCES`, `EPERM`, `EIO`, a directory, a broken takeover
 *     probe) blocks the upgrade instead of looking free;
 *   - the cron/install race is not papered over: `--apply` needs a declared
 *     maintenance window and a verified no-process condition, both re-taken
 *     immediately before the swap, and refuses with nothing written otherwise;
 *   - an installed build that is neither pinned digest is never replaced, and
 *     `--check` reports it as blocking rather than advisory;
 *   - `--check` writes nothing, and `--apply` writes nothing until every check
 *     passes; a build that does not verify after the install is rolled back from
 *     the byte-identical backup, and a rollback is only ever reported as
 *     successful when the restored digest and mode were verified;
 *   - the checks the agent already owns (both keys, the state chain, symlinked
 *     release paths, the app root) are delegated to the candidate's own
 *     `--preflight` rather than re-implemented here.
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
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'upgrade-host-agent.mjs');
const AGENT = path.join(root, 'deploy', 'cpanel', 'agent', 'apply-release.mjs');
const HEALTH_URL = 'https://exam.xdars.ir/api/v1';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

let toolModule = null;
let toolPromise;
const loadTool = () =>
  (toolPromise ??= import(pathToFileURL(TOOL).href).then((module) => (toolModule = module)));

/* --------------------------------------------------------------- fixtures */

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A throwaway host layout: app root, staging root, agent root and both keys. */
function makeHost() {
  const dir = tempDir('cmec-upgrade-package-');
  const appRoot = path.join(dir, 'xdars');
  const stagingRoot = path.join(dir, 'xdars-deploy');
  const agentRoot = path.join(dir, 'xdars-deploy-agent');

  fs.mkdirSync(path.join(appRoot, 'deploy', 'cpanel'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'deploy', 'cpanel', 'server.js'), '// passenger entry\n');
  fs.mkdirSync(path.join(stagingRoot, 'incoming'), { recursive: true });
  fs.mkdirSync(agentRoot, { recursive: true });

  const statePair = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(agentRoot, 'state-signing.key'), statePair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });

  const releasePair = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(agentRoot, 'release-signing.pub'), releasePair.publicKey.export({ type: 'spki', format: 'pem' }), {
    mode: 0o644,
  });

  return { dir, appRoot, stagingRoot, agentRoot };
}

/** The 2.2.0 build, uploaded beside the live file exactly as the owner would. */
function uploadCandidate(host) {
  const candidate = path.join(host.agentRoot, 'apply-release-new.mjs');
  fs.copyFileSync(AGENT, candidate);
  fs.chmodSync(candidate, 0o600);
  return candidate;
}

/**
 * A stand-in for whatever build is on the host today. Its bytes are arbitrary on
 * purpose: the tool must never execute it, so its content only has to be
 * recognisable in a backup. The shipped `1.0.0` bytes are not in this repository,
 * so `knownBuildsFor()` registers this digest as the 1.0.0 stand-in — the tool's
 * own default recognises the published 1.0.0, 2.0.0, 2.1.0 and 2.2.0 builds.
 */
const LEGACY_BYTES = '// the 1.0.0 build: no argument parsing, falls through into a release run\n';
const LEGACY_SHA256 = sha256(LEGACY_BYTES);

function installLegacy(host, { bytes = LEGACY_BYTES, mode = 0o700 } = {}) {
  const installed = path.join(host.agentRoot, 'apply-release.mjs');
  fs.writeFileSync(installed, bytes, { mode: 0o600 });
  fs.chmodSync(installed, mode);
  return installed;
}

/**
 * The digest map every report in this suite is given: the pinned production builds plus
 * the stand-in above. Production passes nothing and gets only the two pins.
 */
const knownBuildsFor = () => ({
  [toolModule.AGENT_1_0_0_SHA256]: '1.0.0',
  [toolModule.AGENT_2_0_0_SHA256]: '2.0.0',
  [toolModule.AGENT_2_1_0_SHA256]: '2.1.0',
  [toolModule.AGENT_2_2_0_SHA256]: '2.2.0',
  [LEGACY_SHA256]: '1.0.0',
});

const options = (host, overrides = {}) => ({
  appRoot: host.appRoot,
  stagingRoot: host.stagingRoot,
  agentRoot: host.agentRoot,
  environment: 'production',
  healthBaseUrl: HEALTH_URL,
  maintenanceWindow: true,
  knownBuilds: knownBuildsFor(),
  ...overrides,
});

const VERSION_JSON = JSON.stringify({
  agent: 'cmec-release-agent',
  version: '2.2.0',
  manifestFormat: 2,
  stateFormat: 2,
  provenanceSchema: 'cmec-release-provenance/1',
  productionWorkflow: '.github/workflows/publish.yml',
});

const PREFLIGHT_JSON = JSON.stringify({ ok: true, problems: [], checks: [{ id: 'app-root', ok: true, detail: 'ok' }] });

/** Every byte an open descriptor holds, read from offset 0. */
function readDescriptor(fd) {
  const { size } = fs.fstatSync(fd);
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const chunk = fs.readSync(fd, buffer, read, size - read, read);
    if (chunk === 0) break;
    read += chunk;
  }
  return buffer.subarray(0, read);
}

/** The file a descriptor currently holds — what the child's `/proc/self/fd/3` resolves to. */
function realDescriptorPath(fd) {
  try {
    return fs.realpathSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

/**
 * A spawn that answers like the agent and records, for every call, the bytes the
 * child would actually run.
 *
 * It reads them through the descriptor the tool hands over — the same descriptor
 * the child inherits — and never through the program's name, so a test can
 * replace that name and still see exactly what would execute. `answers` may key
 * a canned answer by mode (`'--version'`), by run (`'3:--version'` — the third
 * run of the upgrade), or hold a function that receives the call record.
 */
function fakeSpawn(answers = {}) {
  const calls = [];
  const spawn = (bin, args, spawnOptions) => {
    // argv: node --preserve-symlinks-main /proc/self/fd/3 <mode>
    const mode = args[args.length - 1];
    const program = args[args.length - 2];
    const fd = Array.isArray(spawnOptions.stdio) ? spawnOptions.stdio[3] : null;
    const bytes = typeof fd === 'number' ? readDescriptor(fd) : null;
    const call = {
      bin,
      args,
      program,
      mode,
      fd,
      bytes,
      digest: bytes === null ? null : sha256(bytes),
      source: typeof fd === 'number' ? realDescriptorPath(fd) : null,
      env: spawnOptions.env,
    };
    calls.push(call);
    // Keyed by run first: the candidate and the installed build are the same
    // verified bytes, so a test that wants them to answer differently has to say
    // which run it means.
    const chosen = answers[`${calls.length}:${mode}`] ?? answers[mode];
    const answer =
      typeof chosen === 'function'
        ? chosen(call)
        : (chosen ?? (mode === '--version' ? { status: 0, stdout: VERSION_JSON } : { status: 0, stdout: PREFLIGHT_JSON }));
    return { status: 0, stdout: '', stderr: '', ...answer };
  };
  return { spawn, calls };
}

/** An `fs` whose named methods are replaced and whose rest falls through. */
const fsWith = (overrides) => Object.assign(Object.create(fs), overrides);
const fsError = (code) => Object.assign(new Error('simulated'), { code });

/** A scan result: a quiet host, a busy one, or a table that cannot be read. */
const quietScan = () => ({ scanned: true, reason: null, processes: [] });
const busyScan = (pid = 4242) => ({ scanned: true, reason: null, processes: [{ pid, argv: ['node', 'apply-release.mjs'] }] });
const unreadableScan = () => ({ scanned: false, reason: '/proc could not be read (EACCES: simulated)', processes: [] });

const listing = (dir) => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

const cleanEnv = (overrides = {}) => {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('CMEC_')) env[key] = value;
  return Object.assign(env, overrides);
};

/* ------------------------------------------------------ the pinned artifact */

test('the pinned 2.2.0 digest is the agent in this repository, and the older builds are named', async () => {
  const tool = await loadTool();
  assert.equal(sha256(fs.readFileSync(AGENT)), tool.AGENT_2_2_0_SHA256, 'the pin describes the agent on main');
  assert.equal(tool.identifyBuild(tool.AGENT_2_2_0_SHA256), '2.2.0');
  assert.equal(tool.identifyBuild(tool.AGENT_2_1_0_SHA256), '2.1.0', 'the build currently installed on the host stays identifiable');
  assert.equal(tool.identifyBuild(tool.AGENT_2_0_0_SHA256), '2.0.0', 'the older supported build stays identifiable');
  assert.equal(tool.identifyBuild(tool.AGENT_1_0_0_SHA256), '1.0.0');
  assert.equal(tool.identifyBuild('0'.repeat(64)), 'unknown');
  assert.equal(tool.identifyBuild(''), 'unknown');
  assert.equal(tool.identifyBuild(null), 'unknown');
  assert.equal(tool.identifyBuild(LEGACY_SHA256), 'unknown', 'the default map knows only the four pins');
  assert.equal(tool.identifyBuild(LEGACY_SHA256, knownBuildsFor()), '1.0.0', 'a caller may supply its own map');
});

test('the tool offers no mode that could apply a release', async () => {
  const tool = await loadTool();
  assert.deepEqual(tool.READ_ONLY_MODES, ['--version', '--preflight']);
  assert.equal(tool.parseUpgradeArguments([]).mode, '--check', 'the default is the read-only check');
  assert.equal(tool.parseUpgradeArguments(['--apply']).mode, '--apply');
  assert.equal(tool.parseUpgradeArguments(['--check', '--apply']).ok, false, 'two modes are refused');
  for (const argument of ['--dry-run', '--force', '--yes']) {
    const parsed = tool.parseUpgradeArguments([argument]);
    assert.equal(parsed.ok, false, `${argument} is an error, never a default`);
  }
});

/* -------------------------------------------------------- the digest gate */

test('no file is executed unless its digest is the verified one', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  const { spawn, calls } = fakeSpawn();

  // The digest the caller expects is not the digest on disk: refuse, do not run.
  assert.throws(
    () => tool.runAgent(candidate, '--version', { expectedSha256: 'ab'.repeat(32), spawn }),
    /refusing to run it/,
  );
  assert.equal(calls.length, 0, 'nothing was spawned');

  // The real digest runs, and the call records what actually ran.
  const run = tool.runAgent(candidate, '--version', { expectedSha256: tool.AGENT_2_2_0_SHA256, spawn });
  assert.equal(run.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].digest, tool.AGENT_2_2_0_SHA256, 'the bytes that ran are the verified bytes');
});

test('the agent is never spawned with a mode outside the read-only pair', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  const { spawn, calls } = fakeSpawn();
  for (const mode of ['--dry-run', '--apply', '--help', '--version --preflight', '', null, undefined]) {
    assert.throws(
      () => tool.runAgent(candidate, mode, { expectedSha256: tool.AGENT_2_2_0_SHA256, spawn }),
      /refusing to run the agent/,
      `${JSON.stringify(mode)} must be refused`,
    );
  }
  assert.equal(calls.length, 0, 'a refused mode never reaches a process');
});

/* --------------------------------------- adversarial: what reaches execution */

/*
 * Every test below attacks the file at a different point and asks the same
 * question: can bytes that were not verified reach execution? Two mechanisms are
 * under test — the digest gate (nothing unverified is ever read as a program) and
 * the descriptor pin (the child runs the inode that was hashed, not the name that
 * held it). The real-process tests drive the tool's own spawn primitive with a
 * real `node`, so the verdict is the kernel's, not a stub's.
 */

const VERIFIED_FIXTURE = 'console.log(JSON.stringify({ fixture: "verified" }));\n';
const EVIL_FIXTURE = 'console.log(JSON.stringify({ EVIL: true }));\n';
const EVIL_MARKER = 'EVIL';

/** Stages a fixture program exactly as `runAgent` stages the agent. */
async function stageFixture(program = VERIFIED_FIXTURE) {
  const tool = await loadTool();
  const dir = tempDir('cmec-staged-');
  const bytes = Buffer.from(program);
  return { tool, dir, bytes, staged: tool.stageVerifiedProgram(bytes, sha256(bytes), { dir }) };
}

test('the program is handed to the child by descriptor, never by path', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  const { spawn, calls } = fakeSpawn();

  const run = tool.runAgent(candidate, '--version', { expectedSha256: tool.AGENT_2_2_0_SHA256, spawn });
  assert.deepEqual(calls[0].args.slice(0, 2), ['--preserve-symlinks-main', '/proc/self/fd/3'], 'the child gets a descriptor path');
  assert.equal(run.executed, '/proc/self/fd/3', 'what ran is a descriptor, not a name');
  assert.equal(run.source, calls[0].source, 'and the descriptor holds the staged copy');
  assert.notEqual(run.source, candidate, 'never the candidate path');

  // Without /proc there is no way to hand the inode over. Refuse — never fall
  // back to executing a path, which is the race this design exists to close.
  const noProc = fsWith({ existsSync: () => false });
  assert.throws(
    () => tool.runAgent(candidate, '--version', { expectedSha256: tool.AGENT_2_2_0_SHA256, spawn, fsModule: noProc }),
    /refusing to execute it by path/,
  );
});

test('the candidate is replaced after its digest was verified and the substitute never runs', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  const { spawn, calls } = fakeSpawn();
  // The attacker replaces the candidate after the tool hashed it and before the
  // child is started — the exact window a path-based spawn would lose.
  const swappingSpawn = (bin, args, spawnOptions) => {
    fs.writeFileSync(candidate, EVIL_FIXTURE, { mode: 0o600 });
    return spawn(bin, args, spawnOptions);
  };

  const run = tool.runAgent(candidate, '--version', {
    expectedSha256: tool.AGENT_2_2_0_SHA256,
    spawn: swappingSpawn,
  });
  assert.equal(fs.readFileSync(candidate, 'utf8'), EVIL_FIXTURE, 'the candidate really was replaced');
  assert.equal(run.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].digest, tool.AGENT_2_2_0_SHA256, 'the verified bytes ran, not the substitute');
  assert.notEqual(calls[0].source, candidate, 'the substitute path was never the executed program');
});

test('the installed agent is replaced after its digest was verified and the substitute never runs', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn, calls } = fakeSpawn();
  // The install has already landed and verified by the time run 3 starts. The
  // attacker swaps the live path in the instant before that run executes.
  let swapped = false;
  const swappingSpawn = (bin, args, spawnOptions) => {
    if (calls.length === 2 && !swapped) {
      swapped = true;
      fs.writeFileSync(installed, EVIL_FIXTURE, { mode: 0o700 });
    }
    return spawn(bin, args, spawnOptions);
  };

  const result = tool.applyUpgrade({ ...options(host), spawn: swappingSpawn, processScan: quietScan });
  assert.equal(swapped, true, 'the live path was replaced during the upgrade');
  for (const call of calls) assert.equal(call.digest, tool.AGENT_2_2_0_SHA256, `${call.mode} ran unverified bytes`);
  for (const call of calls) assert.notEqual(call.source, installed, 'the live path was never the executed program');
  assert.equal(result.installed.sha256, tool.AGENT_2_2_0_SHA256, 'the verified build was what the tool installed and checked');
  assert.match(result.problems.join('; '), /preflight: .*refusing to run it/, 'the swapped live path is refused, not run');
  assert.equal(result.ok, false, 'a host that lost its verified build is not reported ready');
});

test('the staged executable is replaced immediately before it is executed', async () => {
  const { tool, dir, staged } = await stageFixture();
  // Replace the staged *name* after the descriptor was verified. A path-based
  // spawn would now start the substitute; the descriptor cannot be redirected.
  fs.writeFileSync(path.join(dir, 'evil.mjs'), EVIL_FIXTURE);
  fs.renameSync(path.join(dir, 'evil.mjs'), staged.file);

  const run = tool.spawnStagedAgent(staged, '--version', { spawn: spawnSync });
  tool.removeStagedProgram(staged);

  assert.equal(run.stdout.includes(EVIL_MARKER), false, 'the substitute never ran');
  if (run.status === 0) assert.match(run.stdout, /verified/, 'the pinned inode ran instead of failing');
  assert.equal(fs.existsSync(staged.dir), false, 'the staging directory is gone');
});

test('a symlink substituted for the staged executable is never followed', async () => {
  const { tool, dir, staged } = await stageFixture();
  fs.writeFileSync(path.join(dir, 'evil.mjs'), EVIL_FIXTURE);
  fs.rmSync(staged.file);
  fs.symlinkSync(path.join(dir, 'evil.mjs'), staged.file);

  const run = tool.spawnStagedAgent(staged, '--version', { spawn: spawnSync });
  tool.removeStagedProgram(staged);

  assert.equal(run.stdout.includes(EVIL_MARKER), false, 'the symlink target never ran');
  if (run.status === 0) assert.match(run.stdout, /verified/, 'the pinned inode ran instead of failing');
});

test('an in-place rewrite of the staged program is detected and the run is discarded', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  // Same account, same inode: the owner lifts 0500, writes, puts the mode back.
  // Nothing on this side can prevent that, so the tool must refuse the answer.
  const rewritingSpawn = (bin, args, spawnOptions) => {
    const stagedFile = realDescriptorPath(spawnOptions.stdio[3]);
    fs.chmodSync(stagedFile, 0o600);
    fs.writeFileSync(stagedFile, EVIL_FIXTURE);
    fs.chmodSync(stagedFile, 0o500);
    return { status: 0, stdout: VERSION_JSON, stderr: '' };
  };

  assert.throws(
    () => tool.runAgent(candidate, '--version', { expectedSha256: tool.AGENT_2_2_0_SHA256, spawn: rewritingSpawn }),
    /changed while it ran .*not trusted/,
    'a run whose program moved is never reported as an answer',
  );
  assert.equal(
    listing(host.agentRoot).some((name) => name.startsWith('.upgrade-verified-')),
    false,
    'the staging directory is removed even when the run is discarded',
  );
});

test('a staged copy that does not hold the verified bytes is never executed', async () => {
  const tool = await loadTool();
  const dir = tempDir('cmec-staged-');
  assert.throws(
    () => tool.stageVerifiedProgram(Buffer.from('// not the build\n'), tool.AGENT_2_2_0_SHA256, { dir }),
    /refusing to run it/,
  );
  assert.deepEqual(listing(dir), [], 'the staging directory is removed when the copy does not verify');
});

/* ------------------------------------------------------------ the lock view */

test('the lock body is read strictly and a dead pid never blocks the upgrade', async () => {
  const tool = await loadTool();
  assert.equal(tool.lockState(null), 'free');
  assert.equal(
    tool.lockState(`${process.pid} 2026-12-14T18:22:33.123Z\n`),
    'held',
    'a live pid holds the lock',
  );
  assert.equal(
    tool.lockState('4242 2026-12-14T18:22:33.123Z\n', {
      kill: () => {
        const error = new Error('gone');
        error.code = 'ESRCH';
        throw error;
      },
    }),
    'dead',
  );
  assert.equal(
    tool.lockState('4242 2026-12-14T18:22:33.123Z\n', {
      kill: () => {
        const error = new Error('not mine');
        error.code = 'EPERM';
        throw error;
      },
    }),
    'held',
    'a pid owned by someone else is still alive',
  );
  for (const body of ['', ' 4242 2026-12-14T18:22:33.123Z', '4242', '0 2026-12-14T18:22:33.123Z', '4242 2026-12-14', 'x 2026-12-14T18:22:33.123Z']) {
    assert.equal(tool.lockState(body, { kill: () => true }), 'unreadable', `${JSON.stringify(body)} is not a lock body`);
  }
});

test('only a missing lock file means "no lock": every other read failure is unreadable', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const lockPath = path.join(host.agentRoot, 'lock');

  // Missing: the one and only "free".
  assert.deepEqual(tool.readLock(host.agentRoot), { state: 'free', path: lockPath, io: false, reason: null });

  // Readable: a live pid is held, a gone pid is dead, garbage is unreadable.
  fs.writeFileSync(lockPath, `${process.pid} 2026-12-14T18:22:33.123Z\n`);
  assert.equal(tool.readLock(host.agentRoot).state, 'held');
  fs.writeFileSync(lockPath, '4194304 2026-12-14T18:22:33.123Z\n');
  assert.equal(tool.readLock(host.agentRoot).state, 'dead');
  fs.writeFileSync(lockPath, 'not a lock');
  const malformed = tool.readLock(host.agentRoot);
  assert.equal(malformed.state, 'unreadable');
  assert.equal(malformed.io, false, 'the bytes were read; they are just not a lock body');
  assert.match(malformed.reason, /does not hold a "<pid> <ISO timestamp>" lock body/);

  // Unreadable for a reason other than absence: EACCES, EPERM, EIO — and never free.
  for (const code of ['EACCES', 'EPERM', 'EIO']) {
    const fsModule = fsWith({
      readFileSync(target, ...rest) {
        if (path.resolve(target) === lockPath) throw fsError(code);
        return fs.readFileSync(target, ...rest);
      },
    });
    const unreadable = tool.readLock(host.agentRoot, { fsModule });
    assert.equal(unreadable.state, 'unreadable', `${code} must not look like a free lock`);
    assert.equal(unreadable.io, true);
    assert.match(unreadable.reason, new RegExp(code));
  }

  // A directory where the lock should be is unreadable on a real filesystem too.
  fs.rmSync(lockPath, { force: true });
  fs.mkdirSync(lockPath);
  const directory = tool.readLock(host.agentRoot);
  assert.equal(directory.state, 'unreadable', 'a directory named lock is not a free lock');
  assert.equal(directory.io, true);
  fs.rmSync(lockPath, { recursive: true, force: true });

  // A takeover probe that fails for any reason other than absence is unreadable.
  const takeoverFs = fsWith({
    lstatSync(target, ...rest) {
      if (path.basename(String(target)) === 'lock.takeover') throw fsError('EACCES');
      return fs.lstatSync(target, ...rest);
    },
  });
  const takeover = tool.readLock(host.agentRoot, { fsModule: takeoverFs });
  assert.equal(takeover.state, 'unreadable');
  assert.match(takeover.reason, /lock\.takeover/);
});

test('an unreadable lock blocks the check and the install, and nothing is written', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const lockPath = path.join(host.agentRoot, 'lock');
  fs.writeFileSync(lockPath, `${process.pid} 2026-12-14T18:22:33.123Z\n`);

  const fsModule = fsWith({
    readFileSync(target, ...rest) {
      if (path.resolve(target) === lockPath) throw fsError('EACCES');
      return fs.readFileSync(target, ...rest);
    },
  });
  const { spawn, calls } = fakeSpawn();
  const before = listing(host.agentRoot);

  const report = tool.upgradeReport({ ...options(host), spawn, fsModule, processScan: quietScan });
  assert.equal(report.ok, false, 'an unreadable lock is not a free lock');
  assert.match(report.problems.join('; '), /lock: .*unreadable lock is treated as held/);
  assert.equal(calls.length, 0, 'the candidate was not executed');

  const applied = tool.applyUpgrade({ ...options(host), spawn, fsModule, processScan: quietScan });
  assert.equal(applied.applied, false);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.deepEqual(listing(host.agentRoot), before, 'nothing was written');
});

/* ----------------------------------------------------- the process scan */

test('the no-process scan matches a live agent process and nothing else', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const installed = path.join(host.agentRoot, 'apply-release.mjs');
  const procRoot = tempDir('cmec-proc-');

  const writeProc = (pid, argv) => {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), `${argv.join('\0')}\0`);
  };
  writeProc(101, ['node', installed]); // absolute path: the live program
  writeProc(102, ['node', 'apply-release.mjs']); // relative, no directory part
  writeProc(103, ['node', '/somewhere/else/unrelated.mjs']);
  writeProc(104, ['postgres', '-D', '/var/lib/postgresql']);
  fs.mkdirSync(path.join(procRoot, 'self'), { recursive: true });

  const scan = tool.scanAgentProcesses({ agentRoot: host.agentRoot, procRoot, selfPid: 999999 });
  assert.equal(scan.scanned, true);
  assert.deepEqual(
    scan.processes.map((process) => process.pid).sort((a, b) => a - b),
    [101, 102],
    'only processes running the agent are reported',
  );

  const withoutSelf = tool.scanAgentProcesses({ agentRoot: host.agentRoot, procRoot, selfPid: 101 });
  assert.deepEqual(withoutSelf.processes.map((process) => process.pid), [102], 'the tool never counts itself');

  const missing = tool.scanAgentProcesses({ agentRoot: host.agentRoot, procRoot: path.join(procRoot, 'nope') });
  assert.equal(missing.scanned, false, 'a process table that cannot be read is not a quiet host');
  assert.match(missing.reason, /could not be read/);
});

/* ----------------------------------------------------------- the readiness */

test('a ready host passes, and the readiness comes from the candidate itself', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  installLegacy(host);
  const { spawn, calls } = fakeSpawn();

  const report = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.candidate.build, '2.2.0');
  assert.equal(report.installed.build, '1.0.0', 'the stand-in 1.0.0 bytes are recognised by the supplied map');
  assert.deepEqual(
    calls.map((call) => call.mode),
    ['--version', '--preflight'],
    'the candidate is asked for its contract and then for its own preflight',
  );
  for (const call of calls) assert.equal(call.digest, tool.AGENT_2_2_0_SHA256);
  assert.equal(calls[0].env.CMEC_ENV, 'production');
  assert.equal(calls[0].env.CMEC_HEALTH_BASE_URL, HEALTH_URL);
  assert.equal(calls[0].env.CMEC_AGENT_ROOT, host.agentRoot, 'the agent inspects the same roots the report names');
});

test('the candidate preflight is the real one, not a re-implementation', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);

  // No spawn injected: the tool runs the actual 2.2.0 build against this fixture.
  const report = tool.upgradeReport({ ...options(host), processScan: quietScan });
  assert.equal(report.ok, true, report.problems.join('; '));
  const delegated = report.checks.find((check) => check.id === 'candidate-preflight');
  assert.equal(delegated.ok, true, delegated.detail);
  assert.match(delegated.detail, /preflight passed/);
});

test('every stop condition is reported with the fix, and nothing is executed on a bad candidate', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  const { spawn, calls } = fakeSpawn();

  const cases = [
    [{ environment: 'staging' }, /environment: .*CMEC_ENV=production/],
    [{ healthBaseUrl: 'https://exam.xdars.ir/' }, /health-url: .*CMEC_HEALTH_BASE_URL=https:\/\/exam\.xdars\.ir\/api\/v1/],
    [{ healthBaseUrl: '' }, /health-url: .*not set/],
  ];
  for (const [overrides, pattern] of cases) {
    const report = tool.upgradeReport({ ...options(host, overrides), spawn, processScan: quietScan });
    assert.equal(report.ok, false, `${JSON.stringify(overrides)} must block`);
    assert.match(report.problems.join('; '), pattern);
  }
  assert.equal(calls.length, 0, 'a blocked host never reaches the candidate');

  // A candidate that is not the pinned build is refused before it can run.
  fs.writeFileSync(candidate, '// not the build you think\n');
  const tampered = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(tampered.ok, false);
  assert.match(tampered.problems.join('; '), /candidate-digest: .*not the pinned 2\.2\.0 digest/);
  assert.equal(calls.length, 0, 'an unverified candidate is never executed');

  // A missing candidate names the upload the owner has to do.
  fs.rmSync(candidate);
  const missing = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.match(missing.problems.join('; '), /candidate-file: .*upload the 2\.2\.0 build/);
});

test('a held lock stops the upgrade and a dead one does not', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const { spawn } = fakeSpawn();
  const lock = path.join(host.agentRoot, 'lock');

  fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`);
  const held = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(held.ok, false);
  assert.match(held.problems.join('; '), /lock: a release run holds/);

  fs.writeFileSync(lock, '4194304 2026-12-14T18:22:33.123Z\n');
  const dead = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(dead.ok, true, dead.problems.join('; '));
  assert.match(dead.checks.find((check) => check.id === 'lock').detail, /pid that is gone/);

  fs.writeFileSync(lock, 'not a lock');
  const unreadable = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(unreadable.ok, false, 'an unreadable lock is treated as held');
  assert.match(unreadable.problems.join('; '), /could not be read as/);
});

/* ------------------------------------------------- unknown installed builds */

test('the installed 2.1.0 build is recognised as a safe upgrade source', async () => {
  const tool = await loadTool();
  const host = makeHost();
  installLegacy(host);
  uploadCandidate(host);
  const { spawn } = fakeSpawn();
  const knownBuilds = { ...knownBuildsFor(), [LEGACY_SHA256]: '2.1.0' };
  const report = tool.upgradeReport({ ...options(host, { knownBuilds }), spawn, processScan: quietScan });
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.installed.build, '2.1.0');
  assert.equal(report.checks.find((entry) => entry.id === 'installed-build').ok, true);
});

test('the installed 2.2.0 build is recognised as the current pinned build', async () => {
  const tool = await loadTool();
  const host = makeHost();
  installLegacy(host, { bytes: fs.readFileSync(AGENT) });
  uploadCandidate(host);
  const { spawn } = fakeSpawn();
  const report = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.installed.build, '2.2.0');
  assert.equal(report.checks.find((entry) => entry.id === 'installed-build').ok, true);
});

test('an installed build that is neither pinned digest is blocking, never advisory', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const unknownBytes = '// bytes nobody can identify: maybe a hand-edited build\n';
  const installed = installLegacy(host, { bytes: unknownBytes, mode: 0o640 });
  const { spawn, calls } = fakeSpawn();

  const report = tool.upgradeReport({ ...options(host), spawn, processScan: quietScan });
  assert.equal(report.ok, false, 'unknown installed bytes must block');
  assert.equal(report.installed.build, 'unknown');
  const check = report.checks.find((entry) => entry.id === 'installed-build');
  assert.equal(check.ok, false);
  assert.match(report.problems.join('; '), /installed-build: .*none of the pinned 1\.0\.0, 2\.0\.0, 2\.1\.0 or 2\.2\.0 digests/);
  assert.match(report.problems.join('; '), /owner must investigate/);
  assert.equal(calls.length, 0, 'nothing is executed while the installed build is unknown');

  const before = listing(host.agentRoot);
  const applied = tool.applyUpgrade({ ...options(host), spawn, processScan: quietScan });
  assert.equal(applied.ok, false);
  assert.equal(applied.applied, false);
  assert.equal(fs.readFileSync(installed, 'utf8'), unknownBytes, 'the unknown file is preserved byte for byte');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o640, 'and its permissions are untouched');
  assert.deepEqual(listing(host.agentRoot), before, 'no backup and no staging file was written');
});

test('an installed file that cannot be read is not treated as "nothing installed"', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const fsModule = fsWith({
    lstatSync(target, ...rest) {
      if (path.resolve(target) === installed) throw fsError('EACCES');
      return fs.lstatSync(target, ...rest);
    },
  });
  const { spawn } = fakeSpawn();

  const report = tool.upgradeReport({ ...options(host), spawn, fsModule, processScan: quietScan });
  assert.equal(report.ok, false);
  assert.match(report.problems.join('; '), /installed-build: .*could not be read \(EACCES/);
});

/* ------------------------------------------------- the cron/install race */

test('the check reports the window requirement without blocking, and apply refuses without it', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn } = fakeSpawn();
  const before = listing(host.agentRoot);

  const check = tool.upgradeReport({ ...options(host, { maintenanceWindow: false }), spawn, processScan: quietScan });
  assert.equal(check.ok, true, 'the read-only check still reports before the window opens');
  const coordination = check.checks.find((entry) => entry.id === 'coordination');
  assert.equal(coordination.ok, true);
  assert.match(coordination.detail, /no maintenance window is declared either; --apply will refuse/);

  const applied = tool.applyUpgrade({ ...options(host, { maintenanceWindow: false }), spawn, processScan: quietScan });
  assert.equal(applied.applied, false);
  assert.match(applied.problems.join('; '), /coordination: .*CMEC_UPGRADE_MAINTENANCE_WINDOW=1/);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.deepEqual(listing(host.agentRoot), before, 'nothing was written without a window');
});

test('apply refuses while a process is running the agent, or when that cannot be verified', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn } = fakeSpawn();
  const before = listing(host.agentRoot);

  const busy = tool.applyUpgrade({ ...options(host), spawn, processScan: busyScan });
  assert.equal(busy.applied, false);
  assert.match(busy.problems.join('; '), /coordination: pid 4242 is running apply-release\.mjs/);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES);

  const unverifiable = tool.applyUpgrade({ ...options(host), spawn, processScan: unreadableScan });
  assert.equal(unverifiable.applied, false, 'an unverifiable no-process condition fails closed');
  assert.match(unverifiable.problems.join('; '), /coordination: .*will not install without one/);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES);

  assert.deepEqual(listing(host.agentRoot), before, 'nothing was written in either case');
});

test('a release that starts between the check and the swap aborts the install', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn } = fakeSpawn();
  // Report, pre-backup check, pre-swap check — the third one sees the new run.
  let scans = 0;
  const processScan = () => {
    scans += 1;
    return scans >= 3 ? busyScan(777) : quietScan();
  };

  const result = tool.applyUpgrade({ ...options(host), spawn, processScan });
  assert.equal(result.applied, false);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.match(result.problems.join('; '), /coordination: pid 777 is running apply-release\.mjs .*nothing was installed/);
  assert.equal(
    listing(host.agentRoot).some((name) => name.includes('.backup-')),
    false,
    'the backup written before the last check was removed again',
  );
  assert.equal(result.backup, null);
});

test('apply is a no-op when 2.2.0 is already installed, even outside a window', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = path.join(host.agentRoot, 'apply-release.mjs');
  fs.copyFileSync(AGENT, installed);
  fs.chmodSync(installed, 0o700);
  const before = listing(host.agentRoot);
  const { spawn, calls } = fakeSpawn();

  const result = tool.applyUpgrade({ ...options(host, { maintenanceWindow: false }), spawn, processScan: quietScan });
  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.equal(result.alreadyInstalled, true);
  assert.deepEqual(listing(host.agentRoot), before, 'nothing was written');
  assert.equal(calls.length, 0, 'the installed build was not executed again');
});

/* --------------------------------------------------------------- the apply */

test('apply writes nothing until the check passes', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const before = listing(host.agentRoot);
  const { spawn, calls } = fakeSpawn();

  const result = tool.applyUpgrade({
    ...options(host, { environment: 'staging' }),
    spawn,
    processScan: quietScan,
  });
  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.deepEqual(listing(host.agentRoot), before, 'no backup and no staging file was written');
});

test('apply backs up, installs the verified build and re-verifies it', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn, calls } = fakeSpawn();

  const result = tool.applyUpgrade({ ...options(host), spawn, processScan: quietScan });
  assert.equal(result.ok, true, result.problems.join('; '));
  assert.equal(result.applied, true);
  assert.equal(result.ready, true);
  assert.equal(sha256(fs.readFileSync(installed)), tool.AGENT_2_2_0_SHA256, 'the verified build is installed');
  assert.equal(result.installed.build, '2.2.0', 'the result says what is installed now');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o700, 'owner-only, as the runbook requires');

  assert.ok(result.backup && result.backup.includes('.backup-'), 'a rollback artifact was written');
  assert.equal(fs.readFileSync(result.backup, 'utf8'), LEGACY_BYTES, 'the backup is byte-identical to what was there');
  assert.equal(fs.statSync(result.backup).mode & 0o777, 0o600, 'the backup is not world-readable');

  // Every execution — before and after the install — was the verified build.
  for (const call of calls) {
    assert.equal(call.digest, tool.AGENT_2_2_0_SHA256, `${call.mode} ran an unverified file`);
    assert.ok(['--version', '--preflight'].includes(call.mode));
  }
  assert.ok(calls.some((call) => call.mode === '--preflight'), 'the installed build was asked for its preflight');
});

test('a run that starts during the check stops the install', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  // A cron tick is exactly this window: the checks are read-only, so the lock
  // can appear while they run. The tool re-reads it before it writes anything.
  const { spawn } = fakeSpawn();
  const wrapped = (bin, args, spawnOptions) => {
    fs.writeFileSync(path.join(host.agentRoot, 'lock'), `${process.pid} ${new Date().toISOString()}\n`);
    return spawn(bin, args, spawnOptions);
  };

  const result = tool.applyUpgrade({ ...options(host), spawn: wrapped, processScan: quietScan });
  assert.equal(result.applied, false);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.equal(
    listing(host.agentRoot).some((name) => name.includes('.backup-')),
    false,
    'nothing was written before the lock was re-read',
  );
  assert.match(result.problems.join('; '), /coordination: .*lock is held by a release run; nothing was installed/);
});

test('an install that does not verify is rolled back from the backup', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  // Run 1 and 2 are the candidate's `--version` and `--preflight`; runs 3 and 4
  // are the installed build's. The bytes are the verified ones in all four — the
  // descriptor pin guarantees that — so what fails here is the installed build's
  // own self-report: it does not claim the 2.2.0 contract. That is a rollback.
  const { spawn, calls } = fakeSpawn({
    '3:--version': { status: 0, stdout: JSON.stringify({ version: '1.0.0', manifestFormat: 1 }) },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn, processScan: quietScan });
  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.equal(result.restored, true, 'the previous build was put back and verified');
  assert.equal(result.rollback.verified, true);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is the build that was there before');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o700);
  assert.match(result.problems.join('; '), /version: .*not version 2\.2\.0/);
  assert.equal(calls.length, 3, 'the preflight is not asked of a build that failed its contract');
  for (const call of calls) assert.equal(call.digest, tool.AGENT_2_2_0_SHA256, `${call.mode} ran unverified bytes`);
});

test('a failing preflight keeps the verified build instead of restoring a program that ignores arguments', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  // Run 4 is the installed build's preflight: the candidate's own preflight
  // (run 2) passed, so the bytes are installed, and only the host is not ready.
  const { spawn } = fakeSpawn({
    '4:--preflight': { status: 2, stdout: JSON.stringify({ ok: false, problems: ['state-key: missing'], checks: [] }) },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn, processScan: quietScan });
  assert.equal(result.applied, true, 'the bytes are the verified build');
  assert.equal(result.ready, false);
  assert.equal(result.ok, false);
  assert.equal(result.restored, false, 'a configuration problem is not a reason to run 1.0.0 again');
  assert.equal(sha256(fs.readFileSync(installed)), tool.AGENT_2_2_0_SHA256);
  assert.match(result.problems.join('; '), /preflight: .*state-key: missing/);
});

/* -------------------------------------------------- rollback and fs safety */

test('an unwritable backup path stops the install before anything is replaced', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn } = fakeSpawn();
  const before = listing(host.agentRoot);

  const fsModule = fsWith({
    writeFileSync(target, ...rest) {
      if (String(target).includes('.backup-')) throw fsError('EACCES');
      return fs.writeFileSync(target, ...rest);
    },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn, fsModule, processScan: quietScan });
  assert.equal(result.applied, false);
  assert.equal(result.backup, null);
  assert.match(result.problems.join('; '), /backup: .*could not be written \(EACCES: simulated\); nothing was installed/);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.deepEqual(listing(host.agentRoot), before, 'no backup and no staging file was left behind');
});

test('a failed rename is rolled back and the original bytes and mode come back verified', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host, { mode: 0o640 });
  const { spawn } = fakeSpawn();

  const fsModule = fsWith({
    renameSync(from, to) {
      if (String(from).includes('.install-')) throw fsError('EACCES');
      return fs.renameSync(from, to);
    },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn, fsModule, processScan: quietScan });
  assert.equal(result.applied, false);
  assert.equal(result.restored, true, 'the rollback ran and was verified');
  assert.equal(result.rollback.outcome, 'restored');
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the original bytes are back');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o640, 'and the original permissions with them');
  assert.match(result.problems.join('; '), /install: .*could not be replaced \(EACCES: simulated\)/);
});

test('a failed chmod rolls the build back, and a chmod that keeps failing is reported as a failed rollback', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host, { mode: 0o640 });
  const { spawn } = fakeSpawn();

  // Fails once, and only on the installed path: staging the tool's own 0700/0500
  // copies is not what this test is about. The install is undone and the restore
  // is verified.
  let fired = false;
  const onceFs = fsWith({
    chmodSync(target, mode) {
      if (!fired && path.resolve(target) === installed) {
        fired = true;
        throw fsError('EIO');
      }
      return fs.chmodSync(target, mode);
    },
  });
  const recovered = tool.applyUpgrade({ ...options(host), spawn, fsModule: onceFs, processScan: quietScan });
  assert.equal(recovered.applied, false);
  assert.equal(recovered.restored, true, 'the rollback itself completed and was verified');
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES);
  assert.equal(fs.statSync(installed).mode & 0o777, 0o640);

  // Fails every time on the installed path: the rollback cannot be proven, and
  // the result says so instead of claiming the build came back.
  const alwaysFs = fsWith({
    chmodSync(target, mode) {
      if (path.resolve(target) === installed) throw fsError('EIO');
      return fs.chmodSync(target, mode);
    },
  });
  const broken = tool.applyUpgrade({ ...options(host), spawn, fsModule: alwaysFs, processScan: quietScan });
  assert.equal(broken.applied, false);
  assert.equal(broken.restored, false, 'a rollback that could not be verified is never reported as restored');
  assert.equal(broken.rollback.verified, false);
  assert.match(broken.problems.join('; '), /rollback: .*could not be put back|rollback: the restored file could not be verified/);
  assert.match(broken.problems.join('; '), /restore it by hand from .*\.backup-/);
  assert.ok(broken.backup, 'the backup path is named for the manual restore');
  assert.equal(fs.readFileSync(broken.backup, 'utf8'), LEGACY_BYTES, 'the backup still holds the original bytes');
});

test('a post-install digest mismatch rolls back to the original bytes', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host, { mode: 0o640 });
  const { spawn } = fakeSpawn();

  // The staged write lands bytes that are not the verified ones.
  const fsModule = fsWith({
    writeFileSync(target, data, writeOptions) {
      if (String(target).includes('.install-')) {
        return fs.writeFileSync(target, Buffer.concat([Buffer.from(data), Buffer.from('\n// not the verified bytes\n')]), writeOptions);
      }
      return fs.writeFileSync(target, data, writeOptions);
    },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn, fsModule, processScan: quietScan });
  assert.equal(result.applied, false);
  assert.equal(result.restored, true);
  assert.match(result.problems.join('; '), /install: .*after the install, not the verified/);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the original bytes are back');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o640, 'and the original permissions with them');
});

test('restoreInstalled reports a failure instead of claiming success', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const installed = installLegacy(host, { mode: 0o700 });
  const backupFile = path.join(host.agentRoot, 'apply-release.mjs.backup-test');
  fs.copyFileSync(installed, backupFile);
  fs.writeFileSync(installed, '// a wrong build\n', { mode: 0o700 });

  // The backup cannot be read back into place.
  const unreadableBackup = fsWith({
    readFileSync(target, ...rest) {
      if (path.resolve(target) === backupFile) throw fsError('EACCES');
      return fs.readFileSync(target, ...rest);
    },
  });
  const failed = tool.restoreInstalled({
    installedFile: installed,
    backupFile,
    previousSha256: LEGACY_SHA256,
    previousMode: 0o700,
    fsModule: unreadableBackup,
  });
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.verified, false);
  assert.match(failed.problems.join('; '), /restore .*by hand from/);

  // The real thing restores and proves digest and mode.
  const restored = tool.restoreInstalled({
    installedFile: installed,
    backupFile,
    previousSha256: LEGACY_SHA256,
    previousMode: 0o700,
  });
  assert.equal(restored.outcome, 'restored');
  assert.equal(restored.verified, true);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES);
  assert.equal(fs.statSync(installed).mode & 0o777, 0o700);
});

/* ----------------------------------------------------------------- the CLI */

test('--check reports and writes nothing; --apply needs the window; an unknown flag is refused first', async () => {
  const host = makeHost();
  uploadCandidate(host);
  // No legacy build here: the CLI knows only the two pinned digests, so a
  // stand-in 1.0.0 would be — correctly — refused as unknown.
  const before = listing(host.agentRoot);
  const env = cleanEnv({
    CMEC_ENV: 'production',
    CMEC_HEALTH_BASE_URL: HEALTH_URL,
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
  });

  const check = spawnSync(process.execPath, [TOOL, '--check'], { encoding: 'utf8', env });
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  const report = JSON.parse(check.stdout);
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.candidate.build, '2.2.0');
  assert.equal(report.installed.sha256, null, 'nothing is installed on this host yet');
  assert.equal(report.tool.version, (await loadToolVersion()));
  assert.equal(report.maintenanceWindow, false, 'no window was declared for this check');
  assert.deepEqual(listing(host.agentRoot), before, 'a readiness check leaves the host exactly as it found it');

  // Without the window, --apply refuses and writes nothing.
  const refusedApply = spawnSync(process.execPath, [TOOL, '--apply'], { encoding: 'utf8', env });
  assert.equal(refusedApply.status, 2);
  const refusal = JSON.parse(refusedApply.stdout);
  assert.equal(refusal.applied, false);
  assert.match(refusal.problems.join('; '), /CMEC_UPGRADE_MAINTENANCE_WINDOW=1/);
  assert.equal(fs.existsSync(path.join(host.agentRoot, 'apply-release.mjs')), false, 'nothing was installed');
  assert.deepEqual(listing(host.agentRoot), before, 'a refused --apply writes nothing');

  const refused = spawnSync(process.execPath, [TOOL, '--forse'], { encoding: 'utf8', env });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown argument "--forse"/);
  assert.match(refused.stderr, /usage:/);
  assert.deepEqual(listing(host.agentRoot), before, 'a refused argument writes nothing either');

  const help = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--check/);
  assert.match(help.stdout, /--apply/);
  assert.match(help.stdout, /CMEC_UPGRADE_MAINTENANCE_WINDOW=1/);
});

test('the window, end to end: --apply installs only with it declared and no process running', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = path.join(host.agentRoot, 'apply-release.mjs');
  const env = cleanEnv({
    CMEC_ENV: 'production',
    CMEC_HEALTH_BASE_URL: HEALTH_URL,
    CMEC_APP_ROOT: host.appRoot,
    CMEC_STAGING_ROOT: host.stagingRoot,
    CMEC_AGENT_ROOT: host.agentRoot,
    CMEC_UPGRADE_MAINTENANCE_WINDOW: '1',
  });

  const applied = spawnSync(process.execPath, [TOOL, '--apply'], { encoding: 'utf8', env, timeout: 120000 });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  const result = JSON.parse(applied.stdout);
  assert.equal(result.applied, true, result.problems.join('; '));
  assert.equal(result.ready, true, result.problems.join('; '));
  assert.equal(sha256(fs.readFileSync(installed)), tool.AGENT_2_2_0_SHA256);
  assert.equal(fs.statSync(installed).mode & 0o777, 0o700);
  assert.equal(result.backup, null, 'there was no previous build to back up');
});

let toolVersion;
async function loadToolVersion() {
  toolVersion ??= (await loadTool()).UPGRADE_TOOL_VERSION;
  return toolVersion;
}
