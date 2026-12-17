#!/usr/bin/env node
/*
 * Host agent upgrade package: `2.1.0` -> `2.2.0`, in two commands.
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
 * sha256 equals the pinned `2.2.0` digest, and the bytes that are executed are
 * the bytes that were hashed.** A path is not a stable identity — between
 * `hash(path)` and `spawn(node, [path])` the file can be replaced — so the
 * candidate path and the installed path are never the executed path. Each run
 * reads the file once through a descriptor (`O_NOFOLLOW`, regular file only),
 * takes the digest from those bytes, writes them to a private, exclusive file
 * inside the agent root (mode `0700` directory, mode `0500` program), and then
 * executes that copy **by descriptor**: the child is started as
 * `node --preserve-symlinks-main /proc/self/fd/3` with descriptor 3 inherited, so
 * the program it loads is the inode this tool hashed, never the name that held
 * it. Replacing the staged name — a rename, a hard link, a symlink — cannot
 * change what runs: the child either reads the pinned inode or refuses to start.
 * A `1.0.0` (or an unknown) file on the host can never be started — not with
 * `--version`, not with `--dry-run`, not at all. After the install the same gate
 * applies to the installed bytes before `--version` and `--preflight` run.
 *
 * What is protected, and what is not
 * ----------------------------------
 * Protected, and covered by tests that attack the file: a candidate, an
 * installed build or a staged copy whose *name* is replaced after the digest was
 * taken never contributes a byte to the executed program; a symbolic link at any
 * of those paths is refused rather than followed (`O_NOFOLLOW` → `ELOOP`); a
 * program whose digest differs from the pin is never started.
 *
 * Not protected: a process running as the same Unix account that rewrites the
 * staged inode *in place* — it owns the file, so it can lift mode `0500`, write,
 * and put the mode back. Pure Node cannot prevent that: `execveat` on a
 * descriptor is not reachable from Node, and an in-memory copy cannot be
 * `execve`d. So the tool does the next best thing — it re-reads the descriptor
 * after the child exits and, when the bytes are no longer the verified ones,
 * discards the run and refuses to use anything it printed. The upgrade fails
 * closed rather than trusting a compromised run. That attacker is outside this
 * tool's threat model in any case: the same account can rewrite
 * `apply-release.mjs` or this tool itself, which no gate here can stop. The
 * upgrade tool is safe to operate under that model — the maintenance window, the
 * digest gate and the descriptor pin all hold — and no stronger claim is made.
 *
 * It runs ON the host, where the repository does not exist, so it imports node
 * builtins only. It does not re-implement the agent's own readiness checks: the
 * candidate build is executed with `--preflight` (read-only: no lock, no write,
 * no network) and its JSON report is what decides. This tool adds only what
 * cannot be delegated — the artifact digest, the build identity, containment of
 * the agent root, the lock, and the two environment values `2.2.0` has no
 * default for.
 *
 * What it never does: run an agent mode that can apply a release (`--dry-run`
 * takes the lock and publishes nothing, but it is still not this tool's call),
 * touch `incoming/`, write a state, take the lock, remove a lock, reach the
 * network, FTP, cron or the application root. `--check` writes nothing at all.
 *
 * The cron/install race, and why `--apply` needs a maintenance window
 * -------------------------------------------------------------------
 * `1.0.0` takes its lock with a protocol of its own, and nothing outside the
 * agent can claim that lock atomically. Reading the lock twice does not close
 * the gap: a cron tick can take it in the instant between the second read and
 * the `rename`, and the program would then be swapped under a live release.
 * Taking the lock ourselves is not an option — that is exactly the protection
 * this upgrade must not touch, and a lock body written by this tool would make
 * a real run refuse to start.
 *
 * So coordination fails closed instead of pretending: `--apply` refuses unless
 * the owner declares an explicit maintenance window
 * (`CMEC_UPGRADE_MAINTENANCE_WINDOW=1`, cron stopped) *and* the tool can verify
 * a no-process condition by reading the process table (`/proc`) right before it
 * writes anything. The window is the guarantee; the scan is what proves the
 * window is real at that instant. `--check` stays read-only and reports the
 * same facts, so the owner can see the requirement before the window opens.
 *
 * A lock that cannot be read is not a free lock: only `ENOENT` means "no lock
 * exists". `EACCES`, `EPERM`, `EIO` and every other read failure make the lock
 * unreadable, and an unreadable lock blocks the install. Likewise, an installed
 * build that is neither pinned digest is not replaced: the file is left byte for
 * byte as it is and the owner has to identify it first.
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
 * The builds this package knows by digest. `1.0.0` is the original pipeline
 * agent (commit `732a546`); `2.0.0` is the provenance-aware predecessor and
 * `2.1.0` is the probe-and-recovery build currently installed on this host.
 * `2.2.0` is the candidate in this repository, which removes GNU tar's gzip
 * child-process dependency. All older builds stay pinned: the tool refuses to
 * replace a build it cannot identify, and the installed `2.1.0` must remain
 * upgradable. `tests/host-agent-upgrade-package.test.js` fails if the
 * pinned `2.2.0` digest stops being the agent on `main`, so the constant cannot
 * drift away from the file it describes.
 */
export const AGENT_1_0_0_SHA256 = '64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4';
export const AGENT_2_0_0_SHA256 = 'fe368e4cb9427a829f2b1919d06e940f32d69344a1367839d945274d19b607b2';
export const AGENT_2_1_0_SHA256 = '02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b';
export const AGENT_2_2_0_SHA256 = 'edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7';

/** The contract the installed build must report, checked on `--version`. */
export const AGENT_2_2_0_VERSION = '2.2.0';
export const AGENT_2_2_0_MANIFEST_FORMAT = 2;

/** `2.2.0` has no default for either value; the upgrade states both. */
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

/**
 * The owner's declaration that cron is stopped. Nothing else opens the install
 * window: a process scan alone cannot, because a tick may start right after it.
 */
export const MAINTENANCE_WINDOW_ENV = 'CMEC_UPGRADE_MAINTENANCE_WINDOW';
export const MAINTENANCE_WINDOW_VALUE = '1';

/** Where the process table lives on the host; the no-process scan reads it. */
export const PROC_ROOT = '/proc';

