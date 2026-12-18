/**
 * Record ownership manifest for the seeder.
 *
 * A name is not a proof. `R12 Load Test Exam …` and `R12 question …` are labels
 * any teacher can type, so matching a prefix can not authorize a delete: a
 * foreign exam that happens to start with the seeder's title prefix would be
 * removed by a reset that trusted the name.
 *
 * The seeder therefore keeps `seed-manifest.json` in its `OUT_DIR`: the workspace
 * id, the run id, the manifest version and the exact ids the server returned to
 * this seeder's creates (class, questions, exams, assignments). It is written
 * immediately after every successful create — before the next request — so an
 * interrupted run never leaves a record it made with no proof of ownership.
 *
 * RESET deletes a row only when its id is listed here for the same workspace. A
 * missing manifest, a manifest from another workspace, an unknown version or a
 * malformed/incomplete file is fail-closed: the run stops before its first delete
 * instead of guessing ownership from a prefix.
 *
 * The manifest carries no credential and no student data (students are proven by
 * `students-manifest.json`), so it is ordinary run metadata — but it is written
 * through the same owner-only atomic path as every other file in `OUT_DIR`.
 *
 * Node-only (node:fs): imported by the seeder and the Node tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeSecureJson } from './secure-output.js';

export const SEED_MANIFEST_FILE = 'seed-manifest.json';
export const SEED_MANIFEST_VERSION = 1;
/** The id lists the manifest carries, one per record kind the seeder creates. */
export const RECORD_KINDS = Object.freeze(['classIds', 'questionIds', 'examIds', 'assignmentIds']);

export const SEED_MANIFEST_REASONS = Object.freeze({
  MISSING: 'manifest_missing',
  OTHER_WORKSPACE: 'manifest_other_workspace'
});

function corrupt(file, detail) {
  return new Error(
    `the record ownership manifest ${file} can not be trusted (${detail}). ` +
      'The seeder will not read it as "no records": a delete decision made from a manifest it can not ' +
      'trust is a guess. Nothing was deleted. Restore the manifest, or use a fresh OUT_DIR and a fresh ' +
      'disposable database.'
  );
}

function cleanId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function assertIdList(file, value, kind) {
  if (!Array.isArray(value)) throw corrupt(file, `${kind} is not an array`);
  for (const entry of value) {
    if (!cleanId(entry)) throw corrupt(file, `${kind} carries an id that is not a non-empty string`);
  }
}

/** De-duplicates while keeping the order the ids were recorded in. */
function uniqueIds(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * The manifest recorded in `dir`, or null when this `OUT_DIR` has none yet.
 * Throws for an unreadable, malformed, incomplete or unknown-version file, so a
 * caller can never mistake "no proof" for "no records".
 */
export function readSeedManifest(dir) {
  const file = path.join(dir, SEED_MANIFEST_FILE);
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw corrupt(file, 'expected a JSON object');
  }
  if (parsed.version !== SEED_MANIFEST_VERSION) {
    throw corrupt(
      file,
      `unknown version ${JSON.stringify(parsed.version)} (this seeder writes ${SEED_MANIFEST_VERSION})`
    );
  }
  const workspaceId = cleanId(parsed.workspaceId);
  if (!workspaceId) throw corrupt(file, 'workspaceId is missing');
  const runId = cleanId(parsed.runId);
  if (!runId) throw corrupt(file, 'runId is missing');
  const createdAt = cleanId(parsed.createdAt);
  if (!createdAt) throw corrupt(file, 'createdAt is missing');
  const manifest = { version: SEED_MANIFEST_VERSION, workspaceId: workspaceId, runId: runId, createdAt: createdAt };
  for (const kind of RECORD_KINDS) {
    assertIdList(file, parsed[kind], kind);
    manifest[kind] = uniqueIds(parsed[kind].map(cleanId));
  }
  return manifest;
}

/** A fresh, empty manifest for one workspace and one run. */
export function newSeedManifest(workspaceId, runId) {
  const id = cleanId(workspaceId);
  if (!id) throw new Error('a record ownership manifest needs the workspace id it belongs to');
  const run = cleanId(runId) || String(Date.now());
  return {
    version: SEED_MANIFEST_VERSION,
    workspaceId: id,
    runId: run,
    createdAt: new Date().toISOString(),
    classIds: [],
    questionIds: [],
    examIds: [],
    assignmentIds: []
  };
}

/**
 * Whether this manifest may speak for `workspaceId`.
 *
 * `requireManifest` is set on the RESET path: a reset with no manifest has no
 * proof of what it may delete, so it must refuse rather than fall back to the
 * R12 prefixes.
 */
