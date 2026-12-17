'use strict';
/*
 * Release ZIP versus Git tree.
 *
 * `tools/package-release.mjs` builds the archive by walking the working tree, so
 * nothing in the repository proves the committed ZIP still describes the commit
 * it sits next to — that is exactly how a ZIP built before a CI change shipped a
 * stale `.github/workflows/ci.yml`. This module states the expected contents
 * from the Git tree instead: every tracked path ships, except the paths the
 * release rules exclude on purpose, plus the standalone build.
 *
 * Comparison is by Git blob id (sha1 of "blob <length>\0<bytes>"), so a file
 * that differs in a single byte is reported, and no file has to be copied.
 *
 * The rules below mirror the explicit list in tools/package-release.mjs. They
 * are repeated rather than imported because that script runs as a program, and
 * a drift between the two is itself a failure the release test reports.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** Directories that are never source, exactly as the packager skips them. */
const SKIPPED_DIRS = new Set([
  '.git', 'node_modules', 'dist',
  '.vscode', '.idea', '.cache', '.venv', 'venv',
  'coverage', '.nyc_output', 'tmp', '.tmp', 'logs', 'backups',
]);

/** Why a path may be absent from the archive. Only these two are expected. */
const RULE_SKIPPED_DIRECTORY = 'skipped-directory';
const RULE_CURRENT_MANIFEST = 'current-manifest';
const RULE_NEVER_SHIP = 'never-ship';

const REASON_SKIPPED_DIRECTORY = 'a build-output, dependency or local-runtime directory';
const REASON_CURRENT_MANIFEST = 'the release manifest that names the ZIP itself';

// Committed templates are documentation, not secrets (mirrors the packager).
const isEnvTemplate = (name) => /^\.env(\..+)?\.example$/i.test(name);
const isEnvSecret = (name) => /^\.env(\..*)?$/i.test(name) && !isEnvTemplate(name);

const SECRET_NAMES = new Set([
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.netrc', '.git-credentials',
  '.pgpass', '.htpasswd', '.envrc', '.dockerconfigjson',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'credentials.json', 'service-account.json',
  'secrets.yml', 'secrets.yaml', 'secrets.json', 'secrets.toml',
]);

const SECRET_SUFFIX = /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|kdbx|credentials)$/i;
const LOCAL_ARTIFACT_SUFFIX =
  /\.(sql|dump|bak|backup|old|orig|rej|swp|swo|tmp|temp|log|sqlite|sqlite3|db|zip|tar|tgz|tar\.gz|gz|7z|rar|bz2|xz)$/i;

/** Why a file name may never ship, or null when it may. */
function neverShipReason(name) {
  if (isEnvTemplate(name)) return null;
  if (isEnvSecret(name)) return 'an environment file that carries local secrets';
  if (SECRET_NAMES.has(name.toLowerCase())) return 'a credential or private-key file';
  if (SECRET_SUFFIX.test(name)) return 'private-key or credential material';
  if (LOCAL_ARTIFACT_SUFFIX.test(name)) return 'a local dump, backup, log or temporary file';
  return null;
}

function currentManifest(version) {
  return `docs/RELEASE-${version}-SHA256SUMS`;
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'buffer' });
}

/** True when this checkout can answer questions about its own tree. */
function gitAvailable(root) {
  try {
    git(root, ['rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

function headCommit(root) {
  return git(root, ['rev-parse', 'HEAD']).toString('utf8').trim();
}

/**
 * Every tracked path with its Git file mode. The index is used rather than a
 * directory walk so untracked files can never be mistaken for release content;
 * in a clean CI checkout the index is exactly the checked-out commit.
 */
function trackedFiles(root) {
  const raw = git(root, ['ls-files', '-s', '-z']).toString('utf8');
  return raw
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode, , oid] = line.slice(0, tab).split(' ');
      return { mode, oid, path: line.slice(tab + 1) };
    });
}

/** Git's own content id for a byte buffer. */
function blobSha1(data) {
  return crypto.createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
}

/**
 * What the archive must contain for `version`, as path -> blob id, plus the
 * tracked paths the release rules exclude and the rule that excluded each.
 */
function expectedForRelease(root, version, tracked = trackedFiles(root)) {
  const expected = new Map();
  const excluded = [];

  for (const file of tracked) {
    if (file.mode === '120000') {
      throw new Error('tracked symlink in the package tree: ' + file.path + ' (the packager refuses to follow it)');
    }
    const segments = file.path.split('/');
    const skipped = segments.find((segment) => SKIPPED_DIRS.has(segment));
    if (skipped) {
      excluded.push({ path: file.path, rule: RULE_SKIPPED_DIRECTORY, reason: REASON_SKIPPED_DIRECTORY + ' (' + skipped + '/)' });
      continue;
    }
    if (file.path === currentManifest(version)) {
      excluded.push({ path: file.path, rule: RULE_CURRENT_MANIFEST, reason: REASON_CURRENT_MANIFEST });
      continue;
    }
    const reason = neverShipReason(path.posix.basename(file.path));
    if (reason) {
      excluded.push({ path: file.path, rule: RULE_NEVER_SHIP, reason });
      continue;
    }
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(root, file.path));
    } catch {
      throw new Error('tracked file is missing from the working tree: ' + file.path);
    }
    expected.set(file.path, blobSha1(bytes));
  }

  // The standalone build is added by the packager, never by the tree walk, so
  // it is expected under its package-root name.
  const standalone = 'Xdars_v' + version + '.html';
  expected.set(standalone, blobSha1(fs.readFileSync(path.join(root, 'dist', standalone))));
  return { expected, excluded };
}

/**
 * Compares the archive with the expected contents. `prefix` is the package
 * directory every entry must sit in (`xdars-<version>/`).
 */
function reconcile(expected, entries, prefix) {
  const extra = [];
  const differing = [];
  const matched = [];
  const seen = new Set();

  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) {
      extra.push(entry.name);
      continue;
    }
    const relative = entry.name.slice(prefix.length);
    const want = expected.get(relative);
    if (!want) {
      extra.push(relative);
      continue;
    }
    seen.add(relative);
    if (blobSha1(entry.data) === want) matched.push(relative);
    else differing.push(relative);
  }

  const missing = [...expected.keys()].filter((file) => !seen.has(file));
  return {
    extra: extra.sort(),
    missing: missing.sort(),
    differing: differing.sort(),
    matched: matched.sort(),
  };
}

module.exports = {
  SKIPPED_DIRS,
  RULE_SKIPPED_DIRECTORY,
  RULE_CURRENT_MANIFEST,
  RULE_NEVER_SHIP,
  neverShipReason,
  currentManifest,
  gitAvailable,
  headCommit,
  trackedFiles,
  blobSha1,
  expectedForRelease,
  reconcile,
};
