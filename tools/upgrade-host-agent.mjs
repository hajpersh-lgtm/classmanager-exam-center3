#!/usr/bin/env node
/*
 * Host agent upgrade package: `1.0.0` -> `2.0.0`, in two commands.
 *
 * What this replaces
 * ------------------
 * docs/HOST-AGENT-OWNER-EXECUTION.md walks an operator through eleven manual
 * steps: hash the installed file by hand, `grep` the format constant, `cp` the
 * new build, `chmod`, then run `--version` and `--preflight` by hand and read
 * their JSON by eye. Several of those steps are places where the wrong file
 * gets executed: `1.0.0` parses no arguments, so `--version` or `--dry-run` on
 * it is a full release run, not a check.
 *
 * This tool makes the same sequence deterministic and gated:
 *
 *   node upgrade-host-agent.mjs --check    # read-only readiness report
 *   node upgrade-host-agent.mjs --apply    # verify, back up, install, verify
 *
 * The single rule that makes it safe: **nothing is ever executed until its
 * sha256 equals the pinned `2.0.0` digest**, re-checked immediately before each
 * spawn. The installed build is only ever read (hashed) before the upgrade, so
 * a `1.0.0` (or an unknown) file on the host can never be started — not with
 * `--version`, not with `--dry-run`, not at all. After the install the same
 * digest gate applies to the file at the live path before `--version` and
 * `--preflight` are run.
 *
 * It runs ON the host, where the repository does not exist, so it imports node
 * builtins only. It does not re-implement the agent's own readiness checks: the
 * candidate build is executed with `--preflight` (read-only: no lock, no write,
 * no network) and its JSON report is what decides. This tool adds only what
 * cannot be delegated — the artifact digest, the build identity, containment of
 * the agent root, the lock, and the two environment values `2.0.0` has no
 * default for.
 *
 * What it never does: run an agent mode that can apply a release (`--dry-run`
 * takes the lock and publishes nothing, but it is still not this tool's call),
 * touch `incoming/`, write a state, take the lock, remove a lock, reach the
 * network, FTP, cron or the application root. `--check` writes nothing at all.
 *
 * Usage (on the host, as the account that owns the agent root):
 *
 *   # 1. upload the new build next to the old one — never over it
 *   #    /home/xdars/xdars-deploy-agent/apply-release-new.mjs
 *
 *   CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 \
 *     node upgrade-host-agent.mjs --check
 *
 *   CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 \
 *     node upgrade-host-agent.mjs --apply
 *
 * Exit codes: 0 ready/applied, 2 a stop condition (read `problems`), 1 the tool
 * itself could not run.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const UPGRADE_TOOL_VERSION = '1.0.0';

/**
 * The live program and the uploaded candidate, both in the agent root.
 *
 * The candidate keeps a `.mjs` extension on purpose: it has to be executable
 * read-only *before* it is installed (that is how the checks the agent already
 * owns are reused), and node refuses a file whose extension names no module
 * format.
 */
export const AGENT_FILE = 'apply-release.mjs';
export const CANDIDATE_FILE = 'apply-release-new.mjs';

/** The lock a release run holds while it works; this tool never takes it. */
export const LOCK_FILE = 'lock';
export const TAKEOVER_FILE = 'lock.takeover';

/**
 * The two builds this package knows by digest. The `1.0.0` value is the build
 * installed on the host today (commit `732a546`); the `2.0.0` value is the
 * program in this repository. `tests/host-agent-upgrade-package.test.js` fails
 * if the pinned `2.0.0` digest stops being the agent on `main`, so the constant
 * cannot drift away from the file it describes.
 */
export const AGENT_1_0_0_SHA256 = '64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4';
export const AGENT_2_0_0_SHA256 = 'fe368e4cb9427a829f2b1919d06e940f32d69344a1367839d945274d19b607b2';

/** The contract the installed build must report, checked on `--version`. */
export const AGENT_2_0_0_VERSION = '2.0.0';
export const AGENT_2_0_0_MANIFEST_FORMAT = 2;

