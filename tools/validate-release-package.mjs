#!/usr/bin/env node
/*
 * Validates a release package that was built locally, without contacting any
 * host.
 *
 * This is the whole of the staging dry run: `deploy/cpanel/build.sh` produces
 * the runtime tree, `tools/package-cpanel-release.mjs` packs it, and this tool
 * re-reads what was packed and applies the same rules the on-host agent applies
 * before it touches an application root — manifest shape, channel, archive
 * digest and size, archive members (no links, no traversal, no special files),
 * the file list, and every file's digest and size.
 *
 * Inspection gates extraction: an archive refused by any earlier stage — a bad
 * manifest, a digest or size mismatch, a symbolic link, a special file, an
 * unsafe path, a file list that disagrees with the archive — is never unpacked,
 * and no file is hashed out of a tree this tool refused to trust.
 *
 * Nothing here uploads, connects, deletes or writes outside the package
 * directory it was given, so a dry run cannot reach a production staging area,
 * a production report or a production package. It also means a dry run proves
 * the *package* is well formed; it does not prove that the real host agent
 * applies it or that FTP transport works. Only the owner-gated publish workflow
 * (publish.yml) exercises that path.
 *
 * Usage:
 *   node tools/validate-release-package.mjs --dir /tmp/release \
 *     --commit "$GITHUB_SHA" --channel staging
 *
 *   # optional: append a Markdown result to the GitHub Actions job summary
 *   ... --summary "$GITHUB_STEP_SUMMARY"
 *
 * A package on the production channel additionally needs --release-public-key
 * (the trusted release-signing.pub) because its provenance must verify; the
 * staging channel must carry no provenance at all.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectArchive, pathProblem, validateManifest, PROVENANCE_PUBLIC_KEY_FILE } from '../deploy/cpanel/agent/apply-release.mjs';
import { ARCHIVE_NAME, PRODUCTION_CHANNEL, RELEASE_CHANNELS } from './package-cpanel-release.mjs';

/** The manifest file the packager writes and the agent reads. */
export const MANIFEST_NAME = 'manifest.json';

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Every regular file under `dir`, as release paths; links and special files fail. */
function walkTree(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`the extracted tree contains a symbolic link: ${absolute}`);
      if (entry.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) throw new Error(`the extracted tree contains a special file: ${absolute}`);
      files.push(path.relative(dir, absolute).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

/**
 * Validates one locally built package directory.
 *
 * Returns { ok, errors, checks, manifest, archive, extracted } — never throws
 * on a bad package, so a caller can report every problem at once. `extracted`
 * records whether the archive was ever unpacked: a package refused by an
 * earlier stage reports `false` and was never handed to tar.
 *
 * The stages run in order and each one gates the next:
 *   1. parse and validate the manifest
 *   2. verify the archive exists and matches the manifest's digest and size
 *   3. inspect every archive member's type and path
 *   4. require the archive and the manifest to list exactly the same files
 *   5. only then extract into a fresh isolated temporary directory
 *   6. verify the extracted paths, digests and sizes
 */
export function validatePackage(options = {}) {
  const { dir, commit, channel = 'staging', tarBin = 'tar', publicKeyFile = null, repository = '', maxAgeMs } = options;
  const checks = [];
  const errors = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    if (!ok) errors.push(`${name}: ${detail}`);
    return ok;
  };

  if (!dir) throw new Error('a package directory is required');
  if (typeof commit !== 'string' || !SHA_RE.test(commit)) {
    throw new Error(`the commit must be a full 40-character lowercase SHA (got ${JSON.stringify(commit)})`);
  }
  if (!RELEASE_CHANNELS.includes(channel)) {
    throw new Error(`the channel must be ${RELEASE_CHANNELS.join(' or ')} (got ${JSON.stringify(channel)})`);
  }

  const manifestPath = path.join(dir, MANIFEST_NAME);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    record('manifest.json parses', true, manifestPath);
  } catch (error) {
    record('manifest.json parses', false, `${manifestPath}: ${error && error.message ? error.message : String(error)}`);
    return { ok: false, errors, checks, manifest: null, archive: null, extracted: false };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    record('manifest.json is an object', false, `${manifestPath} does not hold a manifest object`);
    return { ok: false, errors, checks, manifest: null, archive: null, extracted: false };
  }

  // The expected channel is checked before the general manifest rules so a
  // production package is never validated as if it were a staging one.
  record('channel matches the requested channel', manifest.channel === channel, `declared ${JSON.stringify(manifest.channel)}, expected ${JSON.stringify(channel)}`);

  let provenance = null;
  if (channel === PRODUCTION_CHANNEL) {
    if (!publicKeyFile) {
      record('production package has a trusted public key', false, `pass --release-public-key (${PROVENANCE_PUBLIC_KEY_FILE}) to verify a production package`);
    } else {
      try {
        provenance = { publicKey: fs.readFileSync(publicKeyFile, 'utf8'), repository, maxAgeMs };
        record('production package has a trusted public key', true, publicKeyFile);
      } catch (error) {
        record('production package has a trusted public key', false, `${publicKeyFile}: ${error && error.message ? error.message : String(error)}`);
      }
    }
  }

  const verdict = validateManifest(manifest, commit, { provenance, allowStaging: channel !== PRODUCTION_CHANNEL });
  record('manifest passes the agent manifest rules', verdict.ok, verdict.errors.join('; ') || 'format, commit, archive metadata, file list and channel are valid');

  if (channel !== PRODUCTION_CHANNEL) {
    record('staging package carries no production provenance', manifest.provenance === undefined, manifest.provenance === undefined ? 'no provenance block' : 'a staging package must not be signed');
  }

  /* Stage 2 — the archive is the file the manifest describes. */
  const archivePath = path.join(dir, ARCHIVE_NAME);
  let archive = null;
  if (!fs.existsSync(archivePath)) {
    record('archive exists', false, `${archivePath} is missing`);
    return { ok: false, errors, checks, manifest, archive: null, extracted: false };
  }
  const digest = sha256File(archivePath);
  const size = fs.statSync(archivePath).size;
  archive = { path: archivePath, sha256: digest, size };
  record('archive name is the expected one', manifest.archive && manifest.archive.name === ARCHIVE_NAME, `${ARCHIVE_NAME}`);
  record('archive sha256 matches the manifest', DIGEST_RE.test(String(manifest.archive && manifest.archive.sha256)) && manifest.archive.sha256 === digest, `${digest}`);
  record('archive size matches the manifest', manifest.archive && manifest.archive.size === size, `${size} bytes`);

  /* Stage 3 — every member is a plain file at a safe release path. */
  let members = null;
  try {
    members = inspectArchive(archivePath, tarBin);
    record('archive members are plain files', true, `${members.length} files, no links, traversal or special files`);
  } catch (error) {
    record('archive members are plain files', false, error && error.message ? error.message : String(error));
  }

  /* Stage 4 — the archive holds exactly the files the manifest lists. */
  const listed = Array.isArray(manifest.files) ? manifest.files : [];
  if (members) {
    const inArchive = new Set(members);
    const inManifest = new Set(listed.map((entry) => entry && entry.path));
    const missing = [...inManifest].filter((rel) => !inArchive.has(rel));
    const extra = members.filter((rel) => !inManifest.has(rel));
    record(
      'the archive holds exactly the files the manifest lists',
      missing.length === 0 && extra.length === 0,
      missing.length || extra.length ? `missing from the archive: ${missing.join(', ') || 'none'}; not in the manifest: ${extra.join(', ') || 'none'}` : `${members.length} files match`,
    );
  }

  /*
   * Stage 5 — the extraction gate. Unpacking is the only step that writes an
   * attacker-controlled archive to disk, so it is a hard prerequisite that
   * every check decidable from the package's own metadata has already passed.
   * A package that failed the manifest rules, its digest or size, member
   * inspection (a symbolic link, a special file, an unsafe path) or the
   * archive/manifest agreement is never handed to tar, and nothing is hashed
   * from a tree we refused to trust.
   */
  if (errors.length > 0) {
    record('the package is cleared for extraction', false, `extraction refused: ${errors.length} earlier check(s) failed, so nothing was extracted or hashed`);
    return { ok: false, errors, checks, manifest, archive, extracted: false };
  }

  /* Stage 6 — extract into a fresh isolated directory and verify the contents. */
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-validate-'));
  try {
    const tar = spawnSync(tarBin, ['-xzf', archivePath, '-C', extractDir], { encoding: 'utf8' });
    if (tar.error) throw new Error(`tar could not run: ${tar.error.message}`);
    if (tar.status !== 0) throw new Error(`tar failed (${tar.status}): ${(tar.stderr || '').trim().slice(0, 400)}`);
    const extracted = walkTree(extractDir);
    const listedPaths = listed.map((entry) => (entry && entry.path) || '').sort();
    record(
      'the extracted tree matches the manifest file list',
      extracted.length === listedPaths.length && extracted.every((rel, index) => rel === listedPaths[index]),
      `${extracted.length} files`,
    );

    const mismatched = [];
    for (const entry of listed) {
      if (!entry || typeof entry.path !== 'string') continue;
      if (pathProblem(entry.path)) {
        mismatched.push(`${entry.path}: unsafe path`);
        continue;
      }
      const target = path.join(extractDir, ...entry.path.split('/'));
      if (!fs.existsSync(target)) {
        mismatched.push(`${entry.path}: missing`);
        continue;
      }
      const actual = sha256File(target);
      const actualSize = fs.statSync(target).size;
      if (actual !== entry.sha256) mismatched.push(`${entry.path}: sha256 ${actual} does not match ${entry.sha256}`);
      if (actualSize !== entry.size) mismatched.push(`${entry.path}: size ${actualSize} does not match ${entry.size}`);
    }
    record('every file digest and size matches the manifest', mismatched.length === 0, mismatched.join('; ') || `${listed.length} files verified`);
  } catch (error) {
    record('every file digest and size matches the manifest', false, error && error.message ? error.message : String(error));
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }

  return { ok: errors.length === 0, errors, checks, manifest, archive, extracted: true };
}

