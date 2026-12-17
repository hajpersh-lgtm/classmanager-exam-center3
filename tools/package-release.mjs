#!/usr/bin/env node
/*
 * Builds the source release ZIP for the current version.
 *
 * Exactly one executable artifact may ship: the standalone HTML produced by
 * build.mjs for the version in src/core/version.js. Any other
 * `Xdars_v*.html` or legacy `ClassManager_Exam_Center_v*.html` is refused, so
 * an old release can never slip back into the package.
 *
 * The package also carries its own security rules: local secrets, key material,
 * dumps, backups, logs and symlinks never ship (see "what may never ship"
 * below). Those rules are explicit and independent of `.gitignore`.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionSource = fs.readFileSync(path.join(root, 'src', 'core', 'version.js'), 'utf8');
const versionMatch = versionSource.match(/CM\.VERSION\s*=\s*'([^']+)'/);
if (!versionMatch) fail('CM.VERSION not found in src/core/version.js');
const version = versionMatch[1];
if (version !== pkg.version) {
  fail('version mismatch: package.json ' + pkg.version + ' vs src/core/version.js ' + version);
}
const releaseName = 'xdars-' + version;
const htmlName = 'Xdars_v' + version + '.html';
const distDir = path.join(root, 'dist');
const standalone = path.join(distDir, htmlName);

const legacyPattern = /^(?:Xdars|ClassManager_Exam_Center)_v.*\.html$/i;

/*
 * The current release's SHA-256 manifest names the ZIP itself, so it can never
 * travel inside that ZIP: the archive would have to contain its own final hash,
 * and any manifest written before the last byte of the archive is stale by
 * construction. It therefore stays outside the package, beside the archive, as
 * the authoritative record of both artifact hashes. An older release's manifest
 * keeps shipping — its hashes refer to files that are not in this package and
 * cannot go stale here.
 */
const currentManifest = 'docs/RELEASE-' + version + '-SHA256SUMS';
const realRoot = fs.realpathSync(root);

/* ------------------------------------------------------ what may never ship */
/*
 * `.gitignore` is NOT the boundary here. It answers "does git track this?", which
 * is a different question from "is this safe to hand to an operator?", and it is
 * edited for other reasons. The release package therefore carries its own
 * explicit rules, listed below with the reason each one exists. They are name-
 * and suffix-based so a reviewer can read them, and narrow enough that no
 * application source or required release file is caught: nothing tracked in this
 * repository matches them, and `tests/package-release-security.test.js` proves
 * both directions on a throwaway fixture.
 */

// Directories that are never source: the repository itself, installed
// dependencies, build output, editor/tool caches and local runtime folders.
// `public/` is generated build output: `tools/build-frontend.mjs` writes the
// minified production bundle there and the cPanel deploy builds it on the host,
// so a developer who ran that build before packaging used to ship a second,
// stale copy of the frontend inside the release ZIP. It is `.gitignore`d and no
// tracked file lives under it; the release carries the source it is built from.
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'public',
  '.vscode', '.idea', '.cache', '.venv', 'venv',
  'coverage', '.nyc_output', 'tmp', '.tmp', 'logs', 'backups',
]);

// Committed templates are documentation, not secrets: `.env.example` and
// `.env.production.example` ship so an operator can see which keys to set.
const isEnvTemplate = (name) => /^\.env(\..+)?\.example$/i.test(name);

// Every other dotenv file is a local secret store: `.env`, `.env.local`,
// `.env.production`, `.env.staging`, … (the templates above are exempt).
const isEnvSecret = (name) => /^\.env(\..*)?$/i.test(name) && !isEnvTemplate(name);

// Private keys and credential stores, by exact name.
const SECRET_NAMES = new Set([
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.netrc', '.git-credentials',
  '.pgpass', '.htpasswd', '.envrc', '.dockerconfigjson',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'credentials.json', 'service-account.json',
  'secrets.yml', 'secrets.yaml', 'secrets.json', 'secrets.toml',
]);

// …and by extension: key material, keystores and credential blobs.
const SECRET_SUFFIX = /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|kdbx|credentials)$/i;

// Local artifacts that never ship: database dumps, backup archives, logs and
// temporary files. No source file in this repository carries these extensions.
const LOCAL_ARTIFACT_SUFFIX =
  /\.(sql|dump|bak|backup|old|orig|rej|swp|swo|tmp|temp|log|sqlite|sqlite3|db|zip|tar|tgz|tar\.gz|gz|7z|rar|bz2|xz)$/i;

// Returns why a file name may not ship, or null when it may.
function exclusionReason(name) {
  // A committed template is documentation, never a secret.
  if (isEnvTemplate(name)) return null;
  if (isEnvSecret(name)) return 'an environment file that carries local secrets';
  if (SECRET_NAMES.has(name.toLowerCase())) return 'a credential or private-key file';
  if (SECRET_SUFFIX.test(name)) return 'private-key or credential material';
  if (LOCAL_ARTIFACT_SUFFIX.test(name)) return 'a local dump, backup, log or temporary file';
  return null;
}

function fail(message) {
  process.stderr.write('Release package failed: ' + message + '\n');
  process.exit(1);
}