/** `2.0.0` has no default for either value; the upgrade states both. */
export const PRODUCTION_ENVIRONMENT = 'production';
export const PRODUCTION_HEALTH_BASE_URL = 'https://exam.xdars.ir/api/v1';

/**
 * The only agent modes this tool is allowed to spawn. Both are answered before
 * `config()`, take no lock and write no file. An allowlist, not a denylist:
 * `--dry-run` takes the lock and `--help` is noise, and neither belongs here.
 */
export const READ_ONLY_MODES = ['--version', '--preflight'];

/** The agent's lock body: `<pid> <ISO timestamp>`, nothing else. */
const LOCK_BODY_RE = /^([1-9][0-9]*) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\n?$/;
const MAX_PID = 4_194_304;

const BUILD_BY_DIGEST = {
  [AGENT_1_0_0_SHA256]: '1.0.0',
  [AGENT_2_0_0_SHA256]: '2.0.0',
};

export const USAGE = `usage:
  node upgrade-host-agent.mjs --check    report whether this host is ready for 2.0.0; writes nothing
  node upgrade-host-agent.mjs --apply    run --check, then back up and install 2.0.0, then re-verify
  node upgrade-host-agent.mjs --help

Both modes need, in the environment:
  CMEC_ENV=production
  CMEC_HEALTH_BASE_URL=${PRODUCTION_HEALTH_BASE_URL}

Roots come from CMEC_APP_ROOT, CMEC_STAGING_ROOT and CMEC_AGENT_ROOT, with the
same defaults the agent uses. The new build must already be uploaded as
<agent root>/${CANDIDATE_FILE} — never over the live file.

The tool never runs an agent mode that can apply a release, never takes the
lock, never touches incoming/ and never writes a state. It refuses to start any
file whose sha256 is not the pinned 2.0.0 digest
(${AGENT_2_0_0_SHA256}).
`;

/* ------------------------------------------------------------- primitives */

