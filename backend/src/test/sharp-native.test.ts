import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * The installed sharp binding on this host, checked the way the cPanel build
 * checks it.
 *
 * npm extracts the published @img/sharp-<platform> tarball with its stored mode
 * (0644) masked by the installing umask, so a hardened umask 077 silently
 * installs the binding 0600 — which dlopen cannot read ("Permission denied"),
 * while 0644 loads fine for any user and 0755 adds nothing. The release build
 * therefore requires the read bits, never the exec bit, and proves the binding
 * by encoding a real image. This test asserts that contract on the same install
 * the suite runs against, so CI on Linux covers it on every run.
 */
const backendDir = path.resolve(__dirname, '..', '..');
const verify = createRequire(__filename)(path.join(backendDir, '..', 'deploy', 'cpanel', 'verify-sharp-native.js'));

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-sharp-backend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the installed sharp ships a native binding that every user can read', () => {
  const bindings = verify.nativeBindings(backendDir);
  assert.ok(bindings.length > 0, 'npm ci installs a @img/sharp-<platform> binding');
  for (const binding of bindings) {
    const info = verify.describe(binding);
    assert.equal(info.readableByAll, true, `${binding} carries the read bits (mode ${info.mode.toString(8)})`);
    assert.equal(info.mode & 0o111, 0, `${binding} needs no exec bit`);
  }
});

test('sharp loads from this backend and really encodes an image', async () => {
  const report = await verify.verify(backendDir);
  assert.match(report.versions.sharp, /^\d+\.\d+\.\d+/, 'sharp reports its own version');
  assert.match(report.versions.vips, /^\d+\.\d+\.\d+/, 'libvips reports its own version');
  assert.equal(report.versions.node, process.version);
  assert.ok(report.encodedBytes > 12, 'a 1×1 WebP was produced, so libvips resolved too');
  assert.deepEqual(report.repaired, [], 'a clean install needs no repair');
});

test('a binding installed with a hardened umask is repaired by read bits only', (t) => {
  const dir = tempDir(t);
  const binding = path.join(dir, 'lib', 'sharp-linux-x64.node');
  fs.mkdirSync(path.dirname(binding), { recursive: true });
  fs.writeFileSync(binding, 'not really an addon');
  fs.chmodSync(binding, 0o600);

  const repair = verify.repairReadMode(binding);
  assert.deepEqual(
    { before: repair.before, after: repair.after, changed: repair.changed },
    { before: 0o600, after: 0o644, changed: true }
  );
  assert.equal(fs.statSync(binding).mode & 0o111, 0, 'the repair never adds an exec bit');
  assert.equal(verify.repairReadMode(binding).changed, false, 'a second run changes nothing');
});
