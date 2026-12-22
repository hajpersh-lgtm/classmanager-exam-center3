/*
 * The CMQ question registry — the server's own answer to "what is this question?".
 *
 * A question's CMQ identity used to be inferred from its payload: a `cmq` key
 * meant CMQ, and its absence meant ordinary. That rule is fail-open. The payload
 * is editable JSON — an edit body, a workspace backup file, a restore, a copy, a
 * moderation path or a direct statement can all remove one key — so removing it
 * silently converted a source-grounded question into an ordinary one that walks
 * into a publishable exam with no source and no approval.
 *
 * This module is the one place that decides the classification, and the one
 * place that signs and verifies it:
 *
 *  - `cmq` — the question came from a CMQ source. It keeps the full
 *    source-grounded gate (`exam-question-policy.ts`) even when `payload.cmq`
 *    has been removed entirely;
 *  - `ordinary` — the server created it through the ordinary path. No source is
 *    claimed, so no CMQ policy applies;
 *  - `legacy_unclassified` — no evidence either way: a pre-registry row that
 *    carried no marker, a question restored from an unsigned backup, or a row
 *    written by something other than this server. It is **not** ordinary. It may
 *    sit in a draft, but it can not reach a publishable exam until a teacher
 *    records an explicit classification decision.
 *
 * Trust rules, in order:
 *
 *  1. Only a row whose signature verifies is believed. The migration back-fills
 *     rows without a signature (no key reaches SQL), and anything with database
 *     access can insert a row, so an unsigned row is re-derived from the payload
 *     instead — which can only ever yield `cmq` or `legacy_unclassified`. A
 *     hand-inserted "ordinary" row therefore buys nothing.
 *  2. A signed `ordinary` row whose payload still carries a `cmq` key is
 *     contradictory, and the contradiction resolves against the row: it is
 *     treated as `cmq`. Nothing can claim ordinary while claiming a CMQ source.
 *  3. A `cmq` classification is never downgraded. The database trigger refuses
 *     it, and this module has no code path that writes one.
 *
 * The signature is an HMAC-SHA256 under a key derived from the deployment's CMQ
 * root secret with the `cmq-registry-v1` label, so it can not be confused with a
 * confirmation or a content approval (both derived under other labels), and it
 * is over `canonicalJson` of the row's identity and classification, so a
 * reordered or re-serialized row still verifies while any changed field does not.
 */

import crypto from 'node:crypto';
import { EntityManager } from 'typeorm';
import { canonicalJson } from '../../common/canonical-json';
import { config } from '../../config';
import { CmqQuestionRegistry } from '../../database/entities';

/** The three classifications, and nothing else. */
export const CMQ_CLASSIFICATIONS = ['cmq', 'ordinary', 'legacy_unclassified'] as const;
export type CmqClassification = (typeof CMQ_CLASSIFICATIONS)[number];

/** Which server path wrote the row. Informational, but signed with it. */
export const CMQ_CLASSIFICATION_SOURCES = [
  'server_create',
  'import',
  'copy',
  'restore',
  'migration_backfill',
  'teacher_classification'
] as const;
export type CmqClassificationSource = (typeof CMQ_CLASSIFICATION_SOURCES)[number];

/** The registry schema this code writes and understands. */
export const CMQ_REGISTRY_SCHEMA_VERSION = 1;

/** A hex HMAC-SHA256 digest. */
const SIGNATURE = /^[a-f0-9]{64}$/i;
const HASH = /^[a-f0-9]{64}$/i;

/** The fields a registry signature covers — every field that decides anything. */
export interface SignedRegistryRow {
  questionId: string;
  workspaceId: string;
  classification: string;
  classificationSource: string;
  sourceDocumentId: string | null;
  sourceDocumentHash: string | null;
  contentFingerprint: string | null;
  reviewStatus: string;
  schemaVersion: number;
}

/**
 * The exact bytes the signature covers. The `cmq-registry-v1` label keeps this
 * digest from ever being accepted as a confirmation (`cmq-confirmation-v1`
 * input) or a content approval (`cmq-approval-v1`), and the schema version is
 * inside the input so a future shape change can not reuse an old signature.
 */
function registrySigningInput(row: SignedRegistryRow): string {
  return canonicalJson([
    'cmq-registry-v1',
    row.questionId,
    row.workspaceId,
    row.classification,
    row.classificationSource,
    row.sourceDocumentId,
    row.sourceDocumentHash,
    row.contentFingerprint,
    row.reviewStatus,
    row.schemaVersion
  ]);
}

/** Every key a registry signature may have been issued with: current, then previous. */
function registryKeys(): Buffer[] {
  const current = config.cmqRegistryKey;
  return current ? [current, ...config.cmqRegistryPreviousKeys] : [];
}

/** Whether this instance can sign a registry row at all. */
export function registrySigningAvailable(): boolean {
  return !!config.cmqRegistryKey;
}

