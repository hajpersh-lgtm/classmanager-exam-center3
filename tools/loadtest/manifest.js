/**
 * Student identity manifest for the seeder.
 *
 * The roster endpoint only ever exposes `nationalCodeMasked` (`***1234`), and a
 * mask is not an identity: two different national codes can share their last
 * four digits, so "the mask matches" can not prove that an existing account is
 * the one this seeder created.
 *
 * The seeder therefore keeps its own manifest in the run's `OUT_DIR`: for every
 * account it created, the workspace id and a SHA-256 of the national code. The
 * manifest is bound to one `OUT_DIR` and one workspace, so a manifest copied
 * from another environment proves nothing and stops the run.
 *
 * It never carries a national code or a password in clear: the hash is enough to
 * answer "was this exact national code created here?".
 *
 * Fail-closed: an unreadable or malformed manifest throws instead of being read
 * as "no accounts", because "no proof" and "no accounts" have different
 * consequences.
 *
 * Node-only (node:crypto and node:fs): imported by the seeder and the Node tests.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeSecureJson } from './secure-output.js';

export const STUDENT_MANIFEST_FILE = 'students-manifest.json';

/** SHA-256 of the digits of a national code, domain-separated from other hashes. */
export function nationalCodeHash(code) {
  const digits = String(code == null ? '' : code).replace(/\D/g, '');
  return crypto.createHash('sha256').update(`xdars-loadtest-student:${digits}`).digest('hex');
}

export const MANIFEST_REASONS = Object.freeze({
  CORRUPT: 'manifest_corrupt',
  OTHER_WORKSPACE: 'manifest_other_workspace'
});

function corrupt(file, detail) {
  return new Error(
    `the student identity manifest ${file} can not be trusted (${detail}). ` +
      'The seeder will not read a manifest it can not trust as "no accounts": restore it, ' +
      'or seed into a fresh OUT_DIR and a disposable database. Nothing was written.'
  );
}

/**
 * The manifest recorded in `dir`, or null when this OUT_DIR has none yet.
 * Throws for an unreadable or malformed file.
 */
export function readStudentManifest(dir) {
  const file = path.join(dir, STUDENT_MANIFEST_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw corrupt(file, `read failed: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw corrupt(file, `not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.students)) {
    throw corrupt(file, 'expected { workspaceId, students: [...] }');
  }
  const workspaceId = typeof parsed.workspaceId === 'string' ? parsed.workspaceId.trim() : '';
  const students = [];
  for (const entry of parsed.students) {
    if (!entry || typeof entry.fullName !== 'string' || typeof entry.nationalCodeHash !== 'string') {
      throw corrupt(file, 'a student entry is missing fullName or nationalCodeHash');
    }
    students.push({ fullName: entry.fullName, nationalCodeHash: entry.nationalCodeHash });
  }
  return { workspaceId: workspaceId, students: students };
}

/**
 * Whether this manifest may speak for `workspaceId`. A manifest from another
 * workspace (another environment, another OUT_DIR) is not evidence about these
 * accounts, so the caller must stop.
 */
export function assessStudentManifest(manifest, workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId).trim();
  if (!manifest) return { usable: true, reason: null, message: null };
  if (!id) {
    return {
      usable: false,
      reason: MANIFEST_REASONS.OTHER_WORKSPACE,
      message:
        'the signed-in teacher reported no workspace id, so the student identity manifest can not be matched to it. Nothing was written.'
    };
  }
  if (manifest.workspaceId !== id) {
    return {
      usable: false,
      reason: MANIFEST_REASONS.OTHER_WORKSPACE,
      message:
        `the student identity manifest in OUT_DIR belongs to workspace ${manifest.workspaceId || '(none)'}, not ${id}. ` +
        'A manifest from another environment proves nothing about these accounts, so the seeder stops. ' +
        'Point OUT_DIR at the run that created this data, or use a fresh OUT_DIR with a disposable database. Nothing was written.'
    };
  }
  return { usable: true, reason: null, message: null };
}

/**
 * Adds the rows this run created to the manifest. Entries are keyed by name and
 * the exact national-code hash, so a rerun does not duplicate them.
 */
export function mergeManifestEntries(manifest, workspaceId, rows) {
  const id = String(workspaceId == null ? '' : workspaceId).trim();
  const base = manifest && manifest.workspaceId === id ? manifest.students.slice() : [];
  const seen = new Set(base.map((entry) => `${entry.fullName}\u0000${entry.nationalCodeHash}`));
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.fullName !== 'string') continue;
    const hash = nationalCodeHash(row.nationalCode);
    const key = `${row.fullName}\u0000${hash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    base.push({ fullName: row.fullName, nationalCodeHash: hash });
  }
  return { workspaceId: id, students: base };
}

/**
 * Writes the manifest into `dir` atomically and owner-only (`0600` inside a
 * `0700` directory): it maps student names to national-code hashes, so it is
 * credential-adjacent and must not be readable by another local account. See
 * ./secure-output.js — an environment that can not enforce those modes stops the
 * run instead of receiving a world-readable file.
 */
export function writeStudentManifest(dir, manifest) {
  writeSecureJson(path.join(dir, STUDENT_MANIFEST_FILE), manifest);
}