const BUILD_BY_DIGEST = {
  [AGENT_1_0_0_SHA256]: '1.0.0',
  [AGENT_2_0_0_SHA256]: '2.0.0',
  [AGENT_2_1_0_SHA256]: '2.1.0',
  [AGENT_2_2_0_SHA256]: '2.2.0',
};

export const USAGE = `usage:
  node upgrade-host-agent.mjs --check    report whether this host is ready for 2.2.0; changes no host state
  node upgrade-host-agent.mjs --apply    run --check, then back up and install 2.2.0, then re-verify
  node upgrade-host-agent.mjs --help

Both modes need, in the environment:
  CMEC_ENV=production
  CMEC_HEALTH_BASE_URL=${PRODUCTION_HEALTH_BASE_URL}

--apply also needs an explicit maintenance window: stop cron and set
  ${MAINTENANCE_WINDOW_ENV}=${MAINTENANCE_WINDOW_VALUE}
The window is the guarantee — a cron tick can take the agent's lock in the
instant between any check and the install, and this tool must not take that lock
itself. Before it writes anything, --apply also verifies that no process is
running the agent, by reading the process table; when it cannot verify that, it
refuses and changes nothing.

Roots come from CMEC_APP_ROOT, CMEC_STAGING_ROOT and CMEC_AGENT_ROOT, with the
same defaults the agent uses. The new build must already be uploaded as
<agent root>/${CANDIDATE_FILE} — never over the live file.

The tool never runs an agent mode that can apply a release, never takes the
lock, never touches incoming/ and never writes a state. It refuses to start any
file whose sha256 is not the pinned 2.2.0 digest
(${AGENT_2_2_0_SHA256}).
`;

/* ------------------------------------------------------------- primitives */

/**
 * The build a digest identifies, or `unknown` — the only identity this tool
 * trusts. `knownBuilds` defaults to the pinned production builds and exists only so
 * the test suite can stand in for the shipped `1.0.0` bytes, which are not in
 * this repository; the CLI never passes it.
 */
export function identifyBuild(sha256, knownBuilds = BUILD_BY_DIGEST) {
  return knownBuilds[String(sha256 || '').trim()] ?? 'unknown';
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file, fsModule = fs) {
  return sha256Buffer(fsModule.readFileSync(file));
}

/**
 * Whether a filesystem error means "this path is not there".
 *
 * Only `ENOENT` says that. Everything else — `EACCES`, `EPERM`, `EIO`,
 * `ELOOP`, `EISDIR` — says something is there that this process cannot read,
 * and the caller must fail closed rather than assume the path is free.
 */
export function isMissingPathError(error) {
  return Boolean(error) && error.code === 'ENOENT';
}

