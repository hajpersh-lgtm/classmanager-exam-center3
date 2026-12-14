'use strict';
/*
 * The host agent upgrade package (tools/upgrade-host-agent.mjs).
 *
 * What this suite proves, without a host:
 *   - the artifact gate is the only thing that authorises execution: a file
 *     whose sha256 is not the pinned 2.0.0 digest is never started, and the
 *     installed build is only ever read before the upgrade — so the 1.0.0
 *     program, which ignores its arguments and would fall through into a real
 *     release, cannot be invoked by this tool in any mode;
 *   - the tool spawns only read-only agent modes (`--version`, `--preflight`),
 *     so no readiness check can become a release;
 *   - `--check` writes nothing, and `--apply` writes nothing until every check
 *     passes; a build that does not verify after the install is rolled back from
 *     the byte-identical backup, and a failing preflight keeps the verified
 *     build instead of restoring a program that ignores its arguments;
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

let toolPromise;
const loadTool = () => (toolPromise ??= import(pathToFileURL(TOOL).href));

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

/** The 2.0.0 build, uploaded beside the live file exactly as the owner would. */
function uploadCandidate(host) {
  const candidate = path.join(host.agentRoot, 'apply-release-new.mjs');
  fs.copyFileSync(AGENT, candidate);
  fs.chmodSync(candidate, 0o600);
  return candidate;
}

/**
 * A stand-in for whatever build is on the host today. Its bytes are arbitrary on
 * purpose: the tool must never execute it, so its content only has to be
 * recognisable in a backup.
 */
const LEGACY_BYTES = '// the 1.0.0 build: no argument parsing, falls through into a release run\n';
function installLegacy(host, bytes = LEGACY_BYTES) {
  const installed = path.join(host.agentRoot, 'apply-release.mjs');
  fs.writeFileSync(installed, bytes, { mode: 0o700 });
  return installed;
}

const options = (host, overrides = {}) => ({
  appRoot: host.appRoot,
  stagingRoot: host.stagingRoot,
  agentRoot: host.agentRoot,
  environment: 'production',
  healthBaseUrl: HEALTH_URL,
  ...overrides,
});

const VERSION_JSON = JSON.stringify({
  agent: 'cmec-release-agent',
  version: '2.0.0',
  manifestFormat: 2,
  stateFormat: 2,
  provenanceSchema: 'cmec-release-provenance/1',
  productionWorkflow: '.github/workflows/publish.yml',
});

const PREFLIGHT_JSON = JSON.stringify({ ok: true, problems: [], checks: [{ id: 'app-root', ok: true, detail: 'ok' }] });

/**
 * A spawn that answers like the agent and records, for every call, the digest of
 * the file at that moment — the proof that only a verified 2.0.0 build ran.
 */
function fakeSpawn(answers = {}) {
  const calls = [];
  const spawn = (bin, args, spawnOptions) => {
    const file = args[0];
    const mode = args[1];
    let digest = null;
    try {
      digest = sha256(fs.readFileSync(file));
    } catch {
      digest = null;
    }
    calls.push({ bin, file, mode, digest, env: spawnOptions.env });
    // Keyed by file first: the candidate and the installed build are asked the
    // same question, and a test may want them to answer differently.
    const answer =
      answers[`${path.basename(file)}:${mode}`] ??
      answers[mode] ??
      (mode === '--version' ? { status: 0, stdout: VERSION_JSON } : { status: 0, stdout: PREFLIGHT_JSON });
    return { status: 0, stdout: '', stderr: '', ...answer };
  };
  return { spawn, calls };
}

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

test('the pinned 2.0.0 digest is the agent in this repository, and the 1.0.0 digest is named', async () => {
  const tool = await loadTool();
  assert.equal(sha256(fs.readFileSync(AGENT)), tool.AGENT_2_0_0_SHA256, 'the pin describes the agent on main');
  assert.equal(tool.identifyBuild(tool.AGENT_2_0_0_SHA256), '2.0.0');
  assert.equal(tool.identifyBuild(tool.AGENT_1_0_0_SHA256), '1.0.0');
  assert.equal(tool.identifyBuild('0'.repeat(64)), 'unknown');
  assert.equal(tool.identifyBuild(''), 'unknown');
  assert.equal(tool.identifyBuild(null), 'unknown');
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
  const run = tool.runAgent(candidate, '--version', { expectedSha256: tool.AGENT_2_0_0_SHA256, spawn });
  assert.equal(run.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].digest, tool.AGENT_2_0_0_SHA256, 'the bytes that ran are the verified bytes');
});

