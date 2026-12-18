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
 * that imported it). So the pre-flight comparison uses that mask, and the
 * authoritative check — "this national code with this password signs in" — is a
 * real sign-in probe in `seed.mjs`, which the API keys by national code.
 *
 * Plain ECMAScript only: imported by the seeder and by the Node tests.
 */
import { fixtureNationalCode } from './fixtures.js';

/** The mask the API returns: `***` plus the last four digits. */
export function maskNationalCode(code) {
  const digits = String(code == null ? '' : code).replace(/\D/g, '').slice(-4);
  return digits ? `***${digits}` : '';
}

export const STUDENT_CONFLICTS = Object.freeze({
  DUPLICATE_NAME: 'duplicate_name',
  NATIONAL_CODE_MISMATCH: 'national_code_mismatch',
  EXISTING_WITHOUT_NATIONAL_CODE: 'existing_without_national_code'
});

/**
 * Splits the desired cohort into "already ours", "missing" and "conflict".
 *
 * @param {{desired: Array, roster: Array}} input
 * @returns {{owned: Array, missing: Array, conflicts: Array}}
 */
export function reconcileStudents(input) {
  const source = input || {};
  const desired = Array.isArray(source.desired) ? source.desired : [];
  const roster = Array.isArray(source.roster) ? source.roster : [];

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
    owned.push(row);
  }
  return { owned: owned, missing: missing, conflicts: conflicts };
}

/**
 * The rows whose sign-in is verified before the fixtures are written.
 *
 * `sampleSize` is a count, or `all`. The sample is spread deterministically over
 * the cohort (first, …, last) so a rerun checks the same students instead of a
 * different random subset.
 */
export function selectLoginSample(rows, sampleSize) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return [];
  if (String(sampleSize).trim().toLowerCase() === 'all') return list.slice();
  const requested = Math.floor(Number(sampleSize) || 0);
  if (requested < 1) return [];
  if (requested >= list.length) return list.slice();

  const picked = [];
  const seen = new Set();
  for (let i = 0; i < requested; i += 1) {
    const index = requested === 1 ? 0 : Math.round((i * (list.length - 1)) / (requested - 1));
    if (seen.has(index)) continue;
    seen.add(index);
    picked.push(list[index]);
  }
  return picked;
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
