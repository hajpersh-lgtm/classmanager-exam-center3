/*
 * The signed manifest of a workspace backup — format version 3.
 *
 * A version 1/2 workspace backup is a JSON file the teacher can open, edit and
 * re-upload. Its questions carried no evidence of their own: a CMQ question's
 * `payload.cmq` marker could be deleted from the file, and the restore had no
 * way to tell the edited file from an honest one. That is the same fail-open
 * rule the question registry closes inside the database, and it has to be
 * closed for the file too, because a restore is one of the paths that writes
 * questions.
 *
 * Version 3 adds one object, `manifest`, signed with an HMAC key that never
 * leaves the server (derived from the deployment's CMQ root secret under the
 * `cmec-backup-v3` label). The manifest is the server's statement about the
 * file, and it covers everything a restore decides with:
 *
 *   - the origin `workspaceId`, so a file can not be re-labelled as another
 *     workspace's backup;
 *   - a digest of every section (classes, questions, exams, answers, …), so any
 *     edit to the content is detected;
 *   - one entry per question: its id, a digest of its full payload, and the
 *     registry row the server held for it (classification, review status,
 *     source document, and the registry's own signature).
 *
 * Removing a question from the file, adding one, changing an id, editing a
 * payload, stripping the CMQ marker, re-targeting the workspace, deleting the
 * manifest or deleting one of its entries all break the signature or a digest,
 * and the restore refuses the file before it writes anything.
 *
 * What the signature does NOT prove is freshness: a valid file replayed after
 * the workspace changed still verifies. A restore is therefore still an
 * idempotent insert of rows by id, never an overwrite of a row that exists.
 */

import crypto from 'node:crypto';
import { canonicalJson } from '../../common/canonical-json';
import { config } from '../../config';
import { verifyRegistrySignature, type RegistryRow } from '../questions/cmq-question-registry';

/** The workspace-backup format this manifest belongs to. */
export const WORKSPACE_BACKUP_FORMAT = 'cmec-server-backup';
/** The manifest's own format tag. */
export const MANIFEST_FORMAT = 'cmec-backup-manifest';
/** The only manifest version this code writes and verifies. */
export const MANIFEST_VERSION = 3;

/** The payload sections a manifest covers, in export order. */
export const MANIFEST_SECTIONS = [
  'workspace',
  'classes',
  'students',
  'enrollments',
  'questions',
  'exams',
  'assignments',
  'attempts',
  'games',
  'answers',
  'grading',
  'results'
] as const;

const HASH = /^[a-f0-9]{64}$/i;

/** One question's entry: identity, payload digest and registry state. */
export interface ManifestQuestion {
  id: string;
  payloadDigest: string;
  registry: {
    classification: string;
    classificationSource: string;
    sourceDocumentId: string | null;
    sourceDocumentHash: string | null;
    contentFingerprint: string | null;
    reviewStatus: string;
    schemaVersion: number;
    signature: string | null;
  } | null;
}

export interface ManifestSection {
  name: string;
  count: number;
  digest: string;
}

export interface WorkspaceBackupManifest {
  format: typeof MANIFEST_FORMAT;
  version: typeof MANIFEST_VERSION;
  algorithm: 'hmac-sha256';
  keyFingerprint: string;
  issuedAt: string;
  applicationVersion: string;
  workspaceId: string;
  sections: ManifestSection[];
  questions: ManifestQuestion[];
  signature: string;
}

/** A refused manifest, with a stable code the controller turns into a message. */
export class BackupManifestError extends Error {
  constructor(
    readonly code:
      | 'manifest_missing'
      | 'manifest_malformed'
      | 'manifest_signature_invalid'
      | 'manifest_key_mismatch'
      | 'workspace_mismatch'
      | 'payload_changed'
      | 'question_set_mismatch'
      | 'question_payload_changed'
      | 'registry_signature_invalid',
    message: string
  ) {
    super(message);
    this.name = 'BackupManifestError';
  }
}

