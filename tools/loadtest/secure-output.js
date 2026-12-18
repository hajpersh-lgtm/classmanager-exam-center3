/**
 * Owner-only, atomic output for the seeder's credential files.
 *
 * `OUT_DIR` holds `students.json` — a national code and a password per student —
 * and `students-manifest.json`, which maps names to national-code hashes. Both
 * are readable by the account that ran the seeder and by nobody else:
 *
 *   - the output directory is created (or tightened) to `0700`, so another local
 *     account can not even list the files inside it;
 *   - every file is staged as a `0600` temporary file in the same directory,
 *     fsynced, then renamed over its target: a reader never sees a half-written
 *     credentials file, an interrupted run leaves the previous file intact, and
 *     a pre-existing world-readable file is *replaced* instead of written
 *     through (so its mode is not inherited);
 *   - the mode is read back after it is set. A filesystem that silently drops
 *     POSIX permissions (FAT/exFAT, some network or overlay mounts) reports
 *     `0777`/`0755` and the seeder stops with a clear error instead of leaving
 *     credentials world-readable. There is no "write anyway" fallback: an
 *     environment that can not enforce these permissions is not a valid
 *     `OUT_DIR`.
 *
 * No value written here is logged by this module, and the error messages name
 * only paths and modes.
 *
 * Node-only (node:fs): imported by the seeder and the Node tests.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Directory holding credentials: owner read/write/traverse only. */
export const SECURE_DIR_MODE = 0o700;
/** Credential file: owner read/write only. */
export const SECURE_FILE_MODE = 0o600;

const modeText = (mode) => `0${mode.toString(8).padStart(3, '0')}`;
const modeOf = (stat) => stat.mode & 0o777;

function removeQuietly(target) {
  try {
    fs.unlinkSync(target);
  } catch {
    // Never staged, or already gone: nothing to clean up.
  }
}

function statOrThrow(target, what) {
  try {
    return fs.statSync(target);
  } catch (error) {
    throw new Error(`could not inspect the ${what} ${target}: ${error.message}. Nothing insecure was written.`);
  }
}

/** The mode the filesystem actually reports, or a fail-closed error. */
function assertMode(target, expected, what) {
  const stat = statOrThrow(target, what);
  const mode = modeOf(stat);
  if (mode !== expected) {
    throw new Error(
      `the ${what} ${target} reports mode ${modeText(mode)} after chmod ${modeText(expected)}: this filesystem or ` +
        'platform does not enforce the permissions the seeder requires for credential files, so the run stops. ' +
        'Point OUT_DIR at a filesystem that supports owner-only modes (a local directory, not a FAT/exFAT or ' +
        'permission-dropping network mount). Nothing insecure was written.'
    );
  }
  return stat;
}

/**
 * Creates `dir` when missing and makes it owner-only, then reads the mode back.
 * An existing directory is tightened too: a previous `0755` OUT_DIR is a leak
 * of every credential file inside it.
 *
 * @param {string} dir
 * @returns {string} the resolved directory
 */
export function ensureSecureDir(dir) {
  const target = path.resolve(String(dir == null ? '' : dir));
  try {
    fs.mkdirSync(target, { recursive: true, mode: SECURE_DIR_MODE });
  } catch (error) {
    throw new Error(
      `could not create the output directory ${target}: ${error.message}. ` +
        'The seeder does not fall back to an insecure output directory. Nothing was written.'
    );
  }
  const stat = statOrThrow(target, 'output directory');
  if (!stat.isDirectory()) {
    throw new Error(`the output path ${target} is not a directory. Nothing was written.`);
  }
  // mkdir's mode is filtered by the process umask and an existing directory may
  // be more permissive than the policy allows, so the mode is set explicitly and
  // then verified instead of assumed.
  try {
    fs.chmodSync(target, SECURE_DIR_MODE);
  } catch (error) {
    throw new Error(
      `could not restrict the output directory ${target} to ${modeText(SECURE_DIR_MODE)}: ${error.message}. ` +
        'The seeder does not write credentials into a directory it could not secure. Nothing was written.'
    );
  }
  assertMode(target, SECURE_DIR_MODE, 'output directory');
  return target;
}

/**
 * Writes `contents` to `file` atomically, with owner-only permissions.
 *
 * The staged file is created with `wx` (never following or reusing an existing
 * path), fsynced, mode-verified and renamed over the target. Any failure removes
 * the staged file and leaves the previous target untouched.
 *
 * @param {string} file
 * @param {string} contents
 * @returns {string} the resolved file path
 */
export function writeSecureFile(file, contents) {
  const target = path.resolve(String(file == null ? '' : file));
  const dir = ensureSecureDir(path.dirname(target));
  const staged = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );

  let fd = null;
  try {
    fd = fs.openSync(staged, 'wx', SECURE_FILE_MODE);
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // The descriptor is unusable; unlinking the staged path is what matters.
      }
    }
    removeQuietly(staged);
    throw new Error(
      `could not write ${target}: ${error.message}. No file was created or replaced, so no credentials were left behind.`
    );
  }

  try {
    fs.closeSync(fd);
  } catch (error) {
    removeQuietly(staged);
    throw new Error(`could not close the staged file for ${target}: ${error.message}. No file was replaced.`);
  }

  // openSync's mode is filtered by the umask, so the staged file is tightened
  // and verified before it can take the target's name.
  try {
    fs.chmodSync(staged, SECURE_FILE_MODE);
  } catch (error) {
    removeQuietly(staged);
    throw new Error(
      `could not restrict ${target} to ${modeText(SECURE_FILE_MODE)}: ${error.message}. ` +
        'The seeder does not write credentials with permissions it could not apply. No file was replaced.'
    );
  }
  try {
    assertMode(staged, SECURE_FILE_MODE, 'staged credentials file');
  } catch (error) {
    removeQuietly(staged);
    throw error;
  }
  try {
    fs.renameSync(staged, target);
  } catch (error) {
    removeQuietly(staged);
    throw new Error(
      `could not replace ${target} atomically: ${error.message}. The previous file, if any, is unchanged.`
    );
  }

  // rename keeps the staged file's mode; read it back anyway so a filesystem
  // that rewrites modes on rename can not leave the credentials readable. Such a
  // file is removed rather than left world-readable.
  try {
    assertMode(target, SECURE_FILE_MODE, 'credentials file');
  } catch (error) {
    removeQuietly(target);
    throw error;
  }
  return target;
}

/** `writeSecureFile` for a JSON value, formatted the way the fixtures are. */
export function writeSecureJson(file, value) {
  return writeSecureFile(file, JSON.stringify(value, null, 2));
}