/** The build a digest identifies, or `unknown` — the only identity this tool trusts. */
export function identifyBuild(sha256) {
  return BUILD_BY_DIGEST[String(sha256 || '').trim()] ?? 'unknown';
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

/** The three roots, from the environment, with the agent's own defaults. */
export function rootsFromEnv(env = process.env) {
  return {
    appRoot: env.CMEC_APP_ROOT || '/home/xdars/xdars',
    stagingRoot: env.CMEC_STAGING_ROOT || '/home/xdars/xdars-deploy',
    agentRoot: env.CMEC_AGENT_ROOT || '/home/xdars/xdars-deploy-agent',
  };
}

/**
 * Whether a release run is in progress, from the lock file's body only.
 *
 * The upgrade must not swap the program under a run that is mid-release, and it
 * must not be blocked forever by a lock a killed run left behind. `ESRCH` is the
 * one signal that the pid is gone; `EPERM` means the pid exists but belongs to
 * someone else, which is still a live process. Anything the strict body parser
 * does not accept is `unreadable`, and an unreadable lock is treated as held:
 * the safe answer is "do not install now".
 *
 * Returns 'free' | 'held' | 'dead' | 'unreadable'.
 */
export function lockState(contents, { kill = process.kill } = {}) {
  if (contents === null || contents === undefined) return 'free';
  const match = LOCK_BODY_RE.exec(String(contents));
  if (!match) return 'unreadable';
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return 'unreadable';
  try {
    kill(pid, 0);
    return 'held';
  } catch (error) {
    if (error && error.code === 'ESRCH') return 'dead';
    if (error && error.code === 'EPERM') return 'held';
    return 'unreadable';
  }
}

/**
 * The lock as the upgrade cares about it: `takeover` while another run is
 * claiming a stale lock, `free` when there is none, and otherwise the verdict
 * on its body. Read-only — this tool never creates, takes over or removes a lock.
 */
export function readLock(agentRoot) {
  const lockPath = path.join(agentRoot, LOCK_FILE);
  let takeover = false;
  try {
    takeover = fs.lstatSync(path.join(agentRoot, TAKEOVER_FILE)).isFile();
  } catch {
    takeover = false;
  }
  if (takeover) return { state: 'takeover', path: lockPath };
  let body = null;
  try {
    body = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return { state: 'free', path: lockPath };
  }
  return { state: lockState(body), path: lockPath };
}

/** The environment a delegated agent run sees: this tool's roots, never another's. */
export function childEnv({ environment, healthBaseUrl, roots, base = process.env }) {
  return {
    ...base,
    CMEC_ENV: environment,
    CMEC_HEALTH_BASE_URL: healthBaseUrl,
    CMEC_APP_ROOT: roots.appRoot,
    CMEC_STAGING_ROOT: roots.stagingRoot,
    CMEC_AGENT_ROOT: roots.agentRoot,
  };
}

/**
 * Runs one read-only agent mode on a file whose digest is already known.
 *
 * The digest is re-read immediately before the spawn: the identity check that
 * allowed the run and the bytes that run must be the same bytes. A mode outside
 * READ_ONLY_MODES throws instead of being mapped to a default, so a mistake in
 * this tool is a crash, never a release.
 */
export function runAgent(file, mode, options = {}) {
  if (!READ_ONLY_MODES.includes(mode)) {
    throw new Error(
      `refusing to run the agent with ${JSON.stringify(mode)}: this tool only runs ${READ_ONLY_MODES.join(' and ')}`,
    );
  }
  const { expectedSha256, env = process.env, nodeBin = process.execPath, spawn = spawnSync, timeoutMs = 60000 } = options;
  const actual = sha256File(file);
  if (actual !== expectedSha256) {
    throw new Error(
      `${file} is sha256 ${actual}, not the verified ${expectedSha256}; refusing to run it`,
    );
  }
  const run = spawn(nodeBin, [file, mode], { encoding: 'utf8', env, timeout: timeoutMs });
  return {
    mode,
    status: run.status,
    signal: run.signal ?? null,
    stdout: String(run.stdout ?? ''),
    stderr: String(run.stderr ?? ''),
    error: run.error ? run.error.message : null,
  };
}

/** The last JSON object a run printed, or null when it printed none. */
export function parseAgentJson(run) {
  const text = String(run.stdout || '').trim();
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split('\n').filter((line) => line.trim().startsWith('{'));
    for (const line of lines.reverse()) {
      try {
        return JSON.parse(line);
      } catch {
        // keep looking
      }
    }
    return null;
  }
}

/* --------------------------------------------------------------- the check */

/**
 * Read-only upgrade readiness. Never throws on host state and never writes.
 *
 * Returns
 * { ok, ready, at, tool, candidate, installed, alreadyUpgraded, roots,
 *   environment, healthBaseUrl, checks, problems }
 * where `problems` holds only blocking failures, each already naming the fix.
 */