test('the agent is never spawned with a mode outside the read-only pair', async () => {
  const tool = await loadTool();
  const host = makeHost();
  const candidate = uploadCandidate(host);
  const { spawn, calls } = fakeSpawn();
  for (const mode of ['--dry-run', '--apply', '--help', '--version --preflight', '', null, undefined]) {
    assert.throws(
      () => tool.runAgent(candidate, mode, { expectedSha256: tool.AGENT_2_0_0_SHA256, spawn }),
      /refusing to run the agent/,
      `${JSON.stringify(mode)} must be refused`,
    );
  }
  assert.equal(calls.length, 0, 'a refused mode never reaches a process');
});

/* ------------------------------------------------------------ the lock view */

test('the lock is read strictly and a dead pid never blocks the upgrade', async () => {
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

/* ----------------------------------------------------------- the readiness */

test('a ready host passes, and the readiness comes from the candidate itself', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  installLegacy(host);
  const { spawn, calls } = fakeSpawn();

  const report = tool.upgradeReport({ ...options(host), spawn });
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.candidate.build, '2.0.0');
  assert.equal(report.installed.build, 'unknown', 'the stand-in legacy bytes are reported, not trusted');
  assert.deepEqual(
    calls.map((call) => call.mode),
    ['--version', '--preflight'],
    'the candidate is asked for its contract and then for its own preflight',
  );
  for (const call of calls) assert.equal(call.digest, tool.AGENT_2_0_0_SHA256);
  assert.equal(calls[0].env.CMEC_ENV, 'production');
  assert.equal(calls[0].env.CMEC_HEALTH_BASE_URL, HEALTH_URL);
  assert.equal(calls[0].env.CMEC_AGENT_ROOT, host.agentRoot, 'the agent inspects the same roots the report names');
});

test('the candidate preflight is the real one, not a re-implementation', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);

  // No spawn injected: the tool runs the actual 2.0.0 build against this fixture.
  const report = tool.upgradeReport(options(host));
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
    const report = tool.upgradeReport({ ...options(host, overrides), spawn });
    assert.equal(report.ok, false, `${JSON.stringify(overrides)} must block`);
    assert.match(report.problems.join('; '), pattern);
  }
  assert.equal(calls.length, 0, 'a blocked host never reaches the candidate');

  // A candidate that is not the pinned build is refused before it can run.
  fs.writeFileSync(candidate, '// not the build you think\n');
  const tampered = tool.upgradeReport({ ...options(host), spawn });
  assert.equal(tampered.ok, false);
  assert.match(tampered.problems.join('; '), /candidate-digest: .*not the pinned 2\.0\.0 digest/);
  assert.equal(calls.length, 0, 'an unverified candidate is never executed');

  // A missing candidate names the upload the owner has to do.
  fs.rmSync(candidate);
  const missing = tool.upgradeReport({ ...options(host), spawn });
  assert.match(missing.problems.join('; '), /candidate-file: .*upload the 2\.0\.0 build/);
});