/*
 * The standalone build is added to the archive directly, never through the tree
 * walk, so it gets its own containment check before a single byte is read.
 * `dist` must be a real directory and the HTML a real regular file, both
 * resolving inside the project: a symlink here would publish a file from outside
 * the checkout — a fake "standalone build" — as the release artifact.
 */
function lstatOrFail(target, label) {
  try {
    return fs.lstatSync(target);
  } catch {
    return fail(label + ' is missing — run `node build.mjs` first (' + path.relative(root, target) + ')');
  }
}

const distStat = lstatOrFail(distDir, 'the dist/ directory');
if (distStat.isSymbolicLink() || !distStat.isDirectory()) {
  fail('dist/ must be a real directory, not a symlink or special file');
}
const standaloneStat = lstatOrFail(standalone, 'the standalone build');
if (standaloneStat.isSymbolicLink() || !standaloneStat.isFile()) {
  fail('the standalone build must be a real regular file, not a symlink: ' + path.relative(root, standalone));
}
const realDist = fs.realpathSync(distDir);
if (realDist !== realRoot && !realDist.startsWith(realRoot + path.sep)) {
  fail('dist/ resolves outside the project root');
}
const standaloneReal = fs.realpathSync(standalone);
if (!standaloneReal.startsWith(realRoot + path.sep)) {
  fail('the standalone build resolves outside the project root');
}

function collect(dir, prefix, out, skipped) {
  fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .forEach((entry) => {
      const full = path.join(dir, entry.name);
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      // A symlink is not source content: following it can pull a file from
      // outside the project (a home directory, `/etc`, another checkout) into the
      // published ZIP, and its target path is host-specific. Refuse it instead of
      // following it, for file and directory links alike. This check runs BEFORE
      // the skip list on purpose: a link named `.git`, `node_modules`, `dist`,
      // `tmp`, `logs` or `backups` used to be skipped silently, which let an
      // excluded *name* hide a link to somewhere else.
      if (entry.isSymbolicLink()) {
        fail('symlink in the package tree: ' + rel + ' (refusing to follow it into the release)');
      }
      // A `.git` directory is the repository; a `.git` *file* is the worktree or
      // submodule pointer, and it names an absolute path on the build host.
      // Neither is source content, so neither may be packaged: building from a
      // worktree used to ship `gitdir: /home/...` inside the release ZIP.
      // Nothing inside a skipped directory is read, so nothing in it is followed.
      if (SKIP_DIRS.has(entry.name)) return;
      if (entry.isDirectory()) {
        collect(full, rel, out, skipped);
        return;
      }
      // The manifest that names this ZIP never ships inside it (see above).
      if (rel === currentManifest) {
        skipped.push(rel + ' (the release manifest names the ZIP itself; it ships beside the archive)');
        return;
      }
      const reason = exclusionReason(entry.name);
      if (reason) {
        skipped.push(rel + ' (' + reason + ')');
        return;
      }
      if (legacyPattern.test(entry.name) && entry.name !== htmlName) {
        fail('legacy executable in the package tree: ' + rel);
      }
      if (legacyPattern.test(entry.name) && entry.name === htmlName) {
        fail('stray root-level build output: ' + rel + ' (dist/ is the only build location)');
      }
      // Defence in depth: even a regular file must really live under the package
      // root, so a mount or link can never contribute a path from elsewhere.
      const real = fs.realpathSync(full);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        fail('path outside the package root: ' + rel);
      }
      out.push({ name: releaseName + '/' + rel, data: fs.readFileSync(full) });
    });
}

const files = [];
const skipped = [];
collect(root, '', files, skipped);
files.push({ name: releaseName + '/' + htmlName, data: fs.readFileSync(standaloneReal) });
files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

const locals = [];
const centrals = [];
let offset = 0;

files.forEach((file) => {
  const raw = file.data;
  const payload = zlib.deflateRawSync(raw);
  const crc = crc32(raw);
  const nameBuf = Buffer.from(file.name, 'utf8');

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  locals.push(local, nameBuf, payload);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(offset, 42);
  centrals.push(central, nameBuf);

  offset += local.length + nameBuf.length + payload.length;
});

const localPart = Buffer.concat(locals);
const centralPart = Buffer.concat(centrals);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(centralPart.length, 12);
eocd.writeUInt32LE(localPart.length, 16);
eocd.writeUInt16LE(0, 20);

const out = path.join(distDir, releaseName + '.zip');
fs.writeFileSync(out, Buffer.concat([localPart, centralPart, eocd]));

const htmlFiles = files.filter((file) => /\.html?$/i.test(file.name)).map((file) => path.basename(file.name));
process.stdout.write(
  'Packaged ' + path.relative(root, out) + ' (' + files.length + ' files, standalone build: ' + htmlName +
    ', HTML files: ' + htmlFiles.join(', ') + ')\n'
);
// Names and reasons only: the content of an excluded file is never read, so it
// can never reach the log either.
if (skipped.length) {
  process.stdout.write(
    'Excluded ' + skipped.length + ' local-only path(s) that never ship:\n' +
      skipped.map((item) => '  - ' + item + '\n').join('')
  );
}
