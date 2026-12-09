#!/usr/bin/env node
/*
 * cPanel release agent for Xdars Exam Center.
 *
 * Why this file exists
 * --------------------
 * The host has no SSH. The only remote access is an explicit-FTPS account that
 * is chrooted to /home/xdars/xdars-deploy, so GitHub Actions can upload files
 * there but can never write to the application root /home/xdars/xdars. A cPanel
 * cron job, however, runs as the same Linux user that owns both directories, so
 * it can finish the job the FTP account cannot: validate an uploaded release and
 * apply it to the application root.
 *
 * The contract
 * ------------
 *   <staging>/incoming/<commit>/release.tar.gz   uploaded by the workflow
 *   <staging>/incoming/<commit>/manifest.json    uploaded LAST, by the workflow
 *   <staging>/incoming/<commit>/report.json      written here, read back over FTP
 *
 * A release is applied only when its manifest is well formed, its commit is a
 * full 40-character SHA that matches its directory name, the archive checksum
 * matches, every archive member is a plain file or directory inside the allowed
 * release paths, and the extracted tree matches the manifest file-for-file.
 *
 * What it never does
 * ------------------
 *   - it never runs database migrations,
 *   - it never touches .env (a release containing one is refused),
 *   - it never deletes anything it did not itself deploy (it removes only paths
 *     recorded in the previous release manifest),
 *   - it never changes the application root path, the domain or any other
 *     cPanel application.
 *
 * Run it from cron, e.g. every five minutes:
 *
 *   /home/xdars/nodevenv/xdars/24/bin/node \
 *     /home/xdars/xdars-deploy/agent/apply-release.mjs >> \
 *     /home/xdars/xdars-deploy/agent/agent.log 2>&1
 *
 * Add --dry-run to validate the pending release and write a report without
 * touching the application root; that is the smoke test in the runbook.
 *
 * Exit codes: 0 = nothing to do or the release was applied, 1 = the release
 * failed (and was rolled back), 2 = the agent could not run (configuration).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MANIFEST_FORMAT = 1;
export const MANIFEST_FILE = 'manifest.json';
export const REPORT_FILE = 'report.json';
export const ARCHIVE_FILE = 'release.tar.gz';

/** Release paths: the only tree a manifest may write into. */
const ALLOWED_ROOTS = ['public/', 'backend/dist/', 'backend/node_modules/', 'src/core/'];
const ALLOWED_FILES = new Set(['backend/package.json', 'deploy/csp.js', 'deploy/cpanel/server.js']);

/** Files that belong to the host, never to a release. */
const FORBIDDEN_NAMES = new Set(['.env', '.env.local', '.env.production', '.env.production.local']);

/** Files the agent insists on seeing after extraction. */
const REQUIRED_FILES = [
  'public/index.html',
  'backend/dist/main.js',
  'deploy/cpanel/server.js',
  'src/core/grading.js',
];

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const SAFE_PATH_RE = /^[A-Za-z0-9._@+/-]+$/;

/* ------------------------------------------------------------------ helpers */

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeFileAtomic(target, contents, mode = 0o644) {
  const tmp = `${target}.cmec-tmp-${process.pid}`;
  fs.writeFileSync(tmp, contents, { mode });
  fs.renameSync(tmp, target);
}

function writeJsonAtomic(target, value) {
  writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** True when `rel` is a release path this agent is willing to write. */
export function isAllowedReleasePath(rel) {
  if (ALLOWED_FILES.has(rel)) return true;
  return ALLOWED_ROOTS.some((root) => rel.startsWith(root) && rel.length > root.length);
}

/** Path safety for one manifest entry. Returns an error string or null. */
export function pathProblem(rel) {
  if (typeof rel !== 'string' || rel === '') return 'path is empty';
  if (rel.length > 512) return 'path is too long';
  if (rel.includes('\0') || rel.includes('\\')) return 'path contains a forbidden character';
  if (rel.startsWith('/')) return 'path is absolute';
  if (rel.includes('//')) return 'path contains an empty segment';
  if (!SAFE_PATH_RE.test(rel)) return 'path contains characters a release may not use';
  const segments = rel.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return 'path contains a traversal segment';
    if (FORBIDDEN_NAMES.has(segment)) return 'path is a host configuration file';
    if (segment.startsWith('.env')) return 'path is a host configuration file';
    if (segment.startsWith('.cmec-')) return 'path uses a reserved agent prefix';
  }
  if (!isAllowedReleasePath(rel)) return 'path is outside the release paths';
  return null;
}