export function upgradeReport(options = {}) {
  const defaults = rootsFromEnv();
  const appRoot = options.appRoot ?? defaults.appRoot;
  const stagingRoot = options.stagingRoot ?? defaults.stagingRoot;
  const agentRoot = options.agentRoot ?? defaults.agentRoot;
  const candidateFile = options.candidateFile ?? path.join(agentRoot, CANDIDATE_FILE);
  const installedFile = options.installedFile ?? path.join(agentRoot, AGENT_FILE);
  const expectedSha256 = options.expectedSha256 ?? AGENT_2_0_0_SHA256;
  const environment = String(options.environment ?? process.env.CMEC_ENV ?? '').trim().toLowerCase();
  const healthBaseUrl = String(options.healthBaseUrl ?? process.env.CMEC_HEALTH_BASE_URL ?? '').trim();
  const now = options.now ?? Date.now();
  const roots = { appRoot, stagingRoot, agentRoot };

  const checks = [];
  const problems = [];
  const add = (id, ok, detail, blocking = true) => {
    checks.push({ id, ok, detail });
    if (!ok && blocking) problems.push(`${id}: ${detail}`);
  };

  /* 1. the agent root exists and the candidate sits in it */
  let agentRootOk = false;
  try {
    agentRootOk = fs.statSync(agentRoot).isDirectory();
  } catch {
    agentRootOk = false;
  }
  add(
    'agent-root',
    agentRootOk,
    agentRootOk
      ? `${agentRoot} exists`
      : `${agentRoot} is not a directory; point CMEC_AGENT_ROOT at the directory that holds ${AGENT_FILE}`,
  );

  let candidateSha256 = null;
  let candidateBytes = null;
  let candidateStat = null;
  try {
    candidateStat = fs.lstatSync(candidateFile);
  } catch {
    candidateStat = null;
  }
  if (!candidateStat) {
    add(
      'candidate-file',
      false,
      `${candidateFile} is missing; upload the 2.0.0 build from main as ${CANDIDATE_FILE} (never over ${AGENT_FILE})`,
    );
  } else if (candidateStat.isSymbolicLink()) {
    add('candidate-file', false, `${candidateFile} is a symbolic link; upload a regular file instead`);
  } else if (!candidateStat.isFile()) {
    add('candidate-file', false, `${candidateFile} is not a regular file`);
  } else {
    try {
      candidateBytes = fs.readFileSync(candidateFile);
      candidateSha256 = sha256Buffer(candidateBytes);
      add('candidate-file', true, `${candidateFile} is a regular file`);
    } catch (error) {
      add('candidate-file', false, `${candidateFile} could not be read: ${error.message}`);
    }
  }

  /* 2. the candidate is the pinned 2.0.0 build — the gate everything else hangs on */
  const candidateBuild = candidateSha256 ? identifyBuild(candidateSha256) : null;
  const candidateIsPinned = candidateSha256 !== null && candidateSha256 === expectedSha256;
  add(
    'candidate-digest',
    candidateIsPinned,
    candidateSha256 === null
      ? 'the candidate could not be hashed, so it cannot be installed'
      : candidateIsPinned
        ? `${candidateFile} is sha256 ${candidateSha256} (2.0.0)`
        : `${candidateFile} is sha256 ${candidateSha256} (${candidateBuild}), not the pinned 2.0.0 digest ${expectedSha256}; re-upload the build from the commit you mean to install`,
  );

  /* 3. what is installed now — read, hashed, never executed */
  let installedSha256 = null;
  let installedBytes = null;
  let installedMode = null;
  let installedIsLink = false;
  try {
    const stat = fs.lstatSync(installedFile);
    installedIsLink = stat.isSymbolicLink();
    if (!installedIsLink && stat.isFile()) {
      installedMode = stat.mode & 0o777;
      installedBytes = fs.readFileSync(installedFile);
      installedSha256 = sha256Buffer(installedBytes);
    }
  } catch {
    installedSha256 = null;
  }
  const installedBuild = installedSha256 ? identifyBuild(installedSha256) : null;
  const alreadyUpgraded = installedSha256 === expectedSha256;
  if (installedIsLink) {
    add(
      'installed-build',
      false,
      `${installedFile} is a symbolic link; the agent must be a regular file — replace it by hand from a named commit before upgrading`,
    );
  } else if (installedSha256 === null) {
    add('installed-build', true, `no ${AGENT_FILE} installed yet; the candidate becomes the first one`, false);
  } else if (alreadyUpgraded) {
    add('installed-build', true, `${installedFile} is already sha256 ${installedSha256} (2.0.0)`);
  } else if (installedBuild === '1.0.0') {
    add('installed-build', true, `${installedFile} is sha256 ${installedSha256} (1.0.0, the build being replaced)`, false);
  } else {
    add(
      'installed-build',
      false,
      `${installedFile} is sha256 ${installedSha256}, which is neither 1.0.0 nor 2.0.0; it is backed up byte for byte and never executed`,
      false,
    );
  }

  /* 4. the agent must stay outside the FTP chroot — the key and lock live there */
  const real = (target) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  const inside = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const realAgent = real(agentRoot);
  const realStaging = real(stagingRoot);
  const containmentProblem = inside(realStaging, realAgent)
    ? `the agent root ${realAgent} is inside the FTP staging root ${realStaging}; the FTP account could rewrite the program and read the state key`
    : inside(realAgent, realStaging)
      ? `the FTP staging root ${realStaging} is inside the agent root ${realAgent}; the upload area must stay a separate directory`
      : null;
  add(
    'containment',
    containmentProblem === null,
    containmentProblem ?? `the agent root ${realAgent} is outside the FTP staging root ${realStaging}`,
  );

  /* 5. no release run may be mid-flight while the program is swapped */
  const lock = readLock(agentRoot);
  if (lock.state === 'takeover') {
    add('lock', false, `another run is taking over ${lock.path} right now; wait until it finishes, then re-run`);
  } else if (lock.state === 'free') {
    add('lock', true, 'no lock is held');
  } else if (lock.state === 'held') {
    add('lock', false, `a release run holds ${lock.path}; confirm with pgrep -af ${AGENT_FILE} and re-run when it is quiet`);
  } else if (lock.state === 'dead') {
    add('lock', true, `${lock.path} belongs to a pid that is gone; the next agent run takes it over, so installing is safe`, false);
  } else {
    add(
      'lock',
      false,
      `${lock.path} could not be read as "<pid> <ISO timestamp>"; do not guess — run pgrep -af ${AGENT_FILE} and clear it by hand only when that prints nothing (checklist §5)`,
    );
  }

  /* 6. the two values 2.0.0 has no default for, stated exactly */
  const environmentOk = environment === PRODUCTION_ENVIRONMENT;
  add(
    'environment',
    environmentOk,
    environmentOk
      ? `CMEC_ENV=${environment}`
      : `CMEC_ENV is ${environment ? JSON.stringify(environment) : 'not set'}; 2.0.0 has no default — set CMEC_ENV=${PRODUCTION_ENVIRONMENT}`,
  );

  const healthOk = healthBaseUrl === PRODUCTION_HEALTH_BASE_URL;
  add(
    'health-url',
    healthOk,
    healthOk
      ? `CMEC_HEALTH_BASE_URL=${healthBaseUrl}`
      : `CMEC_HEALTH_BASE_URL is ${healthBaseUrl ? JSON.stringify(healthBaseUrl) : 'not set'}; 2.0.0 has no default — set CMEC_HEALTH_BASE_URL=${PRODUCTION_HEALTH_BASE_URL}`,
  );

  /* 7. the candidate's own readiness, from the candidate itself */
  const env = childEnv({ environment, healthBaseUrl, roots });
  const spawnOptions = { expectedSha256: expectedSha256, env, spawn: options.spawn, nodeBin: options.nodeBin, timeoutMs: options.timeoutMs };
  let identity = null;
  let preflight = null;
  // Nothing is executed until every check that can be answered without running
  // the candidate has passed. An advisory failure (`installed-build`) is not a
  // reason to withhold the check; a blocking one is.
  const staticOk = checks.every((check) => check.ok || check.id === 'installed-build');
  if (candidateIsPinned && staticOk) {
    try {
      const version = runAgent(candidateFile, '--version', spawnOptions);
      identity = version.status === 0 ? parseAgentJson(version) : null;
      const versionOk =
        identity !== null &&
        identity.version === AGENT_2_0_0_VERSION &&
        identity.manifestFormat === AGENT_2_0_0_MANIFEST_FORMAT;
      add(
        'candidate-version',
        versionOk,
        versionOk
          ? `the candidate reports version ${identity.version}, manifest format ${identity.manifestFormat}`
          : `the candidate did not report version ${AGENT_2_0_0_VERSION} with manifest format ${AGENT_2_0_0_MANIFEST_FORMAT} (exit ${version.status}${version.error ? `, ${version.error}` : ''}${version.stderr.trim() ? `: ${version.stderr.trim().split('\n')[0]}` : ''}); it is not the build this package expects`,
      );
    } catch (error) {
      add('candidate-version', false, `the candidate could not be run read-only: ${error.message}`);
    }

    if (checks.every((check) => check.ok || check.id === 'installed-build')) {
      try {
        const run = runAgent(candidateFile, '--preflight', spawnOptions);
        preflight = parseAgentJson(run);
        const preflightOk = run.status === 0 && preflight !== null && preflight.ok === true;
        const detail = preflightOk
          ? `the candidate's own preflight passed: ${preflight.checks.filter((check) => check.ok).length} checks`
          : `the candidate's own preflight failed (exit ${run.status})${preflight && Array.isArray(preflight.problems) && preflight.problems.length ? `: ${preflight.problems.join('; ')}` : run.stderr.trim() ? `: ${run.stderr.trim().split('\n')[0]}` : ''}`;
        add('candidate-preflight', preflightOk, detail);
      } catch (error) {
        add('candidate-preflight', false, `the candidate's preflight could not be run: ${error.message}`);
      }
    } else {
      add(
        'candidate-preflight',
        false,
        'skipped: an earlier check failed, so the candidate was not executed at all — fix the checks above and re-run',
        false,
      );
    }
  } else {
    const reason = candidateIsPinned
      ? 'skipped: an earlier check failed, so the candidate was not executed at all — fix the checks above and re-run'
      : 'skipped: the candidate digest is not the pinned 2.0.0 digest, so it is never executed';
    add('candidate-version', false, reason, false);
    add('candidate-preflight', false, reason, false);
  }

  return {
    ok: problems.length === 0,
    ready: problems.length === 0,
    at: new Date(now).toISOString(),
    tool: { name: 'cmec-host-agent-upgrade', version: UPGRADE_TOOL_VERSION },
    candidate: { file: candidateFile, sha256: candidateSha256, build: candidateBuild },
    installed: { file: installedFile, sha256: installedSha256, build: installedBuild, mode: installedMode },
    alreadyUpgraded,
    roots,
    environment: environment || null,
    healthBaseUrl: healthBaseUrl || null,
    checks,
    problems,
  };
}

