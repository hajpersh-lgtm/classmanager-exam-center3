#!/usr/bin/env node
/*
 * Builds the source release ZIP for the current version.
 *
 * Exactly one executable artifact may ship: the standalone HTML produced by
 * build.mjs for the version in src/core/version.js. Any other
 * `Xdars_v*.html` or legacy `ClassManager_Exam_Center_v*.html` is refused, so
 * an old release can never slip back into the package.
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
const standalone = path.join(root, 'dist', htmlName);

const legacyPattern = /^(?:Xdars|ClassManager_Exam_Center)_v.*\.html$/i;
const skipDirs = new Set(['.git', 'node_modules', 'dist']);
const skipFiles = new Set(['.DS_Store']);

function fail(message) {
  process.stderr.write('Release package failed: ' + message + '\n');
  process.exit(1);
}

if (!fs.existsSync(standalone)) {
  fail('standalone build missing — run `node build.mjs` first (' + path.relative(root, standalone) + ')');
}

function collect(dir, prefix, out) {
  fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .forEach((entry) => {
      const full = path.join(dir, entry.name);
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      // A `.git` directory is the repository; a `.git` *file* is the worktree or
      // submodule pointer, and it names an absolute path on the build host.
      // Neither is source content, so neither may be packaged: building from a
      // worktree used to ship `gitdir: /home/...` inside the release ZIP.
      if (skipDirs.has(entry.name) || skipFiles.has(entry.name)) return;
      if (entry.isDirectory()) {
        collect(full, rel, out);
        return;
      }
      if (legacyPattern.test(entry.name) && entry.name !== htmlName) {
        fail('legacy executable in the package tree: ' + rel);
      }
      if (legacyPattern.test(entry.name) && entry.name === htmlName) {
        fail('stray root-level build output: ' + rel + ' (dist/ is the only build location)');
      }
      out.push({ name: releaseName + '/' + rel, data: fs.readFileSync(full) });
    });
}

const files = [];
collect(root, '', files);
files.push({ name: releaseName + '/' + htmlName, data: fs.readFileSync(standalone) });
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

const out = path.join(root, 'dist', releaseName + '.zip');
fs.writeFileSync(out, Buffer.concat([localPart, centralPart, eocd]));

const htmlFiles = files.filter((file) => /\.html?$/i.test(file.name)).map((file) => path.basename(file.name));
process.stdout.write(
  'Packaged ' + path.relative(root, out) + ' (' + files.length + ' files, standalone build: ' + htmlName +
    ', HTML files: ' + htmlFiles.join(', ') + ')\n'
);