/* -------------------------------------------------------- manifest checks */

/**
 * Validates a manifest against its own directory name.
 * Returns { ok, errors, manifest } — never throws on bad input.
 */
export function validateManifest(manifest, directoryName) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['manifest is not an object'], manifest: null };
  }
  if (manifest.format !== MANIFEST_FORMAT) {
    errors.push(`unsupported manifest format ${JSON.stringify(manifest.format)} (this agent understands ${MANIFEST_FORMAT})`);
  }
  if (typeof manifest.commit !== 'string' || !SHA_RE.test(manifest.commit)) {
    errors.push('commit is not a full 40-character lowercase SHA');
  } else if (manifest.commit !== directoryName) {
    errors.push('commit does not match the directory the release was uploaded to');
  }

  const archive = manifest.archive;
  if (!archive || typeof archive !== 'object') {
    errors.push('archive metadata is missing');
  } else {
    if (archive.name !== ARCHIVE_FILE) errors.push(`archive name must be ${ARCHIVE_FILE}`);
    if (typeof archive.sha256 !== 'string' || !DIGEST_RE.test(archive.sha256)) errors.push('archive sha256 is not a sha256 digest');
    if (!Number.isInteger(archive.size) || archive.size <= 0) errors.push('archive size is missing');
  }

  const files = Array.isArray(manifest.files) ? manifest.files : null;
  if (!files || files.length === 0) {
    errors.push('file list is empty');
  } else {
    const seen = new Set();
    for (const entry of files) {
      if (!entry || typeof entry !== 'object') {
        errors.push('file entry is not an object');
        continue;
      }
      const problem = pathProblem(entry.path);
      if (problem) errors.push(`${String(entry.path)}: ${problem}`);
      if (typeof entry.sha256 !== 'string' || !DIGEST_RE.test(entry.sha256)) {
        errors.push(`${String(entry.path)}: sha256 is not a digest`);
      }
      if (!Number.isInteger(entry.size) || entry.size < 0) {
        errors.push(`${String(entry.path)}: size is missing`);
      }
      if (typeof entry.path === 'string') {
        if (seen.has(entry.path)) errors.push(`${entry.path}: listed twice`);
        seen.add(entry.path);
      }
    }
    for (const required of REQUIRED_FILES) {
      if (!seen.has(required)) errors.push(`required file is missing from the release: ${required}`);
    }
    if (Number.isInteger(manifest.fileCount) && manifest.fileCount !== files.length) {
      errors.push('fileCount does not match the file list');
    }
  }

  return { ok: errors.length === 0, errors, manifest };
}

/* ---------------------------------------------------------- archive checks */