/** `EACCES: permission denied` — a filesystem error as one short phrase. */
function describeFsError(error) {
  if (!error) return 'unknown error';
  return error.code ? `${error.code}: ${error.message}` : String(error.message ?? error);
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
 *
 * The one distinction that matters here: `ENOENT` means no lock exists, and
 * nothing else does. A lock the process cannot read is not a free lock — it may
 * be a live run's lock with permissions this account lost, or a broken disk —
 * so every other error returns `unreadable`, which blocks the install.
 *
 * Returns `{ state, path, io, reason }`: `io` separates "the filesystem refused
 * to read it" from "the bytes are not a lock body", because the fix differs.
 */
export function readLock(agentRoot, { fsModule = fs } = {}) {
  const lockPath = path.join(agentRoot, LOCK_FILE);
  const takeoverPath = path.join(agentRoot, TAKEOVER_FILE);

  let takeover = false;
  try {
    takeover = fsModule.lstatSync(takeoverPath).isFile();
  } catch (error) {
    if (!isMissingPathError(error)) {
      return {
        state: 'unreadable',
        path: lockPath,
        io: true,
        reason: `${takeoverPath} could not be inspected (${describeFsError(error)}), so it is unknown whether another run is taking the lock over`,
      };
    }
    takeover = false;
  }
  if (takeover) return { state: 'takeover', path: lockPath, io: false, reason: null };

  let body;
  try {
    body = fsModule.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (isMissingPathError(error)) return { state: 'free', path: lockPath, io: false, reason: null };
    return {
      state: 'unreadable',
      path: lockPath,
      io: true,
      reason: `${lockPath} could not be read (${describeFsError(error)}); an unreadable lock is treated as held`,
    };
  }

  const verdict = lockState(body);
  return {
    state: verdict,
    path: lockPath,
    io: false,
    reason: verdict === 'unreadable' ? `${lockPath} does not hold a "<pid> <ISO timestamp>" lock body` : null,
  };
}

/**
 * Every process that is running the agent program, from the process table.
 *
 * This is the "verifiable no-process condition" `--apply` needs: an argument of
 * a live process resolves to the installed file (or the uploaded candidate),
 * either as an absolute path or relative to that process's own working
 * directory. A relative argument with no directory part that names the program
 * counts too — a false positive only blocks the upgrade, which is the safe way
 * to be wrong.
 *
 * Returns `{ scanned, reason, processes: [{ pid, argv }] }`. `scanned: false`
 * means the table could not be read at all, and the caller must fail closed.
 */
export function scanAgentProcesses({
  agentRoot,
  installedFile,
  candidateFile,
  fsModule = fs,
  procRoot = PROC_ROOT,
  selfPid = process.pid,
} = {}) {
  const targets = new Set(
    [
      installedFile ?? path.join(agentRoot, AGENT_FILE),
      candidateFile ?? path.join(agentRoot, CANDIDATE_FILE),
    ].map((file) => path.resolve(file)),
  );
  const targetNames = new Set([...targets].map((file) => path.basename(file)));

  let entries;
  try {
    entries = fsModule.readdirSync(procRoot);
  } catch (error) {
    return {
      scanned: false,
      reason: `${procRoot} could not be read (${describeFsError(error)}), so a no-process condition cannot be verified`,
      processes: [],
    };
  }

  const processes = [];
  for (const entry of entries) {
    if (!/^[1-9][0-9]*$/.test(String(entry))) continue;
    const pid = Number(entry);
    if (pid === selfPid) continue;
    const dir = path.join(procRoot, String(entry));

    let argv;
    try {
      argv = fsModule.readFileSync(path.join(dir, 'cmdline'), 'utf8').split('\0').filter((arg) => arg !== '');
    } catch {
      // The process exited, or its command line belongs to another account — and
      // an account that cannot read the command line cannot run a 0700 agent.
      continue;
    }
    if (argv.length === 0) continue;

    let cwd = null;
    try {
      cwd = fsModule.readlinkSync(path.join(dir, 'cwd'));
    } catch {
      cwd = null;
    }

    const runsAgent = argv.some((arg) => {
      if (targets.has(path.resolve(arg))) return true;
      if (cwd !== null && targets.has(path.resolve(cwd, arg))) return true;
      return !path.isAbsolute(arg) && !arg.includes('/') && targetNames.has(arg);
    });
    if (runsAgent) processes.push({ pid, argv });
  }

  return { scanned: true, reason: null, processes };
}

/**
 * Whether this host is quiet enough for the swap, and why not when it is not.
 *
 * The maintenance window is the guarantee and the process scan is the proof of
 * the moment; neither replaces the other. A running agent is a blocking stop in
 * both modes. Without the declared window, `--check` still reports (read-only,
 * so the owner can look before the window) but `--apply` refuses, because the
 * gap between a check and a `rename` is exactly what a cron tick walks through.
 */
export function evaluateCoordination({
  agentRoot,
  fsModule = fs,
  processScan = null,
  maintenanceWindow = false,
  requireWindow = false,
  installedFile,
  candidateFile,
} = {}) {
  const scan = processScan
    ? processScan()
    : scanAgentProcesses({ agentRoot, fsModule, installedFile, candidateFile });
  const processes = Array.isArray(scan.processes) ? scan.processes : [];
  const blocking = (detail) => ({ ok: false, blocking: true, detail, scan });
  const advisory = (detail) => ({ ok: true, blocking: false, detail, scan });

  if (processes.length > 0) {
    return blocking(
      `pid ${processes.map((process) => process.pid).join(', ')} is running ${AGENT_FILE} right now; stop cron, wait for the run to finish and re-run — the program is never swapped under a live release`,
    );
  }
  if (!scan.scanned) {
    return requireWindow
      ? blocking(
          `${scan.reason ?? 'the process table could not be read'}; --apply needs a verifiable no-process condition and will not install without one`,
        )
      : advisory(`${scan.reason ?? 'the process table could not be read'}; --apply will refuse until it can be verified`);
  }
  if (!maintenanceWindow) {
    return requireWindow
      ? blocking(
          `no maintenance window is declared; a cron tick can take the agent's lock between this check and the install, and this tool must not take that lock itself — stop cron and re-run with ${MAINTENANCE_WINDOW_ENV}=${MAINTENANCE_WINDOW_VALUE}`,
        )
      : advisory(
          `no process is running ${AGENT_FILE}, but no maintenance window is declared either; --apply will refuse until cron is stopped and ${MAINTENANCE_WINDOW_ENV}=${MAINTENANCE_WINDOW_VALUE} is set`,
        );
  }
  return {
    ok: true,
    blocking: false,
    detail: `maintenance window declared (${MAINTENANCE_WINDOW_ENV}=${MAINTENANCE_WINDOW_VALUE}) and no process is running ${AGENT_FILE}`,
    scan,
  };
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

/** The staging directory each delegated run executes from; removed when it ends. */
export const STAGING_PREFIX = '.upgrade-verified-';
const STAGED_PROGRAM = 'verified.mjs';

/**
 * The descriptor the child receives the staged program on.
 *
 * The program is executed as `/proc/self/fd/3`, so the kernel hands the child
 * the exact inode this tool verified: the path name is never the identity.
 * `--preserve-symlinks-main` keeps node from resolving that magic link back to a
 * name and reopening it, which is what would reintroduce the race.
 */
export const VERIFIED_PROGRAM_FD = 3;
export const VERIFIED_PROGRAM_PATH = `/proc/self/fd/${VERIFIED_PROGRAM_FD}`;
/** Linux's per-process descriptor directory; the descriptor pin needs it. */
export const PROC_FD_DIR = '/proc/self/fd';

/**
 * Opens a path that must be a regular file, never a symbolic link.
 *
 * `O_NOFOLLOW` is what makes this authoritative rather than a `lstat` guess: the
 * kernel refuses the open itself (`ELOOP`) when the final component is a link,
 * so there is no window in which a link could be swapped in after a check.
 */
function openRegularFile(file, flags, mode, fsModule) {
  try {
    return fsModule.openSync(file, flags, mode);
  } catch (error) {
    if (error && error.code === 'ELOOP') {
      throw new Error(
        `${file} is a symbolic link; the agent must be a regular file — replace it by hand from a named commit`,
      );
    }
    throw error;
  }
}

/**
 * The bytes of `file`, but only when they are the expected digest.
 *
 * The digest is taken from the buffer that was read through one descriptor, not
 * from a second look at the path: what is hashed here is exactly what the caller
 * receives, so the caller can execute it without asking the filesystem again.
 * A symlink, a directory, a device or a mismatched digest all throw.
 */
export function readVerifiedProgram(file, expectedSha256, fsModule = fs) {
  const fd = openRegularFile(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, 0, fsModule);
  try {
    const stat = fsModule.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`${file} is not a regular file; refusing to run it`);
    }
    const bytes = fsModule.readFileSync(fd);
    const digest = sha256Buffer(bytes);
    if (digest !== expectedSha256) {
      throw new Error(`${file} is sha256 ${digest}, not the verified ${expectedSha256}; refusing to run it`);
    }
    return bytes;
  } finally {
    fsModule.closeSync(fd);
  }
}

/** Every byte an open descriptor holds, read from offset 0 without moving its position. */
function readDescriptorBytes(fd, fsModule) {
  const { size } = fsModule.fstatSync(fd);
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const chunk = fsModule.readSync(fd, buffer, read, size - read, read);
    if (chunk === 0) break;
    read += chunk;
  }
  return read === size ? buffer : buffer.subarray(0, read);
}

