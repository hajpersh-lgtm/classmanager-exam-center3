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
const path = require('node:path');
const crypto = require('node:crypto');

/** Directories that are never source, exactly as the packager skips them. */
const SKIPPED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'public',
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
 * Every tracked path in the commit, with its Git file mode and blob id.
 *
 * `ls-tree` of the commit is used rather than the index or a directory walk:
 * the index carries staged edits that are not in the commit, and a directory
 * walk carries whatever is on disk. Neither is the thing the archive claims to
 * describe — the commit is.
 */
function trackedFiles(root, ref = 'HEAD') {
  const raw = git(root, ['ls-tree', '-r', '-z', '--full-tree', ref]).toString('utf8');
  return raw
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode, type, oid] = line.slice(0, tab).split(' ');
      return { mode, type, oid, path: line.slice(tab + 1) };
    });
}

/** Git's own content id for a byte buffer. */
function blobSha1(data) {
  return crypto.createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
}

/**
 * The bytes of many blobs in one `git cat-file --batch` call. Reading them from
 * the object database is what keeps the verdict independent of the working
 * tree; one process serves the whole tree.
 */
function readBlobs(root, oids) {
  const unique = [...new Set(oids)];
  const out = new Map();
  if (!unique.length) return out;
  const raw = execFileSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: unique.join('\n') + '\n',
    maxBuffer: 512 * 1024 * 1024,
  });
  let cursor = 0;
  for (const oid of unique) {
    const newline = raw.indexOf(0x0a, cursor);
    if (newline < 0) throw new Error('git cat-file --batch returned no header for ' + oid);
    const header = raw.toString('utf8', cursor, newline).split(' ');
    if (header[1] !== 'blob') throw new Error('not a blob in the package tree: ' + oid + ' (' + header.join(' ') + ')');
    const size = Number(header[2]);
    const start = newline + 1;
    out.set(oid, raw.subarray(start, start + size));
    cursor = start + size + 1; // the record is followed by one newline
  }
  return out;
}

/** The blob id of one path in the commit, or null when it is not tracked there. */
function blobOidAt(root, filePath, ref = 'HEAD') {
  try {
    const oid = git(root, ['rev-parse', '--verify', '--quiet', ref + ':' + filePath]).toString('utf8').trim();
    return oid || null;
  } catch {
    return null;
  }
}

/** The bytes of one path in the commit. */
function blobAtCommit(root, filePath, ref = 'HEAD') {
  const oid = blobOidAt(root, filePath, ref);
  if (!oid) throw new Error('not tracked at ' + ref + ': ' + filePath);
  return readBlobs(root, [oid]).get(oid);
}

/**
 * What the archive must contain for `version`, as path -> blob id, plus the
 * tracked paths the release rules exclude and the rule that excluded each.
 *
 * `tracked` defaults to the commit's tree; every byte is read from that tree's
 * objects, so nothing here touches the working directory.
 */
function expectedForRelease(root, version, tracked = trackedFiles(root)) {
  const expected = new Map();
  const excluded = [];
  const wanted = [];

  for (const file of tracked) {
    if (file.type && file.type !== 'blob') {
      throw new Error('not a file in the package tree: ' + file.path + ' (' + file.type + ')');
    }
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
    wanted.push(file);
  }

  // The standalone build is added by the packager, never by the tree walk, so
  // it is expected under its package-root name.
  const standalone = 'Xdars_v' + version + '.html';
  const standaloneOid = blobOidAt(root, 'dist/' + standalone);
  if (!standaloneOid) {
    throw new Error('the standalone build is not tracked at HEAD: dist/' + standalone);
  }

  const blobs = readBlobs(root, wanted.map((file) => file.oid).concat([standaloneOid]));
  for (const file of wanted) expected.set(file.path, blobSha1(blobs.get(file.oid)));
  expected.set(standalone, blobSha1(blobs.get(standaloneOid)));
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
  readBlobs,
  blobOidAt,
  blobAtCommit,
  expectedForRelease,
  reconcile,
};
