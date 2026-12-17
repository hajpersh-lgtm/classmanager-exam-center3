#!/usr/bin/env node
'use strict';
/*
 * sharp native binding check — cPanel host and CI.
 *
 * What was measured (Node 24.24.0, sharp 0.35.6, libvips 8.18.8, linux-x64):
 *
 *  - The published @img/sharp-<platform> tarball stores its `.node` binding as
 *    0644. npm extracts every tarball entry with its stored mode masked by the
 *    installing process's umask, so `npm ci` yields 0644 under the usual umask
 *    022 and 0600 under a hardened umask 077 — the same install, a different
 *    mode, decided by the umask and not by sharp.
 *  - A `.node` binding is loaded with dlopen, which needs READ permission only.
 *    0644 therefore loads fine, including for a process owned by another user;
 *    0600 fails with ERR_DLOPEN_FAILED "…: Permission denied"; 0755 loads
 *    exactly like 0644 and adds nothing.
 *
 * So the mode to guarantee is "readable", not "executable". This check repairs
 * only the binding files sharp actually ships, and only by adding the read bits
 * (0600 -> 0644): never a recursive chmod, never an exec bit, never a write bit.
 * It then loads sharp and encodes a real image, so a host that cannot use the
 * binding fails the build with a diagnosis instead of at the first upload.
 *
 * Usage: node deploy/cpanel/verify-sharp-native.js [backendDir]
 */

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

/** The bits a binding must carry for any user to load it. */
const READ_BITS = 0o444;

const DEFAULT_BACKEND = path.resolve(__dirname, '..', '..', 'backend');