/* --------------------------------------------------------------- the apply */

/** `20261214T182233123Z` — a filename-safe instant, so two runs never collide. */
function stamp(now) {
  return new Date(now).toISOString().replace(/[-:.]/g, '');
}

function restoreInstalled({ installedFile, backupFile, previousMode }) {
  if (!backupFile) {
    fs.rmSync(installedFile, { force: true });
    return 'removed';
  }
  const restored = `${installedFile}.restore-${process.pid}`;
  fs.writeFileSync(restored, fs.readFileSync(backupFile), { mode: previousMode ?? 0o700, flag: 'wx' });
  fs.renameSync(restored, installedFile);
  fs.chmodSync(installedFile, previousMode ?? 0o700);
  return 'restored';
}

/**
 * Checks, backs up, installs and re-verifies — in that order, stopping at the
 * first failure.
 *
 * Nothing is written until `upgradeReport` returns ready. The backup is written
 * and its digest compared before the live file is touched, the install is a
 * `rename` (never a partial write over a running program), and the installed
 * bytes are hashed again before `--version` runs on them. If the bytes do not
 * verify, the backup is put back — a build that does not match its digest is
 * never left in place. A failing `--preflight` does not roll back: the bytes are
 * the verified build, the problem is the host's configuration, and `1.0.0` would
 * be a worse thing to run.
 *
 * Returns { ok, applied, ready, restored, alreadyInstalled, backup, installed,
 *   identity, report, problems }.
 */