test('a held lock stops the upgrade and a dead one does not', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const { spawn } = fakeSpawn();
  const lock = path.join(host.agentRoot, 'lock');

  fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`);
  const held = tool.upgradeReport({ ...options(host), spawn });
  assert.equal(held.ok, false);
  assert.match(held.problems.join('; '), /lock: a release run holds/);

  fs.writeFileSync(lock, '4194304 2026-12-14T18:22:33.123Z\n');
  const dead = tool.upgradeReport({ ...options(host), spawn });
  assert.equal(dead.ok, true, dead.problems.join('; '));
  assert.match(dead.checks.find((check) => check.id === 'lock').detail, /pid that is gone/);

  fs.writeFileSync(lock, 'not a lock');
  const unreadable = tool.upgradeReport({ ...options(host), spawn });
  assert.equal(unreadable.ok, false, 'an unreadable lock is treated as held');
  assert.match(unreadable.problems.join('; '), /could not be read as/);
});

/* --------------------------------------------------------------- the apply */

test('apply writes nothing until the check passes', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const before = listing(host.agentRoot);
  const { spawn, calls } = fakeSpawn();

  const result = tool.applyUpgrade({ ...options(host, { environment: 'staging' }), spawn });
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

  const result = tool.applyUpgrade({ ...options(host), spawn });
  assert.equal(result.ok, true, result.problems.join('; '));
  assert.equal(result.applied, true);
  assert.equal(result.ready, true);
  assert.equal(sha256(fs.readFileSync(installed)), tool.AGENT_2_0_0_SHA256, 'the verified build is installed');
  assert.equal(result.installed.build, '2.0.0', 'the result says what is installed now');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o700, 'owner-only, as the runbook requires');

  assert.ok(result.backup && result.backup.includes('.backup-'), 'a rollback artifact was written');
  assert.equal(fs.readFileSync(result.backup, 'utf8'), LEGACY_BYTES, 'the backup is byte-identical to what was there');
  assert.equal(fs.statSync(result.backup).mode & 0o777, 0o600, 'the backup is not world-readable');

  // Every execution — before and after the install — was the verified build.
  for (const call of calls) {
    assert.equal(call.digest, tool.AGENT_2_0_0_SHA256, `${call.mode} ran an unverified file`);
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

  const result = tool.applyUpgrade({ ...options(host), spawn: wrapped });
  assert.equal(result.applied, false);
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is untouched');
  assert.equal(
    listing(host.agentRoot).some((name) => name.includes('.backup-')),
    false,
    'nothing was written before the lock was re-read',
  );
  assert.match(result.problems.join('; '), /lock: .*nothing was installed/);
});

test('an install that does not verify is rolled back from the backup', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  // The candidate answers correctly; the build that ends up at the live path
  // does not. That is the only way the post-install check can fail.
  const { spawn } = fakeSpawn({
    'apply-release.mjs:--version': { status: 0, stdout: JSON.stringify({ version: '1.0.0', manifestFormat: 1 }) },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn });
  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.equal(result.restored, true, 'the previous build was put back');
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES, 'the live file is the build that was there before');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o700);
  assert.match(result.problems.join('; '), /version: .*not version 2\.0\.0/);
});

test('a failing preflight keeps the verified build instead of restoring a program that ignores arguments', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
  const { spawn } = fakeSpawn({
    'apply-release.mjs:--preflight': { status: 2, stdout: JSON.stringify({ ok: false, problems: ['state-key: missing'], checks: [] }) },
  });

  const result = tool.applyUpgrade({ ...options(host), spawn });
  assert.equal(result.applied, true, 'the bytes are the verified build');
  assert.equal(result.ready, false);
  assert.equal(result.ok, false);
  assert.equal(result.restored, false, 'a configuration problem is not a reason to run 1.0.0 again');
  assert.equal(sha256(fs.readFileSync(installed)), tool.AGENT_2_0_0_SHA256);
  assert.match(result.problems.join('; '), /preflight: .*state-key: missing/);
});

test('apply is a no-op when 2.0.0 is already installed', async () => {
  const tool = await loadTool();
  const host = makeHost();
  uploadCandidate(host);
  const installed = path.join(host.agentRoot, 'apply-release.mjs');
  fs.copyFileSync(AGENT, installed);
  fs.chmodSync(installed, 0o700);
  const before = listing(host.agentRoot);
  const { spawn, calls } = fakeSpawn();

  const result = tool.applyUpgrade({ ...options(host), spawn });
  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.equal(result.alreadyInstalled, true);
  assert.deepEqual(listing(host.agentRoot), before, 'nothing was written');
  assert.equal(
    calls.filter((call) => path.basename(call.file) === 'apply-release.mjs').length,
    0,
    'the installed build was not executed again',
  );
});

/* ----------------------------------------------------------------- the CLI */

test('--check reports and writes nothing; an unknown flag is refused before anything runs', async () => {
  const host = makeHost();
  uploadCandidate(host);
  const installed = installLegacy(host);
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
  assert.equal(report.ok, true);
  assert.equal(report.candidate.build, '2.0.0');
  assert.equal(report.tool.version, (await loadToolVersion()));
  assert.deepEqual(listing(host.agentRoot), before, 'a readiness check leaves the host exactly as it found it');
  assert.equal(fs.readFileSync(installed, 'utf8'), LEGACY_BYTES);

  const refused = spawnSync(process.execPath, [TOOL, '--forse'], { encoding: 'utf8', env });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown argument "--forse"/);
  assert.match(refused.stderr, /usage:/);
  assert.deepEqual(listing(host.agentRoot), before, 'a refused argument writes nothing either');

  const help = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--check/);
  assert.match(help.stdout, /--apply/);
});

let toolVersion;
async function loadToolVersion() {
  toolVersion ??= (await loadTool()).UPGRADE_TOOL_VERSION;
  return toolVersion;
}
