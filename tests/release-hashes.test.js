'use strict';
/*
 * Release artifact integrity: the committed manifest must describe the two
 * 3.0.0 artifacts exactly, the files on disk must still hash to it, and the ZIP
 * must carry the standalone HTML byte for byte — the three artifacts can never
 * disagree with each other.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const root = path.join(__dirname, '..');
const manifestPath = 'docs/RELEASE-3.0.0-SHA256SUMS';

function entries() {
  return fs
    .readFileSync(path.join(root, manifestPath), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [hash, file] = line.split(/\s+/);
      return { hash, file };
    });
}

test('the hash manifest names exactly the two 3.0.0 artifacts', () => {
  assert.deepEqual(
    entries().map((entry) => entry.file),
    ['dist/Xdars_v3.0.0.html', 'dist/xdars-3.0.0.zip']
  );
});

test('each artifact still matches its published SHA-256', () => {
  for (const { hash, file } of entries()) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
    assert.equal(actual, hash, `${file} does not match ${manifestPath}`);
  }
});

/* ------------------------------------------------------- the packaged HTML */

/*
 * The ZIP is a distribution container, so the executable it carries must be the
 * very file the manifest hashes. Reading the archive here uses only `zlib`, so
 * this runs wherever `node --test` runs — no unzip binary and no dependency.
 */
function zipEntries(buffer) {
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= 0 && offset > buffer.length - 22 - 0xffff; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.ok(eocd >= 0, 'the release ZIP ends with a central directory record');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const found = [];
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50, 'central directory entry signature');
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    found.push({
      name: buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength),
      method: buffer.readUInt16LE(cursor + 10),
      compressedSize: buffer.readUInt32LE(cursor + 20),
      localOffset: buffer.readUInt32LE(cursor + 42),
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return found;
}

function zipEntryData(buffer, entry) {
  assert.equal(buffer.readUInt32LE(entry.localOffset), 0x04034b50, `local header for ${entry.name}`);
  const nameLength = buffer.readUInt16LE(entry.localOffset + 26);
  const extraLength = buffer.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const raw = buffer.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return raw;
  assert.equal(entry.method, 8, `${entry.name} is stored or deflated`);
  return zlib.inflateRawSync(raw);
}

test('the release ZIP carries the standalone HTML byte for byte', () => {
  const zip = fs.readFileSync(path.join(root, 'dist', 'xdars-3.0.0.zip'));
  // The packager refuses any other `Xdars_v*.html` in the tree, so exactly one
  // executable HTML may travel in the archive.
  const executables = zipEntries(zip).filter((entry) => /(^|\/)(Xdars|ClassManager_Exam_Center)_v[^/]*\.html$/i.test(entry.name));
  assert.deepEqual(
    executables.map((entry) => entry.name),
    ['xdars-3.0.0/Xdars_v3.0.0.html'],
    'the package carries exactly one standalone HTML build'
  );

  const packaged = zipEntryData(zip, executables[0]);
  const standalone = fs.readFileSync(path.join(root, 'dist', 'Xdars_v3.0.0.html'));
  assert.equal(packaged.length, standalone.length, 'the packaged HTML has the published length');
  assert.ok(packaged.equals(standalone), 'the packaged HTML is the artifact the manifest hashes');
});

test('the release ZIP carries no repository metadata', () => {
  const zip = fs.readFileSync(path.join(root, 'dist', 'xdars-3.0.0.zip'));
  // A `.git` directory is the repository and a `.git` *file* is a worktree
  // pointer naming an absolute path on the build host: neither may be published.
  const metadata = zipEntries(zip)
    .map((entry) => entry.name)
    .filter((name) => name.split('/').slice(1).includes('.git'));
  assert.deepEqual(metadata, [], 'the package carries no .git directory or worktree pointer');
});