export function applyUpgrade(options = {}) {
  const report = upgradeReport(options);
  const result = {
    ok: false,
    applied: false,
    ready: report.ready,
    restored: false,
    alreadyInstalled: false,
    backup: null,
    installed: null,
    identity: null,
    report,
    problems: [...report.problems],
  };
  if (!report.ok) return result;

  const candidateFile = report.candidate.file;
  const installedFile = report.installed.file;
  if (report.alreadyUpgraded) {
    return { ...result, ok: true, alreadyInstalled: true, problems: [] };
  }

  const expectedSha256 = options.expectedSha256 ?? AGENT_2_0_0_SHA256;
  const now = options.now ?? Date.now();

  /* The bytes that were hashed and the bytes that are installed must be one read. */
  let bytes;
  try {
    bytes = fs.readFileSync(candidateFile);
  } catch (error) {
    result.problems.push(`candidate-file: ${candidateFile} could not be read again: ${error.message}`);
    return result;
  }
  if (sha256Buffer(bytes) !== expectedSha256) {
    result.problems.push(
      `candidate-digest: ${candidateFile} changed between the check and the install; re-run --check`,
    );
    return result;
  }

  /* A cron run may have started while the checks were running: re-read the lock. */
  const lock = readLock(report.roots.agentRoot);
  if (lock.state === 'held' || lock.state === 'takeover' || lock.state === 'unreadable') {
    result.problems.push(
      `lock: ${lock.path} is ${lock.state === 'held' ? 'held by a release run' : lock.state === 'takeover' ? 'being taken over by another run' : 'not readable as a lock body'}; nothing was installed — re-run when pgrep -af ${AGENT_FILE} prints nothing`,
    );
    return result;
  }

  /* The rollback artifact: a byte-identical copy of whatever is there now. */
  let previousMode = null;
  let backupFile = null;
  if (report.installed.sha256 !== null) {
    previousMode = report.installed.mode;
    backupFile = `${installedFile}.backup-${stamp(now)}`;
    try {
      fs.writeFileSync(backupFile, fs.readFileSync(installedFile), { mode: 0o600, flag: 'wx' });
      const backupSha = sha256File(backupFile);
      if (backupSha !== report.installed.sha256) {
        result.problems.push(
          `backup: ${backupFile} is sha256 ${backupSha}, not the installed ${report.installed.sha256}; nothing was installed`,
        );
        return result;
      }
    } catch (error) {
      result.problems.push(`backup: ${backupFile} could not be written: ${error.message}; nothing was installed`);
      return result;
    }
    result.backup = backupFile;
  }

  /* Install: write beside the target, then rename over it, then verify. */
  const staged = `${installedFile}.install-${process.pid}`;
  try {
    fs.writeFileSync(staged, bytes, { mode: 0o700, flag: 'wx' });
    fs.renameSync(staged, installedFile);
    fs.chmodSync(installedFile, 0o700);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    result.problems.push(`install: ${installedFile} could not be replaced: ${error.message}`);
    if (backupFile) {
      result.restored = restoreInstalled({ installedFile, backupFile, previousMode }) === 'restored';
    }
    return result;
  }

  let installedSha;
  try {
    installedSha = sha256File(installedFile);
  } catch (error) {
    installedSha = null;
    result.problems.push(`install: ${installedFile} could not be re-read: ${error.message}`);
  }
  if (installedSha !== expectedSha256) {
    if (installedSha !== null) {
      result.problems.push(
        `install: ${installedFile} is sha256 ${installedSha} after the install, not the verified ${expectedSha256}`,
      );
    }
    const outcome = restoreInstalled({ installedFile, backupFile, previousMode });
    result.restored = outcome === 'restored';
    result.problems.push(
      outcome === 'restored'
        ? `the previous build was put back from ${backupFile}; nothing changed`
        : 'no previous build existed, so the unverified file was removed; nothing changed',
    );
    return result;
  }
  result.applied = true;
  result.installed = { file: installedFile, sha256: installedSha, build: identifyBuild(installedSha) };

  /* The installed file is now the verified build; ask it what it is. */
  const env = childEnv({ environment: report.environment, healthBaseUrl: report.healthBaseUrl, roots: report.roots });
  const spawnOptions = {
    expectedSha256,
    env,
    spawn: options.spawn,
    nodeBin: options.nodeBin,
    timeoutMs: options.timeoutMs,
  };
  try {
    const version = runAgent(installedFile, '--version', spawnOptions);
    const identity = version.status === 0 ? parseAgentJson(version) : null;
    const versionOk =
      identity !== null &&
      identity.version === AGENT_2_0_0_VERSION &&
      identity.manifestFormat === AGENT_2_0_0_MANIFEST_FORMAT;
    if (!versionOk) {
      result.applied = false;
      result.problems.push(
        `version: the installed build reported ${identity ? JSON.stringify(identity) : `exit ${version.status}`}, not version ${AGENT_2_0_0_VERSION} with manifest format ${AGENT_2_0_0_MANIFEST_FORMAT}`,
      );
      const outcome = restoreInstalled({ installedFile, backupFile, previousMode });
      result.restored = outcome === 'restored';
      result.problems.push(
        outcome === 'restored'
          ? `the previous build was put back from ${backupFile}; nothing changed`
          : 'no previous build existed, so the file was removed; nothing changed',
      );
      return result;
    }
    result.identity = identity;
  } catch (error) {
    result.applied = false;
    result.problems.push(`version: the installed build could not be run read-only: ${error.message}`);
    const outcome = restoreInstalled({ installedFile, backupFile, previousMode });
    result.restored = outcome === 'restored';
    return result;
  }

  /* Configuration, not bytes: a failing preflight keeps the verified build. */
  try {
    const run = runAgent(installedFile, '--preflight', spawnOptions);
    const preflight = parseAgentJson(run);
    result.ready = run.status === 0 && preflight !== null && preflight.ok === true;
    result.preflight = preflight;
    if (!result.ready) {
      const detail =
        preflight && Array.isArray(preflight.problems) && preflight.problems.length
          ? preflight.problems
          : [`the installed build's preflight exited ${run.status}${run.stderr.trim() ? `: ${run.stderr.trim().split('\n')[0]}` : ''}`];
      result.problems.push(
        `preflight: the verified 2.0.0 build is installed but this host is not ready — ${detail.join('; ')}`,
      );
    }
  } catch (error) {
    result.ready = false;
    result.problems.push(`preflight: the installed build could not be run read-only: ${error.message}`);
  }

  result.ok = result.applied && result.ready;
  return result;
}

/* ------------------------------------------------------------------- the CLI */

/** `--check` (default), `--apply` or `--help`. An unknown argument is an error, never a default. */
export function parseUpgradeArguments(argv = []) {
  const errors = [];
  let mode = null;
  let help = false;
  for (const argument of argv) {
    if (argument === '--help' || argument === '-h') help = true;
    else if (argument === '--check' || argument === '--apply') {
      if (mode && mode !== argument) errors.push(`only one mode may be given at a time (${mode} and ${argument})`);
      mode = argument;
    } else errors.push(`unknown argument ${JSON.stringify(argument)}`);
  }
  if (errors.length > 0) return { ok: false, mode: null, help: false, errors };
  if (help) return { ok: true, mode: null, help: true, errors: [] };
  return { ok: true, mode: mode ?? '--check', help: false, errors: [] };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseUpgradeArguments(argv);
  if (!args.ok) {
    process.stderr.write(`upgrade: ${args.errors.join('; ')}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.mode === '--apply') {
    const result = applyUpgrade();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 2;
  }
  const report = upgradeReport();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 2;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    process.exit(main());
  } catch (error) {
    process.stderr.write(`upgrade: ${error && error.stack ? error.stack : String(error)}\n`);
    process.exit(1);
  }
}
