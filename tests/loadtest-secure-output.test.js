'use strict';
/*
 * Owner-only, atomic output for the seeder's credential files.
 *
 * `students.json` carries a national code and a password per student, so the
 * audit finding was that `OUT_DIR` and the files inside it inherited the process
 * umask: on a `0022` host that is a `0755` directory holding `0644` credentials,
 * readable and listable by every local account. The pins here:
 *
 *   1. `OUT_DIR` is created `0700`, and an existing, more permissive `OUT_DIR` —
 *      including a `0755` directory left by an earlier run — is tightened;
 *   2. `students.json` and `students-manifest.json` are written `0600`, and a
 *      pre-existing `0644` file is replaced rather than written through, so its
 *      mode is never inherited;
 *   3. writes are atomic: the content is staged in the same directory and
 *      renamed, so a failed write leaves the previous file intact and behind no
 *      partial or temporary file;
 *   4. an environment that can not enforce the modes (chmod silently ignored, as
 *      on FAT/exFAT or a permission-dropping mount) stops the run instead of
 *      falling back to an insecure mode;
 *   5. a path that can not be an output directory (a regular file) stops too.
 *
 * No test here prints or asserts on a national code or a password.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MODULE_URL = pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'secure-output.js')).href;

let secure = null;
const load = async () => {
  if (!secure) secure = await import(MODULE_URL);
  return secure;
};

const modeOf = (target) => fs.statSync(target).mode & 0o777;
const octal = (mode) => `0${mode.toString(8).padStart(3, '0')}`;
const tempFiles = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));

/** A throwaway parent directory; each case builds its OUT_DIR inside it. */
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-secure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a missing OUT_DIR is created owner-only, including its parents', async (t) => {
  const { ensureSecureDir, SECURE_DIR_MODE } = await load();
  const base = sandbox(t);
  const out = path.join(base, 'nested', 'r12');

  ensureSecureDir(out);

  assert.ok(fs.statSync(out).isDirectory());
  assert.equal(modeOf(out), SECURE_DIR_MODE, `OUT_DIR must be ${octal(SECURE_DIR_MODE)}, not ${octal(modeOf(out))}`);
  assert.equal(modeOf(out) & 0o077, 0, 'no group or other access at all');
});

test('an existing 0755 OUT_DIR is tightened instead of being used as-is', async (t) => {
  const { ensureSecureDir, SECURE_DIR_MODE } = await load();
  const base = sandbox(t);
  const out = path.join(base, 'r12');
  fs.mkdirSync(out);
  fs.chmodSync(out, 0o755);
  assert.equal(modeOf(out), 0o755, 'precondition: the directory starts world-readable');

  ensureSecureDir(out);

  assert.equal(modeOf(out), SECURE_DIR_MODE);
});

test('a path that is a regular file is refused as OUT_DIR', async (t) => {
  const { ensureSecureDir } = await load();
  const base = sandbox(t);
  const out = path.join(base, 'r12');
  fs.writeFileSync(out, 'not a directory');

  assert.throws(
    () => ensureSecureDir(out),
    (error) => {
      assert.match(error.message, /output directory/);
      assert.ok(error.message.includes(out), 'the message names the path');
      assert.match(error.message, /Nothing was written/);
      return true;
    }
  );
  assert.equal(fs.readFileSync(out, 'utf8'), 'not a directory', 'the file is left alone');
});

test('an OUT_DIR that is a symlink is refused and its target is left alone', async (t) => {
  const { ensureSecureDir } = await load();
  const base = sandbox(t);
  const target = path.join(base, 'shared');
  fs.mkdirSync(target);
  fs.chmodSync(target, 0o755);
  fs.writeFileSync(path.join(target, 'other-project.json'), '{}');
  const link = path.join(base, 'r12');
  fs.symlinkSync(target, link);

  assert.throws(
    () => ensureSecureDir(link),
    (error) => {
      assert.match(error.message, /symbolic link/);
      assert.ok(error.message.includes(link), 'the message names the link');
      assert.match(error.message, /no chmod was applied/);
      return true;
    }
  );

  assert.equal(modeOf(target), 0o755, 'the linked directory keeps its mode');
  assert.deepEqual(fs.readdirSync(target), ['other-project.json'], 'the linked directory keeps its content');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link is not replaced either');
});

test('a symlinked parent of OUT_DIR is refused too', async (t) => {
  const { ensureSecureDir } = await load();
  const base = sandbox(t);
  const real = path.join(base, 'real');
  fs.mkdirSync(real);
  fs.chmodSync(real, 0o755);
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link);

  assert.throws(
    () => ensureSecureDir(path.join(link, 'r12')),
    (error) => {
      assert.match(error.message, /symbolic link/);
      assert.ok(error.message.includes(link), 'the message names the symlinked component');
      return true;
    }
  );

  assert.equal(modeOf(real), 0o755, 'the directory behind the link keeps its mode');
  assert.deepEqual(fs.readdirSync(real), [], 'nothing was created through the link');
});