/** Appends a Markdown result to a GitHub Actions job summary file. */
export function writeSummary(summaryFile, result, { commit, channel, coverage }) {
  const lines = [
    '### Local release package validation',
    '',
    `- Result: **${result.ok ? 'PASSED — VALIDATED LOCALLY; NOTHING WAS UPLOADED' : 'FAILED'}**`,
    `- Commit: \`${commit}\``,
    `- Channel: \`${channel}\`${channel === PRODUCTION_CHANNEL ? '' : ' (never production-eligible)'}`,
    `- Extraction: **${result.extracted ? 'the archive was unpacked for content verification' : 'refused — the archive was never unpacked'}**`,
  ];
  if (result.archive) {
    lines.push(`- Archive: \`${ARCHIVE_NAME}\` — ${result.manifest.fileCount ?? 'unknown'} files, ${result.archive.size} bytes, sha256 \`${result.archive.sha256}\``);
  }
  lines.push('', '| Check | Result | Detail |', '| --- | --- | --- |');
  for (const check of result.checks) {
    lines.push(`| ${check.name} | ${check.ok ? 'pass' : 'FAIL'} | ${String(check.detail).replace(/\|/g, '\\|')} |`);
  }
  if (result.errors.length > 0) {
    lines.push('', '**Problems**', '');
    for (const error of result.errors) lines.push(`- ${error}`);
  }
  lines.push('', coverage);
  fs.appendFileSync(summaryFile, `${lines.join('\n')}\n`);
}