export function assessSeedManifest(manifest, workspaceId, options) {
  const requireManifest = Boolean(options && options.requireManifest);
  const id = cleanId(workspaceId);
  if (!manifest) {
    if (!requireManifest) return { usable: true, reason: null, message: null };
    return {
      usable: false,
      reason: SEED_MANIFEST_REASONS.MISSING,
      message:
        `RESET needs the record ownership manifest ${SEED_MANIFEST_FILE} in OUT_DIR, and there is none. ` +
        'A title or text prefix is a label, not proof, so the seeder can not tell its own records from a ' +
        "teacher's. Nothing was deleted: a safe RESET is impossible without the manifest. Use a fresh " +
        'OUT_DIR and a fresh disposable database, or restore the manifest from the run that created this data.'
    };
  }
  if (!id) {
    return {
      usable: false,
      reason: SEED_MANIFEST_REASONS.OTHER_WORKSPACE,
      message:
        'the signed-in teacher reported no workspace id, so the record ownership manifest can not be matched to it. ' +
        'Nothing was deleted.'
    };
  }
  if (manifest.workspaceId !== id) {
    return {
      usable: false,
      reason: SEED_MANIFEST_REASONS.OTHER_WORKSPACE,
      message:
        `the record ownership manifest in OUT_DIR belongs to workspace ${manifest.workspaceId || '(none)'}, not ${id}. ` +
        'A manifest from another workspace proves nothing about these rows, so the seeder stops before its first ' +
        'delete. Point OUT_DIR at the run that created this data, or use a fresh OUT_DIR with a disposable database. ' +
        'Nothing was deleted.'
    };
  }
  return { usable: true, reason: null, message: null };
}

/**
 * The id a create answered with, refusing an answer the manifest can not record.
 * A create whose response carries no id leaves a row this seeder can not prove it
 * owns, so the run stops instead of continuing to the next create.
 */
export function createdRecordId(record, what) {
  const id = cleanId(record && record.id);
  if (!id) {
    throw new Error(
      `${what} was created but the server returned no usable id, so its ownership can not be recorded. ` +
        'The seeder stops before any further create; the row is unproven and RESET will not delete it.'
    );
  }
  return id;
}

/** Writes the manifest into `dir` atomically and owner-only (`0600` in `0700`). */
export function writeSeedManifest(dir, manifest) {
  writeSecureJson(path.join(dir, SEED_MANIFEST_FILE), manifest);
}

/**
 * Records the ids a create just returned and proves the save before returning.
 *
 * The write is atomic and owner-only, then the file is read back and every id is
 * checked to be present: a manifest that was not persisted must stop the run
 * before the next create, not be discovered after a crash.
 */
export function recordSeedRecords(dir, manifest, kind, ids) {
  if (RECORD_KINDS.indexOf(kind) === -1) throw new Error(`unknown record kind "${kind}"`);
  if (!manifest) throw new Error(`no record ownership manifest to record ${kind} in; the seeder stops before its next create`);
  const incoming = (Array.isArray(ids) ? ids : [ids]).map(cleanId);
  if (!incoming.length || incoming.some((id) => !id)) {
    throw new Error(`refusing to record an empty ${kind} id: the server returned no usable id`);
  }
  const next = Object.assign({}, manifest);
  next[kind] = uniqueIds((manifest[kind] || []).concat(incoming));
  writeSeedManifest(dir, next);

  const confirmed = readSeedManifest(dir);
  if (!confirmed) {
    throw new Error(
      `the record ownership manifest ${path.join(dir, SEED_MANIFEST_FILE)} could not be read back after writing ` +
        `${kind}; the seeder stops before any further create.`
    );
  }
  for (const id of incoming) {
    if (confirmed[kind].indexOf(id) === -1) {
      throw new Error(
        `the record ownership manifest ${path.join(dir, SEED_MANIFEST_FILE)} does not list ${kind} entry ${id} after ` +
          'writing it; the seeder stops before any further create.'
      );
    }
  }
  return confirmed;
}

/**
 * Removes ids the server confirmed it deleted, and proves the save. A delete that
 * failed keeps its id so a later reset can retry it and this run never reports it
 * as removed.
 */
export function removeSeedRecords(dir, manifest, removals) {
  if (!manifest) throw new Error('no record ownership manifest to prune');
  const next = Object.assign({}, manifest);
  for (const kind of RECORD_KINDS) {
    const drop = new Set(((removals && removals[kind]) || []).map(cleanId).filter(Boolean));
    next[kind] = (manifest[kind] || []).filter((id) => !drop.has(id));
  }
  writeSeedManifest(dir, next);
  const confirmed = readSeedManifest(dir);
  if (!confirmed) {
    throw new Error(
      `the record ownership manifest ${path.join(dir, SEED_MANIFEST_FILE)} could not be read back after pruning it; ` +
        'the seeder stops.'
    );
  }
  return confirmed;
}