function sha256(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Every key a manifest may have been signed with: current, then previous. */
function manifestKeys(): Buffer[] {
  const current = config.cmqBackupKey;
  return current ? [current, ...config.cmqBackupPreviousKeys] : [];
}

/** Whether this instance can sign a manifest at all. */
export function manifestSigningAvailable(): boolean {
  return !!config.cmqBackupKey;
}

/**
 * The exact bytes the signature covers: the label, then every manifest field
 * except the signature itself, in one canonical order.
 */
function signingInput(body: Record<string, unknown>): string {
  return canonicalJson(['cmec-backup-v3', body]);
}

function bodyOf(manifest: WorkspaceBackupManifest): Record<string, unknown> {
  const { signature: _signature, ...body } = manifest;
  return body;
}

function sameDigest(provided: string, expected: string): boolean {
  if (!HASH.test(provided) || !HASH.test(expected)) return false;
  const a = Buffer.from(provided.toLowerCase(), 'hex');
  const b = Buffer.from(expected.toLowerCase(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The digest of one payload section, exactly as the export computes it. */
export function sectionDigest(value: unknown): { count: number; digest: string } {
  const count = Array.isArray(value) ? value.length : value && typeof value === 'object' ? 1 : 0;
  return { count, digest: sha256(value === undefined ? null : value) };
}

/**
 * Builds the manifest for a workspace export.
 *
 * Returns `null` when no signing key is configured: the caller then exports the
 * unsigned version 2 format instead of a manifest it can not sign.
 */
export function buildWorkspaceManifest(input: {
  workspaceId: string;
  applicationVersion: string;
  payload: Record<string, unknown>;
  questions: any[];
  registry: RegistryRow[];
}): WorkspaceBackupManifest | null {
  const key = config.cmqBackupKey;
  const fingerprint = config.cmqBackupKeyFingerprint;
  if (!key || !fingerprint) return null;
  const registryById = new Map(input.registry.map((row) => [String(row.questionId), row]));
  // The digests must be computed over the bytes the file actually carries: the
  // entity rows hold `Date` objects, and `JSON.stringify` turns those into ISO
  // strings. Hashing the rows as they are would produce a digest the reader of
  // the file can never reproduce, so the payload is normalized exactly as the
  // HTTP response will serialize it.
  const serialized = JSON.parse(JSON.stringify(input.payload));
  const body: Omit<WorkspaceBackupManifest, 'signature'> = {
    format: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    algorithm: 'hmac-sha256',
    keyFingerprint: fingerprint,
    issuedAt: new Date().toISOString(),
    applicationVersion: input.applicationVersion,
    workspaceId: input.workspaceId,
    sections: MANIFEST_SECTIONS.map((name) => ({ name, ...sectionDigest(serialized[name]) })),
    questions: (Array.isArray(serialized.questions) ? serialized.questions : []).map((question: any) => {
      const row = registryById.get(String(question?.id));
      return {
        id: String(question?.id ?? ''),
        payloadDigest: sha256(question?.payload ?? null),
        registry: row
          ? {
              classification: row.classification,
              classificationSource: row.classificationSource,
              sourceDocumentId: row.sourceDocumentId ?? null,
              sourceDocumentHash: row.sourceDocumentHash ?? null,
              contentFingerprint: row.contentFingerprint ?? null,
              reviewStatus: row.reviewStatus,
              schemaVersion: row.schemaVersion,
              signature: row.signature ?? null
            }
          : null
      };
    })
  };
  const signature = crypto.createHmac('sha256', key).update(signingInput(body)).digest('hex');
  return { ...body, signature };
}

/** The verified result: the manifest, and its questions by id. */
export interface VerifiedManifest {
  manifest: WorkspaceBackupManifest;
  byQuestionId: Map<string, ManifestQuestion>;
}

/**
 * Verifies a version 3 manifest against the payload it arrived with.
 *
 * Throws `BackupManifestError` on every failure. The caller runs this BEFORE it
 * opens a transaction: a file that fails here writes nothing at all.
 */
export function verifyWorkspaceManifest(payload: Record<string, unknown>): VerifiedManifest {
  const manifest = payload?.manifest as WorkspaceBackupManifest | undefined;
  if (!manifest || typeof manifest !== 'object') {
    throw new BackupManifestError('manifest_missing', 'این فایل پشتیبان نسخه ۳ است ولی Manifest امضاشده ندارد.');
  }
  if (
    manifest.format !== MANIFEST_FORMAT ||
    Number(manifest.version) !== MANIFEST_VERSION ||
    manifest.algorithm !== 'hmac-sha256' ||
    typeof manifest.signature !== 'string' ||
    !HASH.test(manifest.signature) ||
    !Array.isArray(manifest.sections) ||
    !Array.isArray(manifest.questions) ||
    typeof manifest.workspaceId !== 'string'
  ) {
    throw new BackupManifestError('manifest_malformed', 'Manifest فایل پشتیبان ساختار معتبری ندارد.');
  }

  // 1. The signature, under the current key or a rotated predecessor.
  const input = signingInput(bodyOf(manifest));
  const provided = Buffer.from(manifest.signature, 'hex');
  let verified = false;
  for (const key of manifestKeys()) {
    const expected = crypto.createHmac('sha256', key).update(input).digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(provided, expected)) verified = true;
  }
  if (!verified) {
    // A fingerprint this server does not hold means the file was signed with a
    // different deployment's secret; either way nothing about the file can be
    // trusted, so it is refused rather than restored as if it were unsigned.
    throw new BackupManifestError(
      'manifest_signature_invalid',
      'امضای Manifest با کلید این سرور تطبیق ندارد؛ فایل پشتیبان دست‌کاری شده یا با کلید سرور دیگری امضا شده است.'
    );
  }

  // 2. The workspace the file claims, against the workspace section inside the
  //    signed body. Re-labelling a file as another workspace's backup fails.
  const workspace = payload?.workspace as Record<string, unknown> | undefined;
  const workspaceId = typeof workspace?.id === 'string' ? workspace.id : '';
  if (!workspaceId || workspaceId !== manifest.workspaceId) {
    throw new BackupManifestError('workspace_mismatch', 'شناسه فضای کاری داخل فایل با Manifest امضاشده یکسان نیست.');
  }

  // 3. Every section, by name, count and digest.
  const names = manifest.sections.map((section) => section?.name);
  if (
    names.length !== MANIFEST_SECTIONS.length ||
    MANIFEST_SECTIONS.some((name) => !names.includes(name))
  ) {
    throw new BackupManifestError('manifest_malformed', 'Manifest فهرست کامل بخش‌های فایل پشتیبان را ندارد.');
  }
  for (const section of manifest.sections) {
    const expected = sectionDigest(payload[section.name]);
    if (expected.count !== Number(section.count) || !sameDigest(String(section.digest), expected.digest)) {
      throw new BackupManifestError(
        'payload_changed',
        `محتوای بخش «${section.name}» با Manifest امضاشده یکسان نیست؛ فایل دست‌کاری شده است.`
      );
    }
  }

  // 4. The question set and each question's payload, by id.
  const questions = Array.isArray(payload.questions) ? (payload.questions as any[]) : [];
  const payloadById = new Map<string, any>();
  for (const question of questions) {
    const id = String(question?.id ?? '');
    if (!id || payloadById.has(id)) {
      throw new BackupManifestError('question_set_mismatch', 'فهرست سؤال‌های فایل پشتیبان شناسه یکتا ندارد.');
    }
    payloadById.set(id, question);
  }
  const byQuestionId = new Map<string, ManifestQuestion>();
  for (const entry of manifest.questions) {
    const id = String(entry?.id ?? '');
    if (!id || byQuestionId.has(id)) {
      throw new BackupManifestError('manifest_malformed', 'Manifest شناسه سؤال تکراری یا خالی دارد.');
    }
    byQuestionId.set(id, entry);
  }
  if (byQuestionId.size !== payloadById.size || Array.from(payloadById.keys()).some((id) => !byQuestionId.has(id))) {
    // A question added to, removed from or re-identified inside the file.
    throw new BackupManifestError(
      'question_set_mismatch',
      'فهرست سؤال‌های فایل با Manifest امضاشده یکسان نیست؛ سؤالی اضافه، حذف یا جابه‌جا شده است.'
    );
  }
  for (const [id, question] of payloadById) {
    const entry = byQuestionId.get(id)!;
    if (!sameDigest(String(entry.payloadDigest), sha256(question?.payload ?? null))) {
      throw new BackupManifestError(
        'question_payload_changed',
        `محتوای سؤال ${id} با Manifest امضاشده یکسان نیست؛ فایل دست‌کاری شده است.`
      );
    }
    // A registry row that travels with its own signature must still verify: it
    // is the record the server signed when it classified the question.
    const registry = entry.registry;
    if (registry && registry.signature) {
      const row: RegistryRow = {
        questionId: id,
        workspaceId: manifest.workspaceId,
        classification: String(registry.classification),
        classificationSource: String(registry.classificationSource),
        sourceDocumentId: registry.sourceDocumentId ?? null,
        sourceDocumentHash: registry.sourceDocumentHash ?? null,
        contentFingerprint: registry.contentFingerprint ?? null,
        reviewStatus: String(registry.reviewStatus),
        schemaVersion: Number(registry.schemaVersion),
        signature: registry.signature
      };
      if (!verifyRegistrySignature(row)) {
        throw new BackupManifestError(
          'registry_signature_invalid',
          `رکورد Registry سؤال ${id} در فایل پشتیبان امضای معتبری ندارد.`
        );
      }
    }
  }

  return { manifest, byQuestionId };
}