const COVERAGE =
  'This run built and validated the package on the workflow runner only: it uploaded nothing, used no FTP credentials, and did not contact the production host, its agent, its cron or the production staging area. It does **not** test the real host agent or FTP transport — only the approved production publish workflow does.';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const [name, inline] = arg.slice(2).split('=');
    if (inline !== undefined) {
      args[name] = inline;
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[name] = next;
      index += 1;
    } else {
      args[name] = true;
    }
  }
  return args;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const commit = args.commit || process.env.GITHUB_SHA || '';
    const channel = typeof args.channel === 'string' ? args.channel : 'staging';
    const result = validatePackage({
      dir: typeof args.dir === 'string' ? args.dir : '',
      commit,
      channel,
      tarBin: args['tar-bin'] || 'tar',
      publicKeyFile: typeof args['release-public-key'] === 'string' ? args['release-public-key'] : null,
      repository: args.repository || process.env.GITHUB_REPOSITORY || '',
      maxAgeMs: args['max-age-ms'] ? Number(args['max-age-ms']) : undefined,
    });
    if (typeof args.summary === 'string') writeSummary(args.summary, result, { commit, channel, coverage: COVERAGE });
    process.stdout.write(
      `${JSON.stringify({
        ok: result.ok,
        commit,
        channel,
        files: result.manifest ? result.manifest.fileCount : 0,
        bytes: result.archive ? result.archive.size : 0,
        sha256: result.archive ? result.archive.sha256 : '',
        extracted: result.extracted,
        checks: result.checks,
        errors: result.errors,
      })}\n`,
    );
    if (!result.ok) {
      for (const error of result.errors) process.stderr.write(`validate-release-package: ${error}\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`validate-release-package: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