function runTar(tarBin, args) {
  const result = spawnSync(tarBin, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw new Error(`tar could not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`tar failed (${result.status}): ${(result.stderr || '').trim().slice(0, 400)}`);
  return result.stdout;
}

/**
 * Lists an archive and refuses anything that is not a plain file or directory.
 * The archive is read twice (names, then types) but never modified, so the
 * validated listing and the extracted tree are the same bytes.
 */
export function inspectArchive(tarFile, tarBin = 'tar') {
  const names = runTar(tarBin, ['-tzf', tarFile])
    .split('\n')
    .filter((line) => line !== '');
  const verbose = runTar(tarBin, ['-tvzf', tarFile])
    .split('\n')
    .filter((line) => line !== '');
  if (names.length !== verbose.length) {
    throw new Error('archive listing is inconsistent');
  }
  const entries = [];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const type = verbose[index][0];
    const isDirectory = name.endsWith('/');
    if (type !== '-' && type !== 'd') {
      throw new Error(`archive contains a ${type === 'l' ? 'symbolic link' : 'special file'}: ${name}`);
    }
    if (isDirectory) continue;
    const rel = name.replace(/^\.\//, '');
    const problem = pathProblem(rel);
    if (problem) throw new Error(`archive entry ${rel}: ${problem}`);
    entries.push(rel);
  }
  return entries;
}

/** Walks an extracted tree, refusing links and anything that escapes it. */
function walkExtracted(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`extracted tree contains a symbolic link: ${absolute}`);
      if (entry.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) throw new Error(`extracted tree contains a special file: ${absolute}`);
      files.push(path.relative(dir, absolute).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

/* ---------------------------------------------------------------- applying */

function backupTargets(appRoot, paths, backupDir) {
  const backedUp = [];
  for (const rel of paths) {
    const source = path.join(appRoot, rel);
    let stat;
    try {
      stat = fs.lstatSync(source);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) throw new Error(`${rel}: the application root path is a symbolic link; refusing to write through it`);
    if (!stat.isFile()) continue;
    const target = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    backedUp.push(rel);
  }
  return backedUp;
}

function putFile(appRoot, rel, source, mode) {
  const target = path.join(appRoot, rel);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory()) throw new Error(`${rel}: parent is not a directory`);
  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch {
    existing = null;
  }
  if (existing && existing.isSymbolicLink()) throw new Error(`${rel}: refusing to replace a symbolic link`);
  const tmp = `${target}.cmec-new-${process.pid}`;
  fs.copyFileSync(source, tmp);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, target);
}

function removeFile(appRoot, rel) {
  const target = path.join(appRoot, rel);
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || stat.isFile()) fs.unlinkSync(target);
  } catch {
    /* already gone */
  }
}

async function probeHealth(baseUrl, commit, timeoutMs, intervalMs, requireCommit) {
  const deadline = Date.now() + timeoutMs;
  let detail = 'no attempt made';
  while (Date.now() < deadline) {
    try {
      const ready = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(8000) });
      const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(8000) });
      if (!ready.ok) {
        detail = `readiness answered ${ready.status}`;
      } else {
        const body = await health.json().catch(() => null);
        const live = body && typeof body === 'object' ? body.deployedCommit : undefined;
        if (requireCommit) {
          if (live === commit) return { ok: true, deployedCommit: live, note: 'serving the released commit' };
          detail = live ? `serving ${live}` : 'the API does not report a deployed commit yet';
        } else if (health.ok) {
          return { ok: true, deployedCommit: live ?? null, note: 'commit probe not available in this release' };
        } else {
          detail = `health answered ${health.status}`;
        }
      }
    } catch (error) {
      detail = error && error.message ? error.message : String(error);
    }
    await sleep(intervalMs);
  }
  return { ok: false, error: detail };
}

/** Does this tree expose the commit probe in `/api/v1/health`? */
function supportsCommitProbe(root) {
  const controller = path.join(root, 'backend', 'dist', 'modules', 'health', 'health.controller.js');
  try {
    return fs.readFileSync(controller, 'utf8').includes('deployedCommit');
  } catch {
    return false;
  }
}

/** The commit the application root says it is running, if any. */
function deployedCommitOf(appRoot) {
  try {
    const sha = fs.readFileSync(path.join(appRoot, '.deployed-sha'), 'utf8').trim();
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * True when this exact commit is already deployed and still healthy. A release
 * re-uploaded after a crash, or the same commit published twice, must not
 * re-copy files or roll anything back.
 */
async function alreadyDeployed(ctx, commit) {
  if (deployedCommitOf(ctx.appRoot) !== commit) return null;
  const probe = await probeHealth(
    ctx.healthBaseUrl,
    commit,
    8000,
    Math.min(ctx.healthIntervalMs, 1000),
    supportsCommitProbe(ctx.appRoot),
  );
  return probe.ok ? probe : null;
}

function touchRestart(restartFile) {
  fs.mkdirSync(path.dirname(restartFile), { recursive: true });
  fs.writeFileSync(restartFile, `${new Date().toISOString()}\n`);
}

/**
 * Applies one release. Everything it changes is recorded, so a failure restores
 * the previous files and removes the ones this release added.
 */
export async function applyRelease(options) {
  const {
    appRoot,
    treeDir,
    manifest,
    runId,
    restartFile,
    healthBaseUrl,
    healthTimeoutMs,
    healthIntervalMs,
    rollbackHealthTimeoutMs,
  } = options;

  const manifestPath = path.join(appRoot, '.release-manifest.json');
  const previous = (() => {
    try {
      const parsed = readJson(manifestPath);
      return Array.isArray(parsed.files) ? parsed.files.filter((rel) => typeof rel === 'string') : [];
    } catch {
      return [];
    }
  })();

  const nextFiles = manifest.files.map((entry) => entry.path);
  const nextSet = new Set(nextFiles);
  const backupDir = path.join(options.workDir, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });

  const affected = [...new Set([...previous, ...nextFiles])];
  const previousSha = deployedCommitOf(appRoot);
  const backedUp = backupTargets(appRoot, affected, backupDir);
  const backedUpSet = new Set(backedUp);
  const requireCommit = supportsCommitProbe(treeDir);

  const applied = [];
  const removed = [];
  try {
    for (const entry of manifest.files) {
      putFile(appRoot, entry.path, path.join(treeDir, entry.path), entry.mode ?? 0o644);
      applied.push(entry.path);
    }
    for (const rel of previous) {
      if (nextSet.has(rel)) continue;
      removeFile(appRoot, rel);
      removed.push(rel);
    }
    writeJsonAtomic(manifestPath, {
      format: MANIFEST_FORMAT,
      commit: manifest.commit,
      appliedAt: new Date().toISOString(),
      files: nextFiles,
    });
    // Written before the restart so the restarted process reports this commit.
    writeFileAtomic(path.join(appRoot, '.deployed-sha'), `${manifest.commit}\n`);
    touchRestart(restartFile);

    const health = await probeHealth(healthBaseUrl, manifest.commit, healthTimeoutMs, healthIntervalMs, requireCommit);
    if (!health.ok) {
      const error = new Error(`health check failed: ${health.error}`);
      error.health = health;
      throw error;
    }
    return {
      result: 'applied',
      commit: manifest.commit,
      files: applied.length,
      removed: removed.length,
      backedUp: backedUp.length,
      health,
      requireCommit,
    };
  } catch (error) {
    // Roll back: restore what was there, delete what this release added.
    const restored = [];
    for (const rel of applied) {
      const source = path.join(backupDir, rel);
      if (fs.existsSync(source)) {
        putFile(appRoot, rel, source, fs.statSync(source).mode & 0o777);
        restored.push(rel);
      } else if (!backedUpSet.has(rel)) {
        removeFile(appRoot, rel);
      }
    }
    for (const rel of removed) {
      const source = path.join(backupDir, rel);
      if (fs.existsSync(source)) {
        putFile(appRoot, rel, source, fs.statSync(source).mode & 0o777);
        restored.push(rel);
      }
    }
    // Put the previously deployed marker back (or remove the one this attempt
    // wrote), so a failed release never looks deployed.
    if (previousSha && previousSha !== manifest.commit) {
      writeFileAtomic(path.join(appRoot, '.deployed-sha'), `${previousSha}\n`);
    } else {
      fs.rmSync(path.join(appRoot, '.deployed-sha'), { force: true });
    }
    fs.rmSync(manifestPath, { force: true });
    touchRestart(restartFile);
    const recovery = await probeHealth(
      healthBaseUrl,
      manifest.commit,
      Math.min(rollbackHealthTimeoutMs, healthTimeoutMs),
      healthIntervalMs,
      false,
    );
    return {
      result: 'rolled_back',
      commit: manifest.commit,
      files: applied.length,
      removed: removed.length,
      restored: restored.length,
      error: error.message,
      health: error.health ?? null,
      recovery,
      requireCommit,
    };
  }
}

/* ------------------------------------------------------------------- driver */

function config() {
  const appRoot = process.env.CMEC_APP_ROOT || '/home/xdars/xdars';
  const stagingRoot = process.env.CMEC_STAGING_ROOT || '/home/xdars/xdars-deploy';
  return {
    appRoot,
    stagingRoot,
    incomingDir: path.join(stagingRoot, 'incoming'),
    agentDir: path.join(stagingRoot, 'agent'),
    restartFile: process.env.CMEC_RESTART_FILE || path.join(appRoot, 'tmp', 'restart.txt'),
    healthBaseUrl: process.env.CMEC_HEALTH_BASE_URL || 'https://exam.xdars.ir/api/v1',
    healthTimeoutMs: Number(process.env.CMEC_HEALTH_TIMEOUT_MS || 90000),
    healthIntervalMs: Number(process.env.CMEC_HEALTH_INTERVAL_MS || 3000),
    rollbackHealthTimeoutMs: Number(process.env.CMEC_ROLLBACK_HEALTH_TIMEOUT_MS || 30000),
    lockStaleMs: Number(process.env.CMEC_LOCK_STALE_MS || 30 * 60 * 1000),
    tarBin: process.env.CMEC_TAR_BIN || 'tar',
    dryRun: process.argv.includes('--dry-run'),
  };
}

function acquireLock(agentDir, staleMs) {
  fs.mkdirSync(agentDir, { recursive: true });
  const lockPath = path.join(agentDir, 'lock');
  const create = () => fs.openSync(lockPath, 'wx');
  try {
    const fd = create();
    fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    fs.closeSync(fd);
    return lockPath;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
    } catch {
      stale = true;
    }
    if (!stale) return null;
    fs.rmSync(lockPath, { force: true });
    const fd = create();
    fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    fs.closeSync(fd);
    return lockPath;
  }
}

function pendingReleases(incomingDir) {
  let entries;
  try {
    entries = fs.readdirSync(incomingDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const pending = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(incomingDir, entry.name);
    const manifestPath = path.join(dir, MANIFEST_FILE);
    const reportPath = path.join(dir, REPORT_FILE);
    if (!fs.existsSync(manifestPath) || fs.existsSync(reportPath)) continue;
    let manifest = null;
    try {
      manifest = readJson(manifestPath);
    } catch {
      manifest = null;
    }
    pending.push({
      dir,
      name: entry.name,
      manifest,
      builtAt: manifest && typeof manifest.builtAt === 'string' ? manifest.builtAt : '',
      mtime: fs.statSync(manifestPath).mtimeMs,
    });
  }
  pending.sort((a, b) => (a.builtAt === b.builtAt ? b.mtime - a.mtime : (a.builtAt < b.builtAt ? 1 : -1)));
  return pending;
}

function writeReport(ctx, release, report) {
  const payload = {
    format: 1,
    runId: ctx.runId,
    at: new Date().toISOString(),
    directory: release.name,
    appRoot: ctx.appRoot,
    ...report,
  };
  writeJsonAtomic(path.join(release.dir, REPORT_FILE), payload);
  const reportsDir = path.join(ctx.agentDir, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  writeJsonAtomic(path.join(reportsDir, `${payload.at.replace(/[:.]/g, '-')}-${release.name}.json`), payload);
  const statePath = path.join(ctx.agentDir, 'state.json');
  let previousState = {};
  try {
    previousState = readJson(statePath);
  } catch {
    previousState = {};
  }
  writeJsonAtomic(statePath, {
    deployedSha: payload.result === 'applied' ? payload.commit : previousState.deployedSha ?? null,
    deployedAt: payload.result === 'applied' ? payload.at : previousState.deployedAt ?? null,
    lastResult: payload.result,
    lastCommit: payload.commit ?? null,
    lastRunId: ctx.runId,
  });
  return payload;
}

async function processOne(ctx, release) {
  const validation = validateManifest(release.manifest, release.name);
  if (!validation.ok) {
    return writeReport(ctx, release, { result: 'rejected', commit: release.manifest?.commit ?? null, errors: validation.errors });
  }
  const manifest = validation.manifest;

  // Re-uploaded or re-run after a crash: the commit is already live and healthy,
  // so nothing is copied, restarted or rolled back.
  const deployed = await alreadyDeployed(ctx, manifest.commit);
  if (deployed) {
    fs.rmSync(path.join(release.dir, ARCHIVE_FILE), { force: true });
    return writeReport(ctx, release, { result: 'noop', commit: manifest.commit, files: 0, removed: 0, health: deployed });
  }

  const archivePath = path.join(release.dir, ARCHIVE_FILE);
  if (!fs.existsSync(archivePath)) {
    return writeReport(ctx, release, { result: 'rejected', commit: manifest.commit, errors: ['the archive is missing'] });
  }
  const size = fs.statSync(archivePath).size;
  if (size !== manifest.archive.size) {
    return writeReport(ctx, release, {
      result: 'rejected',
      commit: manifest.commit,
      errors: [`archive size is ${size}, the manifest says ${manifest.archive.size}`],
    });
  }
  const digest = sha256File(archivePath);
  if (digest !== manifest.archive.sha256) {
    return writeReport(ctx, release, { result: 'rejected', commit: manifest.commit, errors: ['archive checksum does not match the manifest'] });
  }

  const workDir = path.join(ctx.agentDir, 'work', `${release.name}-${ctx.runId}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const treeDir = path.join(workDir, 'tree');
  fs.mkdirSync(treeDir, { recursive: true });

  try {
    const entries = inspectArchive(archivePath, ctx.tarBin);
    const expected = manifest.files.map((entry) => entry.path).sort();
    if (entries.length !== expected.length || entries.slice().sort().join('\n') !== expected.join('\n')) {
      const extra = entries.filter((entry) => !expected.includes(entry));
      const missing = expected.filter((entry) => !entries.includes(entry));
      throw new Error(`archive does not match the manifest (extra: ${extra.slice(0, 3).join(', ') || 'none'}; missing: ${missing.slice(0, 3).join(', ') || 'none'})`);
    }
    runTar(ctx.tarBin, ['-xzf', archivePath, '-C', treeDir, '--no-same-owner', '--no-same-permissions']);
    const extracted = walkExtracted(treeDir);
    if (extracted.join('\n') !== expected.join('\n')) {
      throw new Error('the extracted tree does not match the manifest file list');
    }
    for (const entry of manifest.files) {
      const file = path.join(treeDir, entry.path);
      if (fs.statSync(file).size !== entry.size || sha256File(file) !== entry.sha256) {
        throw new Error(`${entry.path}: content does not match the manifest`);
      }
    }

    if (ctx.dryRun) {
      return writeReport(ctx, release, { result: 'dry_run', commit: manifest.commit, files: manifest.files.length });
    }

    const outcome = await applyRelease({
      appRoot: ctx.appRoot,
      treeDir,
      manifest,
      runId: ctx.runId,
      workDir,
      restartFile: ctx.restartFile,
      healthBaseUrl: ctx.healthBaseUrl,
      healthTimeoutMs: ctx.healthTimeoutMs,
      healthIntervalMs: ctx.healthIntervalMs,
      rollbackHealthTimeoutMs: ctx.rollbackHealthTimeoutMs,
    });
    if (outcome.result === 'applied') {
      fs.rmSync(archivePath, { force: true });
    }
    return writeReport(ctx, release, outcome);
  } catch (error) {
    return writeReport(ctx, release, { result: 'failed', commit: manifest.commit, errors: [error.message] });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const ctx = { ...config(), runId: `${Date.now()}-${process.pid}`, dryRun: argv.includes('--dry-run') };
  if (!fs.existsSync(path.join(ctx.appRoot, 'deploy', 'cpanel', 'server.js'))) {
    process.stderr.write(`release agent: ${ctx.appRoot} does not look like the Xdars application root (deploy/cpanel/server.js is missing)\n`);
    return 2;
  }
  const lockPath = acquireLock(ctx.agentDir, ctx.lockStaleMs);
  if (!lockPath) {
    process.stdout.write('release agent: another run holds the lock; nothing to do\n');
    return 0;
  }
  try {
    const pending = pendingReleases(ctx.incomingDir);
    if (pending.length === 0) return 0;
    const [candidate, ...older] = pending;
    for (const release of older) {
      writeReport(ctx, release, {
        result: 'superseded',
        commit: release.manifest?.commit ?? null,
        supersededBy: candidate.name,
      });
    }
    const report = await processOne(ctx, candidate);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return report.result === 'applied' || report.result === 'dry_run' || report.result === 'noop' ? 0 : 1;
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`release agent: ${error && error.stack ? error.stack : String(error)}\n`);
      process.exit(2);
    });
}
