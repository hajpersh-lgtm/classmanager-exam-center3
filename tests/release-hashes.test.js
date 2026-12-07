'use strict';
/*
 * Release artifact integrity: the committed manifest must describe the two
 * 3.0.0 artifacts exactly, and the files on disk must still hash to it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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