test('a new students.json is written 0600', async (t) => {
  const { writeSecureJson, SECURE_FILE_MODE } = await load();
  const base = sandbox(t);
  const file = path.join(base, 'students.json');

  writeSecureJson(file, [{ fullName: 'Student 1', nationalCode: '0012345678', password: 'secret' }]);

  assert.equal(modeOf(file), SECURE_FILE_MODE, `credentials must be ${octal(SECURE_FILE_MODE)}, not ${octal(modeOf(file))}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [
    { fullName: 'Student 1', nationalCode: '0012345678', password: 'secret' }
  ]);
  assert.deepEqual(tempFiles(base), [], 'the staged file is renamed, never left behind');
});

test('a pre-existing 0644 students.json is replaced at 0600, not written through', async (t) => {
  const { writeSecureFile, SECURE_FILE_MODE } = await load();
  const base = sandbox(t);
  const file = path.join(base, 'students.json');
  fs.writeFileSync(file, 'old credentials');
  fs.chmodSync(file, 0o644);
  const inodeBefore = fs.statSync(file).ino;

  writeSecureFile(file, 'new credentials');

  assert.equal(modeOf(file), SECURE_FILE_MODE, 'the previous world-readable mode must not survive the write');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new credentials');
  assert.notEqual(fs.statSync(file).ino, inodeBefore, 'the file was replaced by a rename, not truncated in place');
  assert.deepEqual(tempFiles(base), []);
});

test('students-manifest.json is written 0600 as well', async (t) => {
  const { writeSecureJson, SECURE_FILE_MODE } = await load();
  const base = sandbox(t);
  const file = path.join(base, 'students-manifest.json');

  writeSecureJson(file, { workspaceId: 'ws-1', students: [{ fullName: 'Student 1', nationalCodeHash: 'a'.repeat(64) }] });

  assert.equal(modeOf(file), SECURE_FILE_MODE);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).workspaceId, 'ws-1');
});

test('an environment that ignores chmod stops instead of using the insecure mode', async (t) => {
  const { ensureSecureDir } = await load();
  const base = sandbox(t);
  const out = path.join(base, 'r12');
  fs.mkdirSync(out);
  fs.chmodSync(out, 0o755);

  const realChmod = fs.chmodSync;
  fs.chmodSync = () => {};
  try {
    assert.throws(
      () => ensureSecureDir(out),
      (error) => {
        assert.match(error.message, /does not enforce the permissions/);
        assert.match(error.message, /0755/, 'the message reports the mode the filesystem kept');
        return true;
      }
    );
  } finally {
    fs.chmodSync = realChmod;
  }
  assert.equal(modeOf(out), 0o755, 'nothing was tightened and nothing was written');
  assert.deepEqual(fs.readdirSync(out), [], 'no credential file was created in the insecure directory');
});

test('a file mode the filesystem can not secure leaves the previous file intact', async (t) => {
  const { writeSecureFile, SECURE_FILE_MODE } = await load();
  const base = sandbox(t);
  const out = path.join(base, 'r12');
  fs.mkdirSync(out, { mode: 0o700 });
  fs.chmodSync(out, 0o700);
  const file = path.join(out, 'students.json');
  fs.writeFileSync(file, 'previous credentials');
  fs.chmodSync(file, SECURE_FILE_MODE);

  const realChmod = fs.chmodSync;
  const realUmask = process.umask();
  // chmod is a no-op and the umask strips the owner's write bit from the staged
  // file, so its mode can not become 0600: the same shape as a filesystem that
  // drops POSIX modes.
  fs.chmodSync = () => {};
  process.umask(0o200);
  try {
    assert.throws(
      () => writeSecureFile(file, 'new credentials'),
      (error) => {
        assert.match(error.message, /staged credentials file/);
        assert.match(error.message, /does not enforce the permissions/);
        return true;
      }
    );
  } finally {
    fs.chmodSync = realChmod;
    process.umask(realUmask);
  }

  assert.equal(fs.readFileSync(file, 'utf8'), 'previous credentials', 'the previous file is untouched');
  assert.equal(modeOf(file), SECURE_FILE_MODE);
  assert.deepEqual(tempFiles(out), [], 'the staged file was removed, so no partial credentials are left');
});

test('a write that can not be renamed into place reports it and leaves no partial file', async (t) => {
  const { writeSecureFile } = await load();
  const base = sandbox(t);
  // A directory where the credentials file belongs: the rename can not replace
  // it, which is the same failure shape as a full or read-only target.
  const file = path.join(base, 'students.json');
  fs.mkdirSync(file);

  assert.throws(
    () => writeSecureFile(file, 'new credentials'),
    (error) => {
      assert.ok(error.message.includes(file), 'the message names the target');
      assert.match(error.message, /previous file, if any, is unchanged|No file was created or replaced/);
      return true;
    }
  );

  assert.ok(fs.statSync(file).isDirectory(), 'the target is left as it was');
  assert.deepEqual(tempFiles(base), [], 'no staged file is left behind');
});