/** Every `.node` file sharp ships under a backend's node_modules, sorted. */
function nativeBindings(backendDir) {
  const found = [];
  const imgRoot = path.join(backendDir, 'node_modules', '@img');
  if (fs.existsSync(imgRoot)) {
    for (const scope of fs.readdirSync(imgRoot, { withFileTypes: true })) {
      if (!scope.isDirectory()) continue;
      const libDir = path.join(imgRoot, scope.name, 'lib');
      if (!fs.existsSync(libDir)) continue;
      for (const entry of fs.readdirSync(libDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.node')) found.push(path.join(libDir, entry.name));
      }
    }
  }
  const releaseDir = path.join(backendDir, 'node_modules', 'sharp', 'build', 'Release');
  if (fs.existsSync(releaseDir)) {
    for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.node')) found.push(path.join(releaseDir, entry.name));
    }
  }
  return found.sort();
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

function isReadableByAll(file) {
  return (modeOf(file) & READ_BITS) === READ_BITS;
}

/**
 * The message for a binding whose mode cannot be repaired because the file is
 * not owned by the user running the build. A raw `EPERM: operation not
 * permitted, chmod '<path>'` names none of the facts an operator needs, so this
 * states the file, its mode, its owner, the build uid and the errno, and then
 * the remedy: run the build as the user that owns the application files.
 */
function ownershipRepairError(file, before, stat, error) {
  const code = (error && error.code) || 'UNKNOWN';
  return (
    'cannot repair the sharp binding mode: ' + file +
    ' is mode ' + before.toString(8) + ' and owned by uid ' + stat.uid + ':' + stat.gid +
    ', but the build user is uid ' + process.getuid() + ' (' + code + ')' +
    ' — run the build as the user that owns the application files, then retry'
  );
}

/**
 * Adds only the missing read bits to one binding file. Returns what changed so
 * the caller can report it; a second call is a no-op. A binding owned by another
 * user cannot be chmodded by the build user, so that failure is reported with
 * the owner and the build uid instead of a bare errno.
 */
function repairReadMode(file) {
  const before = modeOf(file);
  if ((before & READ_BITS) === READ_BITS) return { file, before, after: before, changed: false };
  try {
    fs.chmodSync(file, before | READ_BITS);
  } catch (error) {
    throw new Error(ownershipRepairError(file, before, fs.statSync(file), error));
  }
  return { file, before, after: modeOf(file), changed: true };
}

function describe(file) {
  const stat = fs.statSync(file);
  return {
    path: file,
    mode: stat.mode & 0o777,
    uid: stat.uid,
    gid: stat.gid,
    readableByAll: (stat.mode & READ_BITS) === READ_BITS
  };
}

/** Directory modes along the binding's path, for a permission diagnosis. */
function directoryModes(file, backendDir) {
  const dirs = [];
  let dir = path.dirname(file);
  const stop = path.dirname(backendDir);
  while (dir.startsWith(stop) && dir !== stop) {
    dirs.push({ path: dir, mode: fs.statSync(dir).mode & 0o777 });
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

/**
 * Verifies that the installed sharp can really be used: the binding is readable,
 * sharp loads from this backend, and a real 1×1 encode succeeds.
 */
async function verify(backendDir = DEFAULT_BACKEND) {
  const bindings = nativeBindings(backendDir);
  if (!bindings.length) {
    throw new Error(
      'no sharp native binding under ' + path.join(backendDir, 'node_modules', '@img') +
        ' — install the API dependencies first (`npm ci` in backend/, which deploy/cpanel/build.sh runs)'
    );
  }

  const repaired = bindings.map(repairReadMode);
  const report = { backendDir, bindings: bindings.map(describe), repaired: repaired.filter((r) => r.changed) };

  const unreadable = report.bindings.filter((binding) => !binding.readableByAll);
  if (unreadable.length) {
    throw new Error(
      'the sharp binding is still not readable after repair: ' +
        unreadable.map((binding) => binding.path + ' (mode ' + binding.mode.toString(8) + ')').join(', ') +
        ' — it is owned by uid ' + unreadable[0].uid + ' and the build user is uid ' + process.getuid()
    );
  }

  const requireFromBackend = createRequire(path.join(backendDir, 'package.json'));
  let sharp;
  try {
    sharp = requireFromBackend('sharp');
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    if (error && error.code === 'MODULE_NOT_FOUND') {
      throw new Error('sharp is not installed in ' + backendDir + ' (run `npm ci` there first): ' + detail);
    }
    const hint = /Permission denied/i.test(detail)
      ? 'the binding is not readable by this user; rebuild as the user that runs the application'
      : 'this is not a mode problem: check the host glibc (2.28+) and CPU (SSE4.2) against sharp 0.35.x';
    throw new Error(
      'sharp failed to load from ' + backendDir + ': ' + detail + '\n  ' + hint +
        '\n  directories: ' +
        directoryModes(bindings[0], backendDir).map((dir) => dir.path + ' (' + dir.mode.toString(8) + ')').join(', ')
    );
  }

  // A binding that loads but cannot encode is still unusable; this also proves
  // libvips itself resolved, not just the JS wrapper.
  const encoded = await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .webp()
    .toBuffer();
  if (encoded.length < 12 || encoded.toString('latin1', 0, 4) !== 'RIFF' || encoded.toString('latin1', 8, 12) !== 'WEBP') {
    throw new Error('sharp loaded but produced no WebP output; the libvips build is not usable');
  }

  report.versions = { sharp: sharp.versions.sharp, vips: sharp.versions.vips, node: process.version };
  report.encodedBytes = encoded.length;
  return report;
}

async function main() {
  const backendDir = path.resolve(process.argv[2] || DEFAULT_BACKEND);
  try {
    const report = await verify(backendDir);
    for (const repair of report.repaired) {
      process.stdout.write(
        '==> repaired sharp binding mode ' + repair.before.toString(8) + ' -> ' + repair.after.toString(8) +
          ' (read bits only): ' + repair.file + '\n'
      );
    }
    for (const binding of report.bindings) {
      process.stdout.write(
        '==> sharp binding: ' + binding.path + ' (mode ' + binding.mode.toString(8) +
          ', owner ' + binding.uid + ':' + binding.gid + ')\n'
      );
    }
    process.stdout.write(
      '==> sharp ' + report.versions.sharp + ' with libvips ' + report.versions.vips +
        ' loads on node ' + report.versions.node + ' and encoded ' + report.encodedBytes + ' bytes\n'
    );
  } catch (error) {
    process.stderr.write('sharp native binding check failed: ' + error.message + '\n');
    process.exit(1);
  }
}

module.exports = {
  READ_BITS,
  nativeBindings,
  modeOf,
  isReadableByAll,
  ownershipRepairError,
  repairReadMode,
  describe,
  directoryModes,
  verify,
};

if (require.main === module) main();
