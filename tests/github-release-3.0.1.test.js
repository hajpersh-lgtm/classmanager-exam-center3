'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'github-release.mjs');
const COMMIT = 'e4dde1b43dd89c80c359738a002eb44455cb4857';
const HTML = 'dist/Xdars_v3.0.1.html';
const ZIP = 'dist/xdars-3.0.1.zip';
const HTML_SHA = '241829be1a607f54e885558ea521f9eb62090f16af02b0e03b26211c241e3b52';
const ZIP_SHA = 'ca9504c0c83357a04d68e002002a9459fc87402a5cf51a63aa3d67cfc71787eb';

test('3.0.1 is approved only for the merged, reviewed main commit and its committed artifacts', async () => {
  const gate = await import(pathToFileURL(TOOL).href);
  const record = gate.APPROVED_RELEASES['3.0.1'];
  assert.ok(record);
  assert.equal(record.commit, COMMIT);
  assert.equal(record.manifest, 'docs/RELEASE-3.0.1-SHA256SUMS');
  assert.deepEqual(record.artifacts.map(({ path, sha256 }) => [path, sha256]), [
    [HTML, HTML_SHA],
    [ZIP, ZIP_SHA],
  ]);

  const actual = record.artifacts.map(({ path: file }) => ({
    path: file,
    exists: fs.existsSync(path.join(root, file)),
    sha256: createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'),
  }));
  assert.deepEqual(actual, [
    { path: HTML, exists: true, sha256: HTML_SHA },
    { path: ZIP, exists: true, sha256: ZIP_SHA },
  ]);

  const manifest = fs.readFileSync(path.join(root, record.manifest), 'utf8');
  assert.deepEqual(gate.validateManifest({ version: '3.0.1', manifestText: manifest }), []);
  assert.deepEqual(gate.validateCommit({
    version: '3.0.1', expectedCommitSha: COMMIT, headSha: COMMIT,
  }), []);
  assert.equal(gate.tagFor('3.0.1'), 'v3.0.1');
  assert.match(gate.releaseNotes({ version: '3.0.1' }), new RegExp(COMMIT));
});

test('3.0.0 release record remains immutable when 3.0.1 is approved', async () => {
  const gate = await import(pathToFileURL(TOOL).href);
  assert.equal(gate.APPROVED_RELEASES['3.0.0'].commit, '68c062562459320064ebd8e56a9f20ceada70660');
  assert.equal(gate.APPROVED_RELEASES['3.0.0'].manifest, 'docs/RELEASE-3.0.0-SHA256SUMS');
});