/**
 * Signs one row. Returns `null` when no key is configured: the caller must then
 * write no row at all rather than an unsigned one, because an unsigned row is
 * not a classification — it is a claim the server will not act on.
 */
export function signRegistryRow(row: SignedRegistryRow): string | null {
  const key = config.cmqRegistryKey;
  if (!key || !row.questionId || !row.workspaceId) return null;
  return crypto.createHmac('sha256', key).update(registrySigningInput(row)).digest('hex');
}

/**
 * Whether a stored row really was written by this server. A missing key, a
 * missing signature, an unknown classification or any edited field returns
 * false — the row is then ignored, never assumed authentic.
 */
export function verifyRegistrySignature(row: SignedRegistryRow & { signature?: string | null }): boolean {
  const keys = registryKeys();
  const signature = typeof row.signature === 'string' ? row.signature.trim() : '';
  if (!keys.length || !row.questionId || !row.workspaceId) return false;
  if (!(CMQ_CLASSIFICATIONS as readonly string[]).includes(String(row.classification))) return false;
  if (!SIGNATURE.test(signature)) return false;
  const input = registrySigningInput(row);
  const provided = Buffer.from(signature, 'hex');
  let valid = false;
  // Every candidate key is compared in constant time, so the loop neither
  // short-circuits on the match nor leaks which key produced it.
  for (const key of keys) {
    const expected = crypto.createHmac('sha256', key).update(input).digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(provided, expected)) valid = true;
  }
  return valid;
}

/** Whether a payload carries a CMQ marker at all — presence, not shape. */
export function payloadClaimsCmq(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    Object.prototype.hasOwnProperty.call(payload, 'cmq')
  );
}

/**
 * The classification a payload alone can justify. It can only ever say `cmq`
 * (the marker is there) or `legacy_unclassified` (nothing proves either way) —
 * never `ordinary`, which only a server-created row can establish.
 */
export function classificationFromPayload(payload: unknown): CmqClassification {
  return payloadClaimsCmq(payload) ? 'cmq' : 'legacy_unclassified';
}

/** The shape this module needs from a stored registry row. */
export type RegistryRow = SignedRegistryRow & { signature?: string | null; lifecycle?: string | null };

/**
 * The classification the server acts on.
 *
 * A signed row is the authority. An unsigned row, a row for another workspace,
 * a tombstoned row or no row at all falls back to what the payload can justify —
 * which is never `ordinary`. See the module header for why each rule is ordered
 * this way.
 */
export function effectiveClassification(
  row: RegistryRow | null | undefined,
  payload: unknown,
  workspaceId?: string | null
): CmqClassification {
  const claimsCmq = payloadClaimsCmq(payload);
  if (row && row.lifecycle !== 'tombstoned' && (!workspaceId || row.workspaceId === workspaceId)) {
    if (verifyRegistrySignature(row)) {
      if (row.classification === 'cmq') return 'cmq';
      // A signed `ordinary` row that still carries a CMQ marker is a
      // contradiction; it resolves against the row.
      if (row.classification === 'ordinary') return claimsCmq ? 'cmq' : 'ordinary';
      return 'legacy_unclassified';
    }
  }
  return classificationFromPayload(payload);
}

/** A short, stable reason code for the API and the audit trail. */
export function classificationReason(
  row: RegistryRow | null | undefined,
  payload: unknown,
  workspaceId?: string | null
): 'registry_cmq' | 'registry_ordinary' | 'registry_unclassified' | 'payload_cmq' | 'no_registry_row' | 'registry_signature_invalid' {
  const classification = effectiveClassification(row, payload, workspaceId);
  if (!row) return payloadClaimsCmq(payload) ? 'payload_cmq' : 'no_registry_row';
  const signed = verifyRegistrySignature(row);
  if (!signed) return 'registry_signature_invalid';
  if (classification === 'cmq') return 'registry_cmq';
  if (classification === 'ordinary') return 'registry_ordinary';
  return 'registry_unclassified';
}

/**
 * Reads the registry rows for a set of question ids, scoped to one workspace.
 *
 * The caller passes the transaction it is already in, so the classification a
 * decision is based on is read under the same snapshot as the question it
 * describes — a concurrent write can not slip between the two.
 */
export async function readRegistry(
  manager: EntityManager,
  workspaceId: string,
  questionIds: string[]
): Promise<Map<string, RegistryRow>> {
  const ids = Array.from(new Set((questionIds || []).filter(Boolean)));
  if (!ids.length) return new Map();
  const rows = await manager
    .getRepository(CmqQuestionRegistry)
    .createQueryBuilder('r')
    .where('r.workspace_id = :workspaceId', { workspaceId })
    .andWhere('r.question_id IN (:...ids)', { ids })
    .getMany();
  return new Map(rows.map((row) => [row.questionId, row as unknown as RegistryRow]));
}

