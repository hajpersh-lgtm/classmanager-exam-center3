'use strict';
/*
 * sharp native binding check — unit tests for the repair logic.
 *
 * These run without sharp installed (the frontend job installs only terser), so
 * they exercise the rules rather than a real install:
 *
 *  - only the binding files are touched, and only their read bits are added;
 *  - a mode that already carries the read bits is left alone (idempotent);
 *  - a neighbouring file keeps its mode (no recursive chmod);
 *  - the CLI refuses a backend with no binding, and reports the path it used.
 *
 * The real install (binding present, sharp loads, an image is encoded) is
 * asserted by backend/src/test/sharp-native.test.ts, where sharp is installed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const VERIFY = path.join(__dirname, '..', 'deploy', 'cpanel', 'verify-sharp-native.js');
const verify = require(VERIFY);

const modeOf = (file) => fs.statSync(file).mode & 0o777;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-sharp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(file, body, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, mode);
}

test('a 0600 binding is repaired to 0644 — read bits only, never exec', (t) => {
  const dir = tempDir(t);
  const binding = path.join(dir, 'lib', 'sharp-linux-x64.node');
  writeFile(binding, 'not really an addon', 0o600);

  const repair = verify.repairReadMode(binding);
  assert.equal(repair.before, 0o600);
  assert.equal(repair.after, 0o644);
  assert.equal(repair.changed, true);
  assert.equal(modeOf(binding), 0o644);
  assert.equal(repair.after & 0o111, 0, 'no exec bit is added: dlopen needs read, not execute');
  assert.equal(repair.after & 0o222, 0o200, 'no write bit is added for group or other');
});

test('a mode that already carries the read bits is left exactly as it was', (t) => {
  const dir = tempDir(t);
  const binding = path.join(dir, 'sharp-linux-x64.node');
  writeFile(binding, 'not really an addon', 0o644);
  assert.equal(verify.repairReadMode(binding).changed, false);
  assert.equal(modeOf(binding), 0o644);

  fs.chmodSync(binding, 0o755);
  assert.equal(verify.repairReadMode(binding).changed, false, 'a 0755 binding is not "repaired" either');
  assert.equal(modeOf(binding), 0o755);
});

test('the repair is idempotent', (t) => {
  const dir = tempDir(t);
  const binding = path.join(dir, 'sharp-linux-x64.node');
  writeFile(binding, 'not really an addon', 0o600);
  assert.equal(verify.repairReadMode(binding).changed, true);
  assert.equal(verify.repairReadMode(binding).changed, false);
  assert.equal(modeOf(binding), 0o644);
});

test('a neighbouring file keeps its mode — the repair is not recursive', (t) => {
  const dir = tempDir(t);
  const binding = path.join(dir, 'lib', 'sharp-linux-x64.node');
  const sibling = path.join(dir, 'lib', 'index.js');
  writeFile(binding, 'not really an addon', 0o600);
  writeFile(sibling, 'module.exports = {};', 0o600);

  verify.repairReadMode(binding);
  assert.equal(modeOf(binding), 0o644);
  assert.equal(modeOf(sibling), 0o600, 'an unrelated file in the same directory is untouched');
});

test('a repair that cannot chmod names the owner, mode and build uid, not a raw EPERM', () => {
  const file = '/home/app/backend/node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node';
  const stat = { uid: 1000, gid: 1000 };
  const error = Object.assign(new Error("EPERM: operation not permitted, chmod '" + file + "'"), { code: 'EPERM' });

  const message = verify.ownershipRepairError(file, 0o600, stat, error);
  assert.ok(message.includes(file), 'the message names the file');
  assert.match(message, /\bmode 600\b/, 'the octal mode is shown');
  assert.match(message, /uid 1000:1000/, 'the owner uid:gid is shown');
  assert.ok(message.includes('build user is uid ' + process.getuid()), 'the build uid is shown');
  assert.match(message, /EPERM/, 'the errno code is shown');
  assert.match(message, /run the build as the user that owns the application files/, 'the remedy is stated');
});

test('every .node sharp ships is found, and nothing else is', (t) => {
  const dir = tempDir(t);
  const img = path.join(dir, 'node_modules', '@img', 'sharp-linux-x64', 'lib', 'sharp-linux-x64.node');
  const fallback = path.join(dir, 'node_modules', 'sharp', 'build', 'Release', 'sharp.node');
  writeFile(img, 'a', 0o644);
  writeFile(fallback, 'b', 0o644);
  writeFile(path.join(dir, 'node_modules', '@img', 'sharp-linux-x64', 'lib', 'index.js'), 'c', 0o644);
  writeFile(path.join(dir, 'node_modules', 'sharp', 'package.json'), '{}', 0o644);

  assert.deepEqual(verify.nativeBindings(dir).sort(), [img, fallback].sort());
});

test('the CLI fails loudly when the backend has no sharp binding', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","version":"1.0.0"}');

  const run = spawnSync(process.execPath, [VERIFY, dir], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /no sharp native binding/);
  assert.match(run.stderr, /npm ci/);
  assert.equal(run.stdout, '');
});

test('the CLI names the backend it could not load sharp from', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
  // A binding that exists but is not a real addon: the check must repair its
  // mode first, then fail on the load — never claim success.
  const binding = path.join(dir, 'node_modules', '@img', 'sharp-linux-x64', 'lib', 'sharp-linux-x64.node');
  writeFile(binding, 'not really an addon', 0o600);

  const run = spawnSync(process.execPath, [VERIFY, dir], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(modeOf(binding), 0o644, 'the binding was made readable before the load was attempted');
  assert.match(run.stderr, /sharp is not installed in /);
  assert.ok(run.stderr.includes(dir), 'the message names the backend directory');
});

test('the repository checkout the script ships with is the one build.sh calls', () => {
  const build = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'cpanel', 'build.sh'), 'utf8');
  assert.match(build, /verify-sharp-native\.js/, 'deploy/cpanel/build.sh runs this check');
  assert.match(build, /umask 022/, 'the build pins the umask npm extracts the binding with');
});
