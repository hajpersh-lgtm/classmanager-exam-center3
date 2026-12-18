/**
 * Workspace ownership for the seeder.
 *
 * A slug is a name, not a proof: a workspace called `r12-load-workspace` can
 * exist in a database this seeder did not build, and writing a synthetic cohort
 * into it — or worse, resetting it — would touch somebody else's data. So the
 * seeder asks three independent questions before its first write:
 *
 *   1. the server says the signed-in load-test teacher **owns** this workspace
 *      (`role === 'owner'`, which the API derives from `workspaces.owner_user_id`);
 *   2. the workspace carries the dedicated slug *and* the dedicated name;
 *   3. either a previous run recorded this workspace's id (`fixtures.json`), or
 *      the workspace holds no content the seeder did not create.
 *
 * Anything else stops the seeder with zero writes. RESET and cleanup run only
 * after this gate passed, and even then they only touch rows carrying the
 * seeder's own prefixes (see seed.mjs).
 *
 * Plain ECMAScript only: imported by the seeder and by the Node tests.
 */
import { CLASS_NAME, EXAM_TITLE_PREFIX, QUESTION_TEXT_PREFIX, STUDENT_NAME_PREFIX, WORKSPACE_NAME, WORKSPACE_SLUG } from './fixtures.js';

export const OWNERSHIP_REASONS = Object.freeze({
  WORKSPACE_MISSING: 'workspace_missing',
  SLUG_MISMATCH: 'slug_mismatch',
  NAME_MISMATCH: 'name_mismatch',
  NOT_OWNER: 'not_owner',
  MARKER_MISMATCH: 'marker_mismatch',
  FOREIGN_CONTENT: 'foreign_content'
});

/** Rows the seeder did not create: anything outside its own name prefixes. */
export function foreignRows(inventory) {
  const source = inventory || {};
  const foreign = [];
  const check = (list, label, isOurs) => {
    for (const row of Array.isArray(list) ? list : []) {
      if (!row) continue;
      if (!isOurs(row)) foreign.push({ kind: label, name: row.name || row.title || row.text || row.fullName || row.id });
    }
  };
  check(source.classes, 'class', (row) => row.name === CLASS_NAME);
  check(source.exams, 'exam', (row) => typeof row.title === 'string' && row.title.startsWith(EXAM_TITLE_PREFIX));
  check(source.questions, 'question', (row) => typeof row.text === 'string' && row.text.startsWith(QUESTION_TEXT_PREFIX));
  check(source.students, 'student', (row) => typeof row.fullName === 'string' && row.fullName.startsWith(STUDENT_NAME_PREFIX));
  return foreign;
}

/**
 * @param {object} input
 * @param {object|null} input.workspace         row from `GET /workspaces`
 * @param {string|null} input.markerWorkspaceId workspace id recorded by a previous run
 * @param {object} input.inventory              classes/exams/questions/students already in it
 * @returns {{owned: boolean, reason: string|null, foreign: Array}}
 */
export function assessWorkspaceOwnership(input) {
  const source = input || {};
  const workspace = source.workspace;
  if (!workspace || !workspace.id) return { owned: false, reason: OWNERSHIP_REASONS.WORKSPACE_MISSING, foreign: [] };
  if (workspace.slug !== WORKSPACE_SLUG) return { owned: false, reason: OWNERSHIP_REASONS.SLUG_MISMATCH, foreign: [] };
  if (workspace.name !== WORKSPACE_NAME) return { owned: false, reason: OWNERSHIP_REASONS.NAME_MISMATCH, foreign: [] };
  // Server-side ownership: the list endpoint computes `role` from the workspace's
  // owner column, so this cannot be claimed by naming a workspace the same way.
  if (workspace.role !== 'owner' || !workspace.ownerUserId) {
    return { owned: false, reason: OWNERSHIP_REASONS.NOT_OWNER, foreign: [] };
  }
  const marker = String(source.markerWorkspaceId == null ? '' : source.markerWorkspaceId).trim();
  if (marker && marker !== workspace.id) {
    return { owned: false, reason: OWNERSHIP_REASONS.MARKER_MISMATCH, foreign: [] };
  }
  const foreign = foreignRows(source.inventory);
  // A recorded workspace id is the marker. Without one, this is a first run and
  // the workspace has to be empty of anything the seeder would not have written.
  if (!marker && foreign.length) {
    return { owned: false, reason: OWNERSHIP_REASONS.FOREIGN_CONTENT, foreign: foreign };
  }
  return { owned: true, reason: null, foreign: foreign };
}

/** The operator-facing sentence for a refused workspace. */
export function ownershipMessage(result, workspace) {
  const id = workspace && workspace.id ? workspace.id : '(none)';
  switch (result.reason) {
    case OWNERSHIP_REASONS.WORKSPACE_MISSING:
      return (
        `This teacher owns no "${WORKSPACE_SLUG}" workspace, so the seeder will not write into a workspace it did not create. ` +
        'Point it at a disposable database, or register the load teacher there first.'
      );
    case OWNERSHIP_REASONS.SLUG_MISMATCH:
      return `The workspace found is not the seeder's workspace (slug must be "${WORKSPACE_SLUG}"). Nothing was written.`;
    case OWNERSHIP_REASONS.NAME_MISMATCH:
      return `The workspace slug matches but its name is not "${WORKSPACE_NAME}", so it is not the seeder's workspace. Nothing was written.`;
    case OWNERSHIP_REASONS.NOT_OWNER:
      return (
        `Workspace ${id} is not owned by the signed-in load-test teacher (owner check failed), so the seeder will not write into it. ` +
        'Nothing was written.'
      );
    case OWNERSHIP_REASONS.MARKER_MISMATCH:
      return (
        'A previous run in this OUT_DIR recorded a different workspace as its own, so this run will not ' +
        `write into workspace ${id}. Nothing was written — point OUT_DIR at the run that owns this data, ` +
        'or remove the stale fixtures.json if that environment is gone.'
      );
    case OWNERSHIP_REASONS.FOREIGN_CONTENT:
      return (
        `Workspace ${id} has no ownership marker and already holds content this seeder did not create ` +
        `(${result.foreign
          .slice(0, 3)
          .map((row) => `${row.kind} "${row.name}"`)
          .join(', ')}). Nothing was written; refusing to treat a name match as ownership.`
      );
    default:
      return `Workspace ownership could not be established (${result.reason}). Nothing was written.`;
  }
}