export interface RegisterQuestionInput {
  questionId: string;
  workspaceId: string;
  classification: CmqClassification;
  classificationSource: CmqClassificationSource;
  reviewStatus?: 'approved' | 'needs_review' | 'unclassified' | 'pending';
  sourceDocumentId?: string | null;
  sourceDocumentHash?: string | null;
  contentFingerprint?: string | null;
}

/**
 * Writes (or re-writes) one question's registry row.
 *
 * Refuses to write without a signing key: an unsigned row would look like a
 * classification while proving nothing, so the caller is told instead of being
 * given a row it can not trust. Refuses to move a `cmq` row to anything else —
 * that is the downgrade the whole registry exists to prevent, and the database
 * trigger would reject it anyway.
 *
 * Returns `null` when no row was written (no key, or a refused downgrade), so a
 * caller can report the configuration problem rather than assume success.
 */
export async function registerQuestion(
  manager: EntityManager,
  input: RegisterQuestionInput
): Promise<CmqQuestionRegistry | null> {
  if (!input.questionId || !input.workspaceId) return null;
  const row: SignedRegistryRow = {
    questionId: input.questionId,
    workspaceId: input.workspaceId,
    classification: input.classification,
    classificationSource: input.classificationSource,
    sourceDocumentId: input.sourceDocumentId ?? null,
    sourceDocumentHash: input.sourceDocumentHash ?? null,
    contentFingerprint: HASH.test(String(input.contentFingerprint || ''))
      ? String(input.contentFingerprint).toLowerCase()
      : null,
    reviewStatus: input.reviewStatus || 'pending',
    schemaVersion: CMQ_REGISTRY_SCHEMA_VERSION
  };
  const signature = signRegistryRow(row);
  if (!signature) return null;

  const repository = manager.getRepository(CmqQuestionRegistry);
  // Scoped by workspace: a question id is unique per workspace, and a workspace
  // backup keeps the ids it exported, so the same id can arrive in a second
  // workspace as a separate instance with its own record.
  const existing = await repository.findOne({
    where: { workspaceId: input.workspaceId, questionId: input.questionId }
  });
  if (existing) {
    if (existing.classification === 'cmq' && row.classification !== 'cmq') return null;
    await repository.update({ id: existing.id }, { ...row, signature });
    return { ...existing, ...row, signature } as CmqQuestionRegistry;
  }
  const created = repository.create({ ...row, signature, lifecycle: 'active' });
  await repository.save(created);
  return created;
}

/**
 * Signs every row that has no signature yet, once, at startup.
 *
 * The migration back-fills rows from SQL where no key is available, so those
 * rows start unsigned and the application treats them as `legacy_unclassified`.
 * This pass turns them into the classifications the migration actually
 * determined, so a pre-existing CMQ question keeps its `cmq` gate and a
 * pre-existing unmarked question stays explicitly unclassified (it is never
 * promoted to `ordinary` here — that stays a teacher's recorded decision).
 *
 * An unsigned row that claims `ordinary` is never signed: every server path
 * that establishes `ordinary` writes the row and its signature in one step
 * (`registerQuestion` refuses to write an unsigned row, and the migration
 * back-fill never writes `ordinary`), so an unsigned `ordinary` row was not
 * written by this server. Signing it here would hand that claim the authority
 * the registry exists to withhold — the question would publish as ordinary with
 * no recorded decision. The row stays unsigned, which keeps the question
 * `legacy_unclassified` until a teacher records the classification (the one
 * route that signs an `ordinary` row itself, `classify-legacy`).
 *
 * Idempotent: a signed row is skipped. Safe to run on every boot.
 */
export async function signUnsignedRegistryRows(manager: EntityManager): Promise<number> {
  if (!registrySigningAvailable()) return 0;
  const repository = manager.getRepository(CmqQuestionRegistry);
  const rows = await repository.find({ where: { signature: null as unknown as string } });
  let signed = 0;
  for (const row of rows) {
    // See the header: an unsigned `ordinary` claim is never authenticated.
    if (row.classification === 'ordinary') continue;
    const classification = (CMQ_CLASSIFICATIONS as readonly string[]).includes(row.classification)
      ? (row.classification as CmqClassification)
      : 'legacy_unclassified';
    const signedRow: SignedRegistryRow = {
      questionId: row.questionId,
      workspaceId: row.workspaceId,
      classification,
      classificationSource: row.classificationSource,
      sourceDocumentId: row.sourceDocumentId ?? null,
      sourceDocumentHash: row.sourceDocumentHash ?? null,
      contentFingerprint: row.contentFingerprint ?? null,
      reviewStatus: row.reviewStatus,
      schemaVersion: row.schemaVersion
    };
    const signature = signRegistryRow(signedRow);
    if (!signature) continue;
    await repository.update({ id: row.id }, { signature });
    signed += 1;
  }
  return signed;
}
