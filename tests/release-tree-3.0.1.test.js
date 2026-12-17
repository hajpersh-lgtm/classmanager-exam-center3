'use strict';
/*
 * The 3.0.1 release ZIP against the Git tree it ships beside.
 *
 * tests/release-hashes-3.0.1.test.js proves the ZIP matches its manifest; this
 * file proves the ZIP matches the *source*, file by file and byte for byte:
 * a tracked file added, removed or changed since the archive was built fails
 * here, and so does anything the archive carries that the tree does not.
 *
 * The tree is read from the commit object (git ls-tree HEAD), never the index
 * and never the working directory, so a staged or unstaged edit can neither
 * hide a stale archive nor fail the check for the wrong reason. The comparison
 * itself is exercised against synthetic archives below, so each failure mode is
 * proven rather than assumed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { readZip } = require('./support/zip-read');
const tree = require('./support/release-tree');

const root = path.join(__dirname, '..');
const VERSION = '3.0.1';
// The release package is built from this approved source commit. The PR that
// approves the release gate adds workflow/docs/tests after that source snapshot;
// those governance files must not be expected inside the already-built app ZIP.
const RELEASE_SOURCE_COMMIT = 'e4dde1b43dd89c80c359738a002eb44455cb4857';
const PREFIX = 'xdars-' + VERSION + '/';
const STANDALONE = 'Xdars_v' + VERSION + '.html';
const zipPath = path.join(root, 'dist', 'xdars-' + VERSION + '.zip');

// ---------------------------------------------------------------- comparison
// These prove the checker itself before it is trusted with the real archive.

function fixture() {
  const expected = new Map([
    ['app.js', tree.blobSha1(Buffer.from('the app'))],
    ['docs/guide.md', tree.blobSha1(Buffer.from('the guide'))],
  ]);
  const entries = [
    { name: PREFIX + 'app.js', data: Buffer.from('the app') },
    { name: PREFIX + 'docs/guide.md', data: Buffer.from('the guide') },
  ];
  return { expected, entries };
}

test('an archive that matches the tree reports nothing', () => {
  const { expected, entries } = fixture();
  const result = tree.reconcile(expected, entries, PREFIX);
  assert.deepEqual(result, { extra: [], missing: [], differing: [], matched: ['app.js', 'docs/guide.md'] });
});

test('a file the tree does not have is reported as extra', () => {
  const { expected, entries } = fixture();
  const result = tree.reconcile(expected, [...entries, { name: PREFIX + 'leftover.tmp', data: Buffer.from('x') }], PREFIX);
  assert.deepEqual(result.extra, ['leftover.tmp']);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.differing, []);
});

test('a tracked file the archive lost is reported as missing', () => {
  const { expected, entries } = fixture();
  const result = tree.reconcile(expected, entries.slice(0, 1), PREFIX);
  assert.deepEqual(result.missing, ['docs/guide.md']);
  assert.deepEqual(result.extra, []);
  assert.deepEqual(result.differing, []);
});

test('a single changed byte is reported as a difference', () => {
  const { expected, entries } = fixture();
  const changed = entries.map((entry) =>
    entry.name === PREFIX + 'app.js' ? { name: entry.name, data: Buffer.from('the apP') } : entry
  );
  const result = tree.reconcile(expected, changed, PREFIX);
  assert.deepEqual(result.differing, ['app.js']);
  assert.deepEqual(result.extra, []);
  assert.deepEqual(result.missing, []);
});

test('an entry outside the package directory, or escaping it, is never accepted', () => {
  const { expected, entries } = fixture();
  const result = tree.reconcile(
    expected,
    [...entries, { name: 'app.js', data: Buffer.from('the app') }, { name: PREFIX + '../app.js', data: Buffer.from('the app') }],
    PREFIX
  );
  assert.deepEqual(result.extra, ['../app.js', 'app.js']);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.differing, []);
});

// ------------------------------------------------------------------- the ZIP
// The real archive, checked against the commit it sits in.

const skip = tree.gitAvailable(root) ? false : 'git is not available in this environment';

test('the expected tree comes from the commit, never from the working tree', { skip }, () => {
  const tracked = tree.trackedFiles(root);
  const readme = tracked.find((file) => file.path === 'README.md');
  assert.ok(readme, 'README.md is tracked at HEAD');
  // A path that exists in the commit but nowhere on disk: an expectation read
  // from the working tree would fail here (or silently compare the wrong bytes).
  const { expected } = tree.expectedForRelease(root, VERSION, [
    { mode: readme.mode, type: readme.type, oid: readme.oid, path: 'not-on-disk/readme.md' }
  ]);
  assert.equal(
    expected.get('not-on-disk/readme.md'),
    tree.blobSha1(tree.blobAtCommit(root, 'README.md')),
    'the expected bytes are the commit object, not a file on disk'
  );
});

function load() {
  const entries = readZip(fs.readFileSync(zipPath));
  const sourceTree = tree.trackedFiles(root, RELEASE_SOURCE_COMMIT);
  const { expected, excluded } = tree.expectedForRelease(root, VERSION, sourceTree);
  return { entries, expected, excluded, result: tree.reconcile(expected, entries, PREFIX) };
}

test('the release ZIP matches the Git tree of this commit', { skip }, () => {
  const { result } = load();
  const head = tree.headCommit(root);
  assert.deepEqual(result.extra, [], 'the archive carries a file the tree does not have (commit ' + head + ')');
  assert.deepEqual(result.missing, [], 'the archive is missing a tracked file (commit ' + head + ')');
  assert.deepEqual(result.differing, [], 'the archive carries different bytes than the tree (commit ' + head + ')');
});

test('every tracked file ships exactly once and nothing else does', { skip }, () => {
  const { entries, expected, result } = load();
  assert.equal(result.matched.length, expected.size, 'every expected path was found with matching bytes');
  assert.equal(entries.length, expected.size, 'the archive has no entry beyond the expected set');
  const names = entries.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, 'no entry is stored twice');
});

test('the standalone HTML in the archive is the built artifact byte for byte', { skip }, () => {
  const { entries } = load();
  const packaged = entries.filter((entry) => entry.name === PREFIX + STANDALONE);
  assert.equal(packaged.length, 1, 'exactly one standalone build ships, under its package-root name');
  const built = fs.readFileSync(path.join(root, 'dist', STANDALONE));
  assert.ok(packaged[0].data.equals(built), 'the packaged HTML is the artifact in dist/, byte for byte');
  // index.html and the orbit preview are source files, not builds; only a
  // versioned standalone build is an executable artifact, and exactly one ships.
  const builds = entries
    .filter((entry) => /(^|\/)(Xdars|ClassManager_Exam_Center)_v[^/]*\.html$/i.test(entry.name))
    .map((entry) => entry.name);
  assert.deepEqual(builds, [PREFIX + STANDALONE], 'no other standalone build travels in the package');
});

test('no secret, credential, dump, backup or log ships', { skip }, () => {
  const { entries } = load();
  const offenders = entries
    .map((entry) => entry.name.slice(PREFIX.length))
    .map((file) => ({ file, reason: tree.neverShipReason(path.posix.basename(file)) }))
    .filter((item) => item.reason);
  assert.deepEqual(offenders, [], 'a release archive may not carry local secrets or artifacts');
});

test('no build output, dependency tree, repository metadata or runtime folder ships', { skip }, () => {
  const { entries } = load();
  const offenders = entries
    .map((entry) => entry.name.slice(PREFIX.length))
    .filter((file) => file.split('/').some((segment) => tree.SKIPPED_DIRS.has(segment)));
  assert.deepEqual(offenders, [], 'skipped directories are never packaged');
});

test('the archive does not carry the manifest that names it', { skip }, () => {
  const { entries } = load();
  const manifest = tree.currentManifest(VERSION);
  assert.equal(
    entries.some((entry) => entry.name === PREFIX + manifest),
    false,
    'a manifest inside the archive could only hold a stale hash of the archive itself'
  );
});

test('every exclusion is one of the two explicit release rules', { skip }, () => {
  const { excluded } = load();
  const neverShip = excluded.filter((item) => item.rule === tree.RULE_NEVER_SHIP);
  assert.deepEqual(
    neverShip,
    [],
    'a tracked file that the release rules call secret or local is tracked in Git at all — fix the repository, not the package'
  );
  const rules = new Set(excluded.map((item) => item.rule));
  for (const rule of rules) {
    assert.ok(
      [tree.RULE_SKIPPED_DIRECTORY, tree.RULE_CURRENT_MANIFEST].includes(rule),
      'unexpected exclusion rule: ' + rule
    );
  }
  // Only build output is excluded by the directory rule today; anything else
  // would be a tracked file silently dropped from the release.
  const directories = new Set(
    excluded.filter((item) => item.rule === tree.RULE_SKIPPED_DIRECTORY).map((item) => item.path.split('/')[0])
  );
  assert.deepEqual([...directories].sort(), ['dist']);
  assert.deepEqual(
    excluded.filter((item) => item.rule === tree.RULE_CURRENT_MANIFEST).map((item) => item.path),
    [tree.currentManifest(VERSION)]
  );
});
