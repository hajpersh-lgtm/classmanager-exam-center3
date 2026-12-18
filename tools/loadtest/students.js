/**
 * Student reconciliation for the seeder.
 *
 * The seeder used to decide "this student already exists" from `fullName` alone.
 * A name is not an identity: two students can share one, and a workspace built
 * by someone else can hold a same-named row with a different national code. The
 * seeder now matches on **name and national code**, and stops on a conflict
 * instead of writing a cohort the harness would later sign in as the wrong
 * person.
 *
 * The roster endpoint only ever exposes `nationalCodeMasked` (the API's own
 * privacy rule: a national code is never handed out, not even to the workspace
 * that imported it). That mask is the **last four digits only**, so it is
 * corroboration, never proof: two different national codes can share it. The
 * proof is the identity manifest this seeder wrote for the same `OUT_DIR` and
 * the same workspace (`./manifest.js`), which records the exact national code
 * hash of every account it created. A mask match without a manifest entry is an
 * unproven row, and the seeder stops instead of emitting guessed credentials.
 *
 * The authoritative check stays a real sign-in probe in `seed.mjs`, keyed by
 * national code, and it runs for every emitted account.
 *
 * Plain ECMAScript only apart from the manifest helper: imported by the seeder
 * and by the Node tests.
 */
import { fixtureNationalCode } from './fixtures.js';
import { nationalCodeHash } from './manifest.js';

/** The mask the API returns: `***` plus the last four digits. */
export function maskNationalCode(code) {
  const digits = String(code == null ? '' : code).replace(/\D/g, '').slice(-4);
  return digits ? `***${digits}` : '';
}

export const STUDENT_CONFLICTS = Object.freeze({
  DUPLICATE_NAME: 'duplicate_name',
  NATIONAL_CODE_MISMATCH: 'national_code_mismatch',
  EXISTING_WITHOUT_NATIONAL_CODE: 'existing_without_national_code',
  IDENTITY_UNPROVEN: 'identity_unproven'
});

/**
 * Splits the desired cohort into "proven ours", "missing" and "conflict".
 *
 * A row only counts as "ours" when the roster shows its name and a matching
 * mask **and** this OUT_DIR's manifest records that exact national code for the
 * same workspace. Anything less is a conflict: the seeder can not prove which
 * account it would be signing in as.
 *
 * @param {{desired: Array, roster: Array, manifest: object|null, workspaceId: string}} input
 * @returns {{owned: Array, missing: Array, conflicts: Array}}
 */
export function reconcileStudents(input) {
  const source = input || {};
  const desired = Array.isArray(source.desired) ? source.desired : [];
  const roster = Array.isArray(source.roster) ? source.roster : [];
  const workspaceId = String(source.workspaceId == null ? '' : source.workspaceId).trim();
  const manifest = source.manifest;

  // Only a manifest bound to this same workspace can prove anything. A manifest
  // from another environment leaves every existing row unproven.
  const proven = new Set();
  if (manifest && workspaceId && manifest.workspaceId === workspaceId) {
    for (const entry of Array.isArray(manifest.students) ? manifest.students : []) {
      if (entry && typeof entry.fullName === 'string') proven.add(`${entry.fullName}\u0000${entry.nationalCodeHash}`);
    }
  }

  const byName = new Map();
  for (const row of roster) {
    if (!row || typeof row.fullName !== 'string') continue;
    const list = byName.get(row.fullName) || [];
    list.push(row);
    byName.set(row.fullName, list);
  }

  const owned = [];
  const missing = [];
  const conflicts = [];
  for (const row of desired) {
    const matches = byName.get(row.fullName) || [];
    if (!matches.length) {
      missing.push(row);
      continue;
    }
    if (matches.length > 1) {
      conflicts.push({
        code: STUDENT_CONFLICTS.DUPLICATE_NAME,
        row: row,
        message: `${matches.length} students in this workspace are named "${row.fullName}"; the seeder can not tell which one is its own`
      });
      continue;
    }
    const existing = matches[0];
    if (!existing.hasNationalCode || !existing.nationalCodeMasked) {
      conflicts.push({
        code: STUDENT_CONFLICTS.EXISTING_WITHOUT_NATIONAL_CODE,
        row: row,
        message: `"${row.fullName}" already exists without a national code, so it is not the seeded student`
      });
      continue;
    }
    const expected = maskNationalCode(row.nationalCode);
    if (existing.nationalCodeMasked !== expected) {
      conflicts.push({
        code: STUDENT_CONFLICTS.NATIONAL_CODE_MISMATCH,
        row: row,
        message:
          `"${row.fullName}" already exists with national code ${existing.nationalCodeMasked}, ` +
          `but the seeder would sign in with ${expected} — same name, different person`
      });
      continue;
    }
    // The mask matches, which only means the last four digits agree. The
    // manifest is what proves this exact national code was created here; without
    // it the row may be a different person with a colliding mask.
    if (!proven.has(`${row.fullName}\u0000${nationalCodeHash(row.nationalCode)}`)) {
      conflicts.push({
        code: STUDENT_CONFLICTS.IDENTITY_UNPROVEN,
        row: row,
        message:
          `"${row.fullName}" already exists and its mask ${existing.nationalCodeMasked} matches only the last four digits, ` +
          'which two different national codes can share. The manifest in this OUT_DIR records no such account, so the seeder ' +
          'can not prove the credentials belong to it and will not emit them'
      });
      continue;
    }
    owned.push(row);
  }
  return { owned: owned, missing: missing, conflicts: conflicts };
}

/** Rows the seeder can safely hand to the harness: name, national code, password. */
export function outputRows(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    fullName: row.fullName,
    nationalCode: row.nationalCode,
    password: row.password
  }));
}

/** Convenience for tests and callers that need the fixture code of a cohort row. */
export function cohortNationalCode(index) {
  return fixtureNationalCode(310000000 + Number(index));
}
