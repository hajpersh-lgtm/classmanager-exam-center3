'use strict';
/*
 * Release artifact integrity for 3.0.1.
 *
 * 3.0.0 is published and immutable, so it keeps its own manifest and its own
 * test (tests/release-hashes.test.js). This file guards the new release the same
 * way and adds the one rule the two releases share: 3.0.1 must be a separate
 * artifact pair, built from the same tree, and must never overwrite or re-hash
 * anything that belongs to 3.0.0.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { readZip } = require('./support/zip-read');

const root = path.join(__dirname, '..');
const manifestPath = 'docs/RELEASE-3.0.1-SHA256SUMS';
const htmlPath = 'dist/Xdars_v3.0.1.html';
const zipPath = 'dist/xdars-3.0.1.zip';

function entries(manifest) {
  return fs
    .readFileSync(path.join(root, manifest), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [hash, file] = line.split(/\s+/);
      return { hash, file };
    });
}

const sha256 = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');

test('the 3.0.1 manifest names exactly the two 3.0.1 artifacts', () => {
  assert.deepEqual(
    entries(manifestPath).map((entry) => entry.file),
    [htmlPath, zipPath]
  );
});

test('each 3.0.1 artifact matches its committed SHA-256', () => {
  for (const { hash, file } of entries(manifestPath)) {
    assert.match(hash, /^[0-9a-f]{64}$/, `${file} carries a full SHA-256`);
    assert.equal(sha256(file), hash, `${file} does not match ${manifestPath}`);
  }
});

test('the 3.0.1 manifest never mentions a 3.0.0 artifact', () => {
  const text = fs.readFileSync(path.join(root, manifestPath), 'utf8');
  assert.equal(text.includes('3.0.0'), false, 'a published 3.0.0 path may not appear in the 3.0.1 manifest');
});

test('the release ZIP carries the 3.0.1 standalone HTML byte for byte', () => {
  const packaged = readZip(fs.readFileSync(path.join(root, zipPath)));
  const executables = packaged.filter((entry) => /(^|\/)(Xdars|ClassManager_Exam_Center)_v[^/]*\.html$/i.test(entry.name));
  assert.deepEqual(
    executables.map((entry) => entry.name),
    ['xdars-3.0.1/Xdars_v3.0.1.html'],
    'the package carries exactly one standalone HTML build, and it is 3.0.1'
  );

  const standalone = fs.readFileSync(path.join(root, htmlPath));
  assert.equal(executables[0].data.length, standalone.length, 'the packaged HTML has the published length');
  assert.ok(executables[0].data.equals(standalone), 'the packaged HTML is the artifact the manifest hashes');
});

test('the 3.0.1 ZIP carries no repository metadata', () => {
  const metadata = readZip(fs.readFileSync(path.join(root, zipPath)))
    .map((entry) => entry.name)
    .filter((name) => name.split('/').slice(1).includes('.git'));
  assert.deepEqual(metadata, [], 'the package carries no .git directory or worktree pointer');
});

test('the 3.0.1 ZIP does not carry the manifest that names it', () => {
  const names = readZip(fs.readFileSync(path.join(root, zipPath))).map((entry) => entry.name);
  assert.equal(
    names.includes('xdars-3.0.1/docs/RELEASE-3.0.1-SHA256SUMS'),
    false,
    'a manifest inside the archive could only hold a stale hash of the archive itself'
  );
  // The external manifest is the single source of truth for both artifacts, so
  // the ZIP hash never has to be recorded by a file inside that ZIP.
  assert.deepEqual(
    entries(manifestPath).map((entry) => entry.file).sort(),
    [htmlPath, zipPath].sort()
  );
});

test('the published 3.0.0 artifacts are untouched by this release', () => {
  // 3.0.0 is immutable: its manifest and both its files must still hash exactly
  // as published, and 3.0.1 must be a genuinely different build.
  for (const { hash, file } of entries('docs/RELEASE-3.0.0-SHA256SUMS')) {
    assert.equal(sha256(file), hash, `${file} must still match its published 3.0.0 hash`);
  }
  assert.notEqual(sha256(htmlPath), sha256('dist/Xdars_v3.0.0.html'), '3.0.1 is a new standalone build');
  assert.notEqual(sha256(zipPath), sha256('dist/xdars-3.0.0.zip'), '3.0.1 is a new package');
});
