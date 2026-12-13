'use strict';
/*
 * The shared HTML5 package validator, exercised with the same ZIP writer the
 * CMQ tests use. These cases are the security-critical ones: path traversal,
 * disguised archives, blocked file types, limits and bridge detection.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../src/core/html5-package.js');
const { buildZip, entry } = require('./support/zip.js');

const BRIDGE_HTML = [
  '<!doctype html><html dir="rtl"><head>',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '</head><body><script>',
  'window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_started" }, "*");',
  'window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_completed" }, "*");',
  'window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_score", payload: { score: 1 } }, "*");',
  '</script></body></html>'
].join('\n');

function statusOf(report, id) {
  const row = report.checks.find((check) => check.id === id);
  return row ? row.status : null;
}

test('a valid ZIP with a bridge game passes', async () => {
  const zip = buildZip([
    entry('index.html', BRIDGE_HTML),
    entry('assets/app.js', 'console.log("ready");', { method: 8 }),
    entry('assets/style.css', 'body { margin: 0; }')
  ]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.entryPath, 'index.html');
  assert.equal(report.rootPrefix, '');
  assert.equal(statusOf(report, 'zip_integrity'), 'passed');
  assert.equal(statusOf(report, 'unsafe_paths'), 'passed');
  assert.equal(statusOf(report, 'file_types'), 'passed');
  assert.equal(statusOf(report, 'bridge'), 'passed');
  assert.equal(statusOf(report, 'bridge_events'), 'passed');
  assert.equal(statusOf(report, 'runtime_preview'), 'not_verifiable');
  assert.equal(report.files.length, 3);
});

test('a single wrapper folder is detected as the package root', async () => {
  const zip = buildZip([entry('my-game/index.html', BRIDGE_HTML), entry('my-game/game.js', 'x=1;')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, true);
  assert.equal(report.entryPath, 'my-game/index.html');
  assert.equal(report.rootPrefix, 'my-game/');
});

test('path traversal, absolute paths and dotfiles fail validation', async () => {
  const zip = buildZip([
    entry('index.html', BRIDGE_HTML),
    entry('../outside.html', '<html></html>'),
    entry('/absolute.js', 'x=1;'),
    entry('.env', 'SECRET=1')
  ]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, false);
  assert.equal(statusOf(report, 'unsafe_paths'), 'failed');
});

test('a package with two entries of the same name is refused', async () => {
  // Files are stored keyed by path, so a duplicate name makes the served
  // content depend on insertion order and the insert itself fails. The
  // validator refuses the package instead of silently dropping one entry.
  const zip = buildZip([
    entry('index.html', BRIDGE_HTML),
    entry('index.html', '<html><body>second copy</body></html>'),
    entry('INDEX.HTML', '<html><body>case variant</body></html>')
  ]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, false);
  assert.equal(statusOf(report, 'duplicate_entries'), 'failed');

  const read = await H.readFiles(zip);
  assert.equal(read.files.filter((file) => file.path.toLowerCase() === 'index.html').length, 1, 'one row per path');
});

test('executables and archives inside the package are rejected', async () => {
  const zip = buildZip([entry('index.html', BRIDGE_HTML), entry('setup.exe', 'MZ'), entry('inner.zip', 'PK')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, false);
  assert.equal(statusOf(report, 'file_types'), 'failed');
});

test('a package without index.html fails on the entry point', async () => {
  const zip = buildZip([entry('game/main.html', '<html></html>')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'none' });
  assert.equal(report.ok, false);
  assert.equal(statusOf(report, 'entry_html'), 'failed');
});

test('an oversized entry is rejected as a decompression bomb', async () => {
  const zip = buildZip([entry('index.html', BRIDGE_HTML), entry('huge.bin', 'x', { declaredSize: H.LIMITS.maxEntryBytes + 1 })]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, false);
  assert.equal(statusOf(report, 'zip_integrity'), 'failed');
});

test('too many files is rejected', async () => {
  const entries = [entry('index.html', BRIDGE_HTML)];
  for (let i = 0; i < H.LIMITS.maxEntries; i += 1) entries.push(entry('assets/f' + i + '.txt', 'x'));
  const report = await H.inspect(buildZip(entries), { kind: 'zip', resultMode: 'none' });
  assert.equal(report.ok, false);
});

test('missing local assets are a warning, not a silent pass', async () => {
  const html = BRIDGE_HTML.replace('</body>', '<img src="assets/missing.png"></body>');
  const report = await H.inspect(buildZip([entry('index.html', html)]), { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, true);
  assert.equal(statusOf(report, 'local_assets'), 'warning');
});

test('external resources are reported as a warning', async () => {
  const html = BRIDGE_HTML.replace('</body>', '<script src="https://cdn.example.com/lib.js"></script></body>');
  const report = await H.inspect(buildZip([entry('index.html', html)]), { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(statusOf(report, 'external_resources'), 'warning');
});

test('a self-reported game without the bridge cannot be published', async () => {
  const zip = buildZip([entry('index.html', '<html><body>hi</body></html>')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, false);
  assert.equal(statusOf(report, 'bridge'), 'failed');
});

test('a scoreless game may omit the bridge (warning only)', async () => {
  const zip = buildZip([entry('index.html', '<html><head><meta name="viewport" content="width=device-width"></head><body>hi</body></html>')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'none' });
  assert.equal(report.ok, true);
  assert.equal(statusOf(report, 'bridge'), 'warning');
});

test('a syntax error in an inline script is a warning', async () => {
  const html = BRIDGE_HTML.replace('</body>', '<script>function ( {</script></body>');
  const report = await H.inspect(buildZip([entry('index.html', html)]), { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(statusOf(report, 'js_syntax'), 'warning');
});

test('a standalone HTML file is validated without a ZIP', async () => {
  const report = await H.inspect(Buffer.from(BRIDGE_HTML), { kind: 'html', resultMode: 'self_reported' });
  assert.equal(report.ok, true);
  assert.equal(report.entryPath, 'index.html');
});

test('stored files stay inside the package root and keep safe paths', async () => {
  const zip = buildZip([entry('game/index.html', BRIDGE_HTML), entry('game/assets/a.js', 'x=1;')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  const read = await H.readFiles(zip);
  const files = H.extractable(report, read.files);
  assert.deepEqual(files.map((file) => file.path).sort(), ['assets/a.js', 'index.html']);
});

test('pathProblem rejects every unsafe shape', () => {
  assert.ok(H.pathProblem('../x'));
  assert.ok(H.pathProblem('/etc/passwd'));
  assert.ok(H.pathProblem('C:\\windows\\x'));
  assert.ok(H.pathProblem('a/./b'));
  assert.equal(H.pathProblem('a//b'), '', 'duplicate separators are normalized, not stored');
  assert.equal(H.normalizePath('a//b'), 'a/b');
  assert.ok(H.pathProblem('.hidden'));
  assert.equal(H.pathProblem('assets/app.js'), '');
});

test('the content type map covers the usual game assets', () => {
  assert.match(H.contentTypeFor('index.html'), /text\/html/);
  assert.match(H.contentTypeFor('a.js'), /javascript/);
  assert.match(H.contentTypeFor('a.woff2'), /font/);
  assert.equal(H.contentTypeFor('unknown.xyz'), 'application/octet-stream');
});

test('the ZIP parser refuses a file that is not a ZIP', async () => {
  const parsed = await H.parseZip(Buffer.from('not a zip archive at all, just text'));
  assert.ok(parsed.error);
  assert.equal(parsed.entries.length, 0);
});

test('limits are exported so the UI can enforce them before upload', () => {
  assert.ok(H.LIMITS.maxPackageBytes > 0);
  assert.ok(H.LIMITS.maxEntries > 0);
  assert.ok(H.LIMITS.maxTotalUncompressed >= H.LIMITS.maxPackageBytes);
});