/**
 * What a descriptor holds right now: the digest, and the inode it is pinned to.
 *
 * Taken before the child starts and again after it exits. The digest is the
 * authoritative part — a same-account attacker can rewrite the inode in place
 * without every timestamp moving — and the inode fields catch a swap that the
 * digest alone would not describe.
 */
function descriptorFingerprint(fd, fsModule) {
  const stat = fsModule.fstatSync(fd);
  return {
    sha256: sha256Buffer(readDescriptorBytes(fd, fsModule)),
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mode: stat.mode & 0o777,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

const sameFingerprint = (a, b) =>
  a.sha256 === b.sha256 &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mode === b.mode &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;

/**
 * Writes verified bytes to a private, exclusive file and proves it holds them.
 *
 * The directory is created `0700` and the program `0500`, so the copy is neither
 * readable nor writable by another account, and the program cannot be written in
 * place without first changing its mode — which only its owner can do, and which
 * the post-run fingerprint in `runAgent` notices. `O_EXCL` means the name is
 * ours: nothing can be pre-created at it, symlink or otherwise.
 *
 * The copy is then opened read-only and hashed **through that descriptor**, which
 * is the descriptor the child inherits — so the bytes that were verified and the
 * bytes that will be executed are one read of one inode, and the returned
 * `fingerprint` is what the post-run check compares against. A write that did not
 * land, or bytes that are not the pinned ones, are a refusal here rather than a
 * surprise in the child.
 *
 * What this does not close is stated in `runAgent`.
 */
export function stageVerifiedProgram(bytes, expectedSha256, options = {}) {
  const {
    dir,
    fsModule = fs,
    mode = 0o500,
    random = () => crypto.randomBytes(8).toString('hex'),
  } = options;
  const stagingDir = path.join(dir, `${STAGING_PREFIX}${process.pid}-${random()}`);
  fsModule.mkdirSync(stagingDir, { mode: 0o700 });
  fsModule.chmodSync(stagingDir, 0o700);
  const file = path.join(stagingDir, STAGED_PROGRAM);
  const fd = fsModule.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    let written = 0;
    while (written < bytes.length) {
      written += fsModule.writeSync(fd, bytes, written, bytes.length - written);
    }
    fsModule.fsyncSync(fd);
  } finally {
    fsModule.closeSync(fd);
  }
  fsModule.chmodSync(file, mode);

  /*
   * The descriptor the child will inherit. Opening it `O_NOFOLLOW` and hashing
   * what it holds is what makes the staged copy the verified copy: from here on
   * the run refers to this inode, not to the name.
   */
  let programFd;
  try {
    programFd = fsModule.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fingerprint = descriptorFingerprint(programFd, fsModule);
    if (fingerprint.sha256 !== expectedSha256) {
      throw new Error(`${file} is sha256 ${fingerprint.sha256}, not the verified ${expectedSha256}; refusing to run it`);
    }
    return { dir: stagingDir, file, fd: programFd, fingerprint };
  } catch (error) {
    if (programFd !== undefined) {
      try {
        fsModule.closeSync(programFd);
      } catch {
        // nothing to close
      }
    }
    removeStagedProgram({ dir: stagingDir }, fsModule);
    throw error;
  }
}

/** Removes a staged program and its directory; never throws, never reports success. */
export function removeStagedProgram(staged, fsModule = fs) {
  if (staged && staged.fd !== undefined && staged.fd !== null) {
    try {
      fsModule.closeSync(staged.fd);
    } catch {
      // already closed
    }
    staged.fd = null;
  }
  try {
    fsModule.rmSync(staged.dir, { recursive: true, force: true });
  } catch {
    // A leftover staging directory is inert (0700, 0500 inside); the run's own
    // result is what matters, and it is never claimed as clean because of this.
  }
}

/**
 * Starts a staged program on the *descriptor* that was verified, never on its name.
 *
 * `--preserve-symlinks-main` is what makes this authoritative. Without it node
 * resolves the `/proc/self/fd/3` magic link back to a path name and reopens that
 * name, which is the race again. With it node loads the module from
 * `/proc/self/fd/3` itself, so the bytes come from the inode this tool hashed
 * (and `import.meta.url` stays a descriptor path whose `realpath` is the staged
 * file, which is what the agent's own containment check reads). If the name no
 * longer refers to that inode — a rename, a hard link, a symlink — node refuses
 * to start the program at all; it never runs the substitute.
 *
 * A mode outside READ_ONLY_MODES throws instead of being mapped to a default, so
 * a mistake in this tool is a crash, never a release.
 */
export function spawnStagedAgent(staged, mode, options = {}) {
  if (!READ_ONLY_MODES.includes(mode)) {
    throw new Error(
      `refusing to run the agent with ${JSON.stringify(mode)}: this tool only runs ${READ_ONLY_MODES.join(' and ')}`,
    );
  }
  const {
    env = process.env,
    nodeBin = process.execPath,
    spawn = spawnSync,
    timeoutMs = 60000,
    fsModule = fs,
  } = options;
  if (!fsModule.existsSync(PROC_FD_DIR)) {
    throw new Error(
      `${PROC_FD_DIR} is not available, so the verified program cannot be handed to the child by descriptor; refusing to execute it by path`,
    );
  }
  const run = spawn(nodeBin, ['--preserve-symlinks-main', VERIFIED_PROGRAM_PATH, mode], {
    encoding: 'utf8',
    env,
    timeout: timeoutMs,
    // Descriptors 0-2 stay pipes; the verified program rides on descriptor 3, so
    // the child opens the inode this tool hashed rather than a name on disk.
    stdio: ['pipe', 'pipe', 'pipe', staged.fd],
  });
  return {
    mode,
    status: run.status,
    signal: run.signal ?? null,
    stdout: String(run.stdout ?? ''),
    stderr: String(run.stderr ?? ''),
    error: run.error ? run.error.message : null,
    // What was executed is a descriptor, not a path: no name can be substituted
    // for it. `source` is the staged file the descriptor holds.
    executed: VERIFIED_PROGRAM_PATH,
    source: staged.file,
  };
}

/**
 * Runs one read-only agent mode on the *bytes* whose digest was verified.
 *
 * A path is not a stable identity: between `hash(path)` and
 * `spawn(node, [path])` the file at that path can be replaced, and the process
 * would then run bytes nothing checked. So this never executes the path it was
 * given. It reads the bytes through one descriptor, hashes those bytes, and —
 * only when they are the expected digest — stages them in a private file inside
 * the agent root, hashes the staged inode through the descriptor the child will
 * inherit, and starts the child on that descriptor. The source path is closed
 * before the child starts, so replacing the candidate or the installed build
 * afterwards cannot change what runs.
 *
 * After the child exits the descriptor is fingerprinted again. A same-account
 * attacker can rewrite the staged inode in place — no pure-Node design prevents
 * that (see the header) — but it cannot do so without the bytes changing under
 * the descriptor, so a run whose program moved is discarded: this throws instead
 * of returning an answer the caller might act on. The upgrade then fails closed.
 */
export function runAgent(file, mode, options = {}) {
  if (!READ_ONLY_MODES.includes(mode)) {
    throw new Error(
      `refusing to run the agent with ${JSON.stringify(mode)}: this tool only runs ${READ_ONLY_MODES.join(' and ')}`,
    );
  }
  const {
    expectedSha256,
    fsModule = fs,
    stagingDir = path.dirname(file),
    ...spawnOptions
  } = options;

  // Nothing is staged until the source bytes are the verified ones.
  const bytes = readVerifiedProgram(file, expectedSha256, fsModule);
  const staged = stageVerifiedProgram(bytes, expectedSha256, { dir: stagingDir, fsModule });
  try {
    const before = staged.fingerprint;
    const run = spawnStagedAgent(staged, mode, { ...spawnOptions, fsModule });
    const after = descriptorFingerprint(staged.fd, fsModule);
    if (!sameFingerprint(before, after)) {
      throw new Error(
        `${staged.file} changed while it ran (sha256 ${after.sha256}, was ${before.sha256}); the run is not trusted — nothing it reported may be used`,
      );
    }
    return run;
  } finally {
    removeStagedProgram(staged, fsModule);
  }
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
  const expectedSha256 = options.expectedSha256 ?? AGENT_2_2_0_SHA256;
  const environment = String(options.environment ?? process.env.CMEC_ENV ?? '').trim().toLowerCase();
  const healthBaseUrl = String(options.healthBaseUrl ?? process.env.CMEC_HEALTH_BASE_URL ?? '').trim();
  const now = options.now ?? Date.now();
  const roots = { appRoot, stagingRoot, agentRoot };

  const fsModule = options.fsModule ?? fs;
  const knownBuilds = options.knownBuilds ?? BUILD_BY_DIGEST;
  const maintenanceWindow =
    options.maintenanceWindow ??
    String(process.env[MAINTENANCE_WINDOW_ENV] ?? '').trim() === MAINTENANCE_WINDOW_VALUE;
  const requireMaintenanceWindow = options.requireMaintenanceWindow === true;
  const processScan = options.processScan ?? null;

  const checks = [];
  const problems = [];
  const add = (id, ok, detail, blocking = true) => {
    checks.push({ id, ok, detail });
    if (!ok && blocking) problems.push(`${id}: ${detail}`);
  };

  /* 1. the agent root exists and the candidate sits in it */
  let agentRootOk = false;
  try {
    agentRootOk = fsModule.statSync(agentRoot).isDirectory();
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
    candidateStat = fsModule.lstatSync(candidateFile);
  } catch {
    candidateStat = null;
  }
  if (!candidateStat) {
    add(
      'candidate-file',
      false,
      `${candidateFile} is missing; upload the 2.2.0 build from main as ${CANDIDATE_FILE} (never over ${AGENT_FILE})`,
    );
  } else if (candidateStat.isSymbolicLink()) {
    add('candidate-file', false, `${candidateFile} is a symbolic link; upload a regular file instead`);
  } else if (!candidateStat.isFile()) {
    add('candidate-file', false, `${candidateFile} is not a regular file`);
  } else {
    try {
      candidateBytes = fsModule.readFileSync(candidateFile);
      candidateSha256 = sha256Buffer(candidateBytes);
      add('candidate-file', true, `${candidateFile} is a regular file`);
    } catch (error) {
      add('candidate-file', false, `${candidateFile} could not be read: ${error.message}`);
    }
  }

  /* 2. the candidate is the pinned 2.2.0 build — the gate everything else hangs on */
  const candidateBuild = candidateSha256 ? identifyBuild(candidateSha256, knownBuilds) : null;
  const candidateIsPinned = candidateSha256 !== null && candidateSha256 === expectedSha256;
  add(
    'candidate-digest',
    candidateIsPinned,
    candidateSha256 === null
      ? 'the candidate could not be hashed, so it cannot be installed'
      : candidateIsPinned
        ? `${candidateFile} is sha256 ${candidateSha256} (2.2.0)`
        : `${candidateFile} is sha256 ${candidateSha256} (${candidateBuild}), not the pinned 2.2.0 digest ${expectedSha256}; re-upload the build from the commit you mean to install`,
  );

  /* 3. what is installed now — read, hashed, never executed */
  let installedSha256 = null;
  let installedBytes = null;
  let installedMode = null;
  let installedIsLink = false;
  let installedIsRegular = false;
  let installedPresent = false;
  let installedReadError = null;
  try {
    const stat = fsModule.lstatSync(installedFile);
    installedPresent = true;
    installedIsLink = stat.isSymbolicLink();
    installedIsRegular = stat.isFile();
    if (installedIsRegular) {
      installedMode = stat.mode & 0o777;
      installedBytes = fsModule.readFileSync(installedFile);
      installedSha256 = sha256Buffer(installedBytes);
    }
  } catch (error) {
    // `ENOENT` is the only error that means "nothing is installed". Anything
    // else means a file is there that this process cannot read, and replacing
    // bytes it cannot identify is exactly what this tool must not do.
    installedReadError = isMissingPathError(error) ? null : error;
    installedSha256 = null;
  }
  const installedBuild = installedSha256 ? identifyBuild(installedSha256, knownBuilds) : null;
  const alreadyUpgraded = installedSha256 === expectedSha256;
  if (installedReadError) {
    add(
      'installed-build',
      false,
      `${installedFile} could not be read (${describeFsError(installedReadError)}); it is left exactly as it is — fix the permissions or investigate the file before upgrading`,
    );
  } else if (installedIsLink) {
    add(
      'installed-build',
      false,
      `${installedFile} is a symbolic link; the agent must be a regular file — replace it by hand from a named commit before upgrading`,
    );
  } else if (!installedPresent) {
    add('installed-build', true, `no ${AGENT_FILE} installed yet; the candidate becomes the first one`, false);
  } else if (installedSha256 === null) {
    add(
      'installed-build',
      false,
      `${installedFile} is not a regular file, so it is not the agent; nothing is replaced until the owner inspects it`,
    );
  } else if (alreadyUpgraded) {
    add('installed-build', true, `${installedFile} is already sha256 ${installedSha256} (2.2.0)`);
  } else if (installedBuild === '1.0.0' || installedBuild === '2.0.0' || installedBuild === '2.1.0' || installedBuild === '2.2.0') {
    add(
      'installed-build',
      true,
      `${installedFile} is sha256 ${installedSha256} (${installedBuild}, the build being replaced)`,
      false,
    );
  } else {
    // Unknown bytes are not an advisory warning: this tool cannot tell what it
    // would be replacing, and it never replaces a build it cannot identify.
    add(
      'installed-build',
      false,
      `${installedFile} is sha256 ${installedSha256}, which is none of the pinned 1.0.0, 2.0.0, 2.1.0 or 2.2.0 digests; the file is left byte for byte as it is — the owner must investigate it first (sha256sum, and where those bytes came from) before any upgrade`,
    );
  }

  /* 4. the agent must stay outside the FTP chroot — the key and lock live there */
  const real = (target) => {
    try {
      return fsModule.realpathSync(target);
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
  const lock = readLock(agentRoot, { fsModule });
  if (lock.state === 'takeover') {
    add('lock', false, `another run is taking over ${lock.path} right now; wait until it finishes, then re-run`);
  } else if (lock.state === 'free') {
    add('lock', true, 'no lock is held');
  } else if (lock.state === 'held') {
    add('lock', false, `a release run holds ${lock.path}; confirm with pgrep -af ${AGENT_FILE} and re-run when it is quiet`);
  } else if (lock.state === 'dead') {
    add('lock', true, `${lock.path} belongs to a pid that is gone; the next agent run takes it over, so installing is safe`, false);
  } else if (lock.io) {
    // An unreadable lock is not a free lock: it may be a live run's lock with
    // permissions this account lost, so it blocks like a held one.
    add(
      'lock',
      false,
      `${lock.reason}; an unreadable lock is treated as held — do not delete it, run pgrep -af ${AGENT_FILE} and fix the lock's permissions first (checklist §5)`,
    );
  } else {
    add(
      'lock',
      false,
      `${lock.path} could not be read as "<pid> <ISO timestamp>"; do not guess — run pgrep -af ${AGENT_FILE} and clear it by hand only when that prints nothing (checklist §5)`,
    );
  }

  /* 6. the cron/install race: a declared window plus a verified no-process condition */
  const coordination = evaluateCoordination({
    agentRoot,
    fsModule,
    processScan,
    maintenanceWindow,
    requireWindow: requireMaintenanceWindow,
    installedFile,
    candidateFile,
  });
  add('coordination', coordination.ok, coordination.detail);

  /* 7. the two values 2.2.0 has no default for, stated exactly */
  const environmentOk = environment === PRODUCTION_ENVIRONMENT;
  add(
    'environment',
    environmentOk,
    environmentOk
      ? `CMEC_ENV=${environment}`
      : `CMEC_ENV is ${environment ? JSON.stringify(environment) : 'not set'}; 2.2.0 has no default — set CMEC_ENV=${PRODUCTION_ENVIRONMENT}`,
  );

  const healthOk = healthBaseUrl === PRODUCTION_HEALTH_BASE_URL;
  add(
    'health-url',
    healthOk,
    healthOk
      ? `CMEC_HEALTH_BASE_URL=${healthBaseUrl}`
      : `CMEC_HEALTH_BASE_URL is ${healthBaseUrl ? JSON.stringify(healthBaseUrl) : 'not set'}; 2.2.0 has no default — set CMEC_HEALTH_BASE_URL=${PRODUCTION_HEALTH_BASE_URL}`,
  );

  /* 8. the candidate's own readiness, from the candidate itself */
  const env = childEnv({ environment, healthBaseUrl, roots });
  const spawnOptions = {
    expectedSha256: expectedSha256,
    env,
    spawn: options.spawn,
    nodeBin: options.nodeBin,
    timeoutMs: options.timeoutMs,
    fsModule,
    stagingDir: agentRoot,
  };
  let identity = null;
  let preflight = null;
  // Nothing is executed until every check that can be answered without running
  // the candidate has passed: `problems` holds only blocking failures, so an
  // empty list is the whole precondition.
  const staticOk = problems.length === 0;
  if (candidateIsPinned && staticOk) {
    try {
      const version = runAgent(candidateFile, '--version', spawnOptions);
      identity = version.status === 0 ? parseAgentJson(version) : null;
      const versionOk =
        identity !== null &&
        identity.version === AGENT_2_2_0_VERSION &&
        identity.manifestFormat === AGENT_2_2_0_MANIFEST_FORMAT;
      add(
        'candidate-version',
        versionOk,
        versionOk
          ? `the candidate reports version ${identity.version}, manifest format ${identity.manifestFormat}`
          : `the candidate did not report version ${AGENT_2_2_0_VERSION} with manifest format ${AGENT_2_2_0_MANIFEST_FORMAT} (exit ${version.status}${version.error ? `, ${version.error}` : ''}${version.stderr.trim() ? `: ${version.stderr.trim().split('\n')[0]}` : ''}); it is not the build this package expects`,
      );
    } catch (error) {
      add('candidate-version', false, `the candidate could not be run read-only: ${error.message}`);
    }

    if (problems.length === 0) {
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
      : 'skipped: the candidate digest is not the pinned 2.2.0 digest, so it is never executed';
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
    maintenanceWindow,
    coordination: {
      maintenanceWindow,
      processScan: { scanned: coordination.scan.scanned, processes: coordination.scan.processes },
    },
    checks,
    problems,
  };
}

/* --------------------------------------------------------------- the apply */

/** `20261214T182233123Z` — a filename-safe instant, so two runs never collide. */
function stamp(now) {
  return new Date(now).toISOString().replace(/[-:.]/g, '');
}

/**
 * Puts the previous build back and proves it, or says plainly that it could not.
 *
 * A restore is only reported as successful when the file at the live path has
 * the previous digest *and* the previous mode; anything less is `failed`, and
 * the problems name the backup so the owner can put it back by hand. Without a
 * backup the only honest outcome is "the unverified file is gone", which is
 * verified by its absence rather than assumed.
 *
 * Returns `{ outcome: 'restored'|'removed'|'failed', verified, problems }`.
 */
export function restoreInstalled({
  installedFile,
  backupFile,
  previousSha256 = null,
  previousMode = null,
  fsModule = fs,
}) {
  const problems = [];

  if (!backupFile) {
    try {
      fsModule.rmSync(installedFile, { force: true });
    } catch (error) {
      problems.push(
        `rollback: ${installedFile} could not be removed (${describeFsError(error)}); delete it by hand — nothing may run from it`,
      );
      return { outcome: 'failed', verified: false, problems };
    }
    try {
      fsModule.lstatSync(installedFile);
    } catch (error) {
      if (isMissingPathError(error)) return { outcome: 'removed', verified: true, problems };
      problems.push(`rollback: ${installedFile} could not be inspected after removal (${describeFsError(error)})`);
      return { outcome: 'failed', verified: false, problems };
    }
    problems.push(`rollback: ${installedFile} is still present after removal; delete it by hand`);
    return { outcome: 'failed', verified: false, problems };
  }

  const mode = previousMode ?? 0o700;
  const restored = `${installedFile}.restore-${process.pid}`;
  try {
    fsModule.writeFileSync(restored, fsModule.readFileSync(backupFile), { mode, flag: 'wx' });
    fsModule.renameSync(restored, installedFile);
    fsModule.chmodSync(installedFile, mode);
  } catch (error) {
    try {
      fsModule.rmSync(restored, { force: true });
    } catch {
      // nothing to clean up
    }
    problems.push(
      `rollback: the backup could not be put back (${describeFsError(error)}); restore ${installedFile} by hand from ${backupFile}`,
    );
    return { outcome: 'failed', verified: false, problems };
  }

  let digest = null;
  let restoredMode = null;
  try {
    digest = sha256Buffer(fsModule.readFileSync(installedFile));
    restoredMode = fsModule.statSync(installedFile).mode & 0o777;
  } catch (error) {
    problems.push(
      `rollback: the restored file could not be verified (${describeFsError(error)}); check it by hand against ${backupFile}`,
    );
    return { outcome: 'failed', verified: false, problems };
  }

  const digestOk = previousSha256 === null || digest === previousSha256;
  const modeOk = restoredMode === mode;
  if (!digestOk) {
    problems.push(
      `rollback: the restored file is sha256 ${digest}, not the previous ${previousSha256}; it is not the build that was there — restore it by hand from ${backupFile}`,
    );
  }
  if (!modeOk) {
    problems.push(
      `rollback: the restored file has mode 0${restoredMode.toString(8)}, not 0${mode.toString(8)}; fix the permissions by hand`,
    );
  }
  return { outcome: digestOk && modeOk ? 'restored' : 'failed', verified: digestOk && modeOk, problems };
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
 * `--apply` needs a declared maintenance window (see the header): the lock is
 * re-read and the process table is scanned again immediately before the swap,
 * and either one failing aborts the install with nothing written. That re-check
 * is a tripwire, not a substitute for the window — a cron tick can always start
 * in the next instant, which is why the window has to be real.
 *
 * Returns { ok, applied, ready, restored, rollback, alreadyInstalled, backup,
 *   installed, identity, report, problems }.
 */
export function applyUpgrade(options = {}) {
  const fsModule = options.fsModule ?? fs;
  // `--apply` is the only mode that writes, so it is the only mode that needs
  // the window: the check is read-only and stays usable before cron is stopped.
  const report = upgradeReport({ ...options, requireMaintenanceWindow: true });
  const result = {
    ok: false,
    applied: false,
    ready: report.ready,
    restored: false,
    rollback: null,
    alreadyInstalled: false,
    backup: null,
    installed: null,
    identity: null,
    report,
    problems: [...report.problems],
  };

  const candidateFile = report.candidate.file;
  const installedFile = report.installed.file;

  // Nothing to install writes nothing, so an already-upgraded host does not need
  // a window — unless a process is running the agent, which is worth reporting.
  if (report.alreadyUpgraded) {
    const otherProblems = report.problems.filter((problem) => !problem.startsWith('coordination:'));
    const processes = report.coordination.processScan.processes ?? [];
    if (otherProblems.length === 0 && processes.length === 0) {
      return { ...result, ok: true, alreadyInstalled: true, problems: [] };
    }
  }
  if (!report.ok) return result;

  const expectedSha256 = options.expectedSha256 ?? AGENT_2_2_0_SHA256;
  const now = options.now ?? Date.now();

  /**
   * The coordination verdict, re-taken now rather than reused from the report.
   *
   * This is not a second lock read pretending to close the race: the window the
   * owner declared is what closes it. What this does is refuse to write anything
   * if the host turned out not to be quiet after all — a cron run already
   * started, a lock that appeared, a lock that stopped being readable.
   */
  const quietNow = () => {
    const coordination = evaluateCoordination({
      agentRoot: report.roots.agentRoot,
      fsModule,
      processScan: options.processScan,
      maintenanceWindow: report.maintenanceWindow,
      requireWindow: true,
      installedFile,
      candidateFile,
    });
    const lock = readLock(report.roots.agentRoot, { fsModule });
    if (lock.state === 'held' || lock.state === 'takeover' || lock.state === 'unreadable') {
      const detail =
        lock.state === 'held'
          ? 'held by a release run'
          : lock.state === 'takeover'
            ? 'being taken over by another run'
            : lock.io
              ? lock.reason
              : 'not readable as a lock body';
      return { ok: false, detail: `${lock.path} is ${detail}` };
    }
    return { ok: coordination.ok, detail: coordination.detail };
  };

  /* The bytes that were hashed and the bytes that are installed must be one read. */
  let bytes;
  try {
    bytes = fsModule.readFileSync(candidateFile);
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

  /* A cron run may have started while the checks were running. */
  const beforeBackup = quietNow();
  if (!beforeBackup.ok) {
    result.problems.push(
      `coordination: ${beforeBackup.detail}; nothing was installed — re-run when pgrep -af ${AGENT_FILE} prints nothing`,
    );
    return result;
  }

  /* The rollback artifact: a byte-identical copy of whatever is there now. */
  let previousMode = null;
  let backupFile = null;

  /**
   * Undo the install and say what actually happened to the live path.
   *
   * `restored` is true only when the file at the live path has the previous
   * digest and the previous mode. A rollback that could not be proven is
   * reported as a failure with the backup path, never as a success.
   */
  const rollbackToPrevious = (reason) => {
    const outcome = restoreInstalled({
      installedFile,
      backupFile,
      previousSha256: report.installed.sha256,
      previousMode,
      fsModule,
    });
    result.restored = outcome.verified;
    result.rollback = {
      outcome: outcome.outcome,
      verified: outcome.verified,
      backup: backupFile,
      problems: outcome.problems,
    };
    for (const problem of outcome.problems) result.problems.push(problem);
    if (outcome.verified) {
      result.problems.push(
        outcome.outcome === 'restored'
          ? `the previous build was put back from ${backupFile}, with its digest and permissions verified; nothing changed`
          : 'no previous build existed, so the unverified file was removed and its absence verified; the live path is as it was',
      );
    } else {
      result.problems.push(
        `rollback: ${reason}; the file at ${installedFile} is NOT the build that was there before — restore it by hand from ${backupFile ?? 'the runbook copy'} before anything runs`,
      );
    }
    return result;
  };

  if (report.installed.sha256 !== null) {
    previousMode = report.installed.mode;
    backupFile = `${installedFile}.backup-${stamp(now)}`;
    try {
      fsModule.writeFileSync(backupFile, fsModule.readFileSync(installedFile), { mode: 0o600, flag: 'wx' });
      const backupSha = sha256Buffer(fsModule.readFileSync(backupFile));
      if (backupSha !== report.installed.sha256) {
        result.problems.push(
          `backup: ${backupFile} is sha256 ${backupSha}, not the installed ${report.installed.sha256}; nothing was installed`,
        );
        return result;
      }
    } catch (error) {
      result.problems.push(
        `backup: ${backupFile} could not be written (${describeFsError(error)}); nothing was installed`,
      );
      return result;
    }
    result.backup = backupFile;
  }

  /* The last look before the swap: a run that started meanwhile aborts the install. */
  const beforeSwap = quietNow();
  if (!beforeSwap.ok) {
    if (backupFile) {
      try {
        fsModule.rmSync(backupFile, { force: true });
      } catch {
        // The copy is byte-identical to the live file, so leaving it is harmless.
      }
      result.backup = null;
    }
    result.problems.push(
      `coordination: ${beforeSwap.detail}; nothing was installed — re-run when pgrep -af ${AGENT_FILE} prints nothing`,
    );
    return result;
  }

  /* Install: write beside the target, then rename over it, then verify. */
  const staged = `${installedFile}.install-${process.pid}`;
  try {
    fsModule.writeFileSync(staged, bytes, { mode: 0o700, flag: 'wx' });
    fsModule.renameSync(staged, installedFile);
    fsModule.chmodSync(installedFile, 0o700);
  } catch (error) {
    try {
      fsModule.rmSync(staged, { force: true });
    } catch {
      // nothing to clean up
    }
    result.problems.push(`install: ${installedFile} could not be replaced (${describeFsError(error)})`);
    // Whatever the failure was — a refused rename, a chmod that did not apply —
    // the live path must not be left in a state this tool cannot vouch for.
    return rollbackToPrevious('the install did not complete');
  }

  let installedSha;
  try {
    installedSha = sha256Buffer(fsModule.readFileSync(installedFile));
  } catch (error) {
    installedSha = null;
    result.problems.push(`install: ${installedFile} could not be re-read (${describeFsError(error)})`);
  }
  if (installedSha !== expectedSha256) {
    if (installedSha !== null) {
      result.problems.push(
        `install: ${installedFile} is sha256 ${installedSha} after the install, not the verified ${expectedSha256}`,
      );
    }
    return rollbackToPrevious('the installed bytes did not match the verified digest');
  }
  result.applied = true;
  result.installed = {
    file: installedFile,
    sha256: installedSha,
    build: identifyBuild(installedSha, options.knownBuilds ?? BUILD_BY_DIGEST),
  };

  /* The installed file is now the verified build; ask it what it is. */
  const env = childEnv({ environment: report.environment, healthBaseUrl: report.healthBaseUrl, roots: report.roots });
  const spawnOptions = {
    expectedSha256,
    env,
    spawn: options.spawn,
    nodeBin: options.nodeBin,
    timeoutMs: options.timeoutMs,
    fsModule,
    stagingDir: report.roots.agentRoot,
  };
  try {
    const version = runAgent(installedFile, '--version', spawnOptions);
    const identity = version.status === 0 ? parseAgentJson(version) : null;
    const versionOk =
      identity !== null &&
      identity.version === AGENT_2_2_0_VERSION &&
      identity.manifestFormat === AGENT_2_2_0_MANIFEST_FORMAT;
    if (!versionOk) {
      result.applied = false;
      result.problems.push(
        `version: the installed build reported ${identity ? JSON.stringify(identity) : `exit ${version.status}`}, not version ${AGENT_2_2_0_VERSION} with manifest format ${AGENT_2_2_0_MANIFEST_FORMAT}`,
      );
      return rollbackToPrevious('the installed build did not report the 2.2.0 contract');
    }
    result.identity = identity;
  } catch (error) {
    result.applied = false;
    result.problems.push(`version: the installed build could not be run read-only: ${error.message}`);
    return rollbackToPrevious('the installed build could not be executed read-only');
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
        `preflight: the verified 2.2.0 build is installed but this host is not ready — ${detail.join('; ')}`,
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
