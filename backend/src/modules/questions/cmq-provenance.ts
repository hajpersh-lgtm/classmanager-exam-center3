/*
 * CMQ provenance and confidence — the server-side record of where an imported
 * question came from and how sure the extractor was.
 *
 * The offline CMQ reader (src/core/cmq.js) already validates the package and
 * reports `provenance` and `confidence` per question. Until now the server threw
 * that away: `normalizeQuestionDraft()` returns a fixed whitelist of academic
 * fields, so a question's payload could never carry the metadata it arrived
 * with. This module is the one place that decides what the server accepts.
 *
 * Trust model, deliberately narrow:
 *   - Everything a client sends is untrusted. Only an allow-list of keys is
 *     kept, every string is bounded, every number is clamped and every enum is
 *     checked; a block that does not fit is dropped, never repaired by guessing.
 *   - `importedAt` and `importBatchId` are stamped by the server. A client
 *     value for either is ignored, so an import moment can not be back-dated.
 *   - A package's `teacher_confirmed` is a *claim*, not a verified review: the
 *     package can be written or edited outside Xdars, so the server records the
 *     claim in `sourceProvenance` and keeps the trusted answer state `unknown`
 *     until an authenticated teacher confirms the answer inside Xdars.
 *   - Only that authenticated action sets `provenance: "teacher_confirmed"`, and
 *     it also stores a `confirmation` record naming the teacher and the server
 *     clock. The server writes it; a package or an edit body can never supply
 *     one, so the actor and the moment can not be forged.
 *   - The confirmation carries a server-only HMAC over its fields and the
 *     question's row id. A workspace backup is editable JSON, so on restore a
 *     confirmation is trusted only when that signature verifies; an unsigned or
 *     altered record is downgraded to `unknown` with its claim preserved.
 *   - Once stored, the *source facts* (package, question identity, extraction
 *     origin, confidence) are immutable. A teacher editing the answer can only
 *     promote the answer state to `teacher_confirmed`; the original measurement
 *     is never rewritten or erased, and an edit that leaves the answer alone
 *     changes nothing about the provenance.
 *   - A missing confidence stays missing (`confidence: null`) and an unknown
 *     provenance stays `unknown`. Nothing is defaulted to a high confidence.
 *
 * The block is stored inside `questions.payload.cmq` (jsonb). It is not part of
 * the content hash used for duplicate detection, it is not part of the search
 * haystack, and it is never included in a student-facing projection.
 */

import crypto from 'node:crypto';
import { config } from '../../config';

/** The four answer-provenance states the CMQ contract defines. */
export const CMQ_PROVENANCE_STATES = ['explicit', 'inferred', 'teacher_confirmed', 'unknown'] as const;
export type CmqProvenanceState = (typeof CMQ_PROVENANCE_STATES)[number];

/** The per-field confidence measurements a package may state. */
export const CMQ_CONFIDENCE_FIELDS = ['overall', 'text', 'options', 'answer', 'score', 'image'] as const;

/** The authenticated teacher actions that can confirm an answer. */
export const CMQ_CONFIRMATION_METHODS = ['answer_change'] as const;
export type CmqConfirmationMethod = (typeof CMQ_CONFIRMATION_METHODS)[number];

/**
 * Whether a sanitized provenance block states a traceable answer origin.
 *
 * The fully automatic CMQ mode accepts exactly the questions whose answer can
 * be traced back to something: the document stated it (`explicit`), the same
 * document supports it (`inferred`), or a teacher explicitly confirmed the key
 * during this review — which is *not* a string a request can write.
 *
 * `teacher_confirmed` is the one state a client can claim for itself: the
 * offline reader marks a key the teacher rewrote, and the claim travels in the
 * package. A claim is not an action, so it authorizes nothing here on its own.
 * The caller must prove it with `teacherAnswerConfirmed`, which it may set only
 * after verifying a server-issued, signed confirmation record bound to this
 * review session, this draft and this exact answer and content
 * (`verifyAnswerConfirmationSignature`). Without that record the claim stays a
 * claim in `sourceProvenance` and the answer is refused exactly like `unknown`.
 *
 * `unknown` — and a missing block, which means the same thing — is not
 * traceable either, so it is refused. This is the one predicate the approval
 * boundary and the import boundary both apply (`assertAutoGradeOnlyDraft`), and
 * it is the server's counterpart of the offline reader's
 * `hasTraceableAnswerProvenance`.
 */
export function autoGradeAnswerTraceable(
  block: unknown,
  options: { teacherAnswerConfirmed?: boolean } = {}
): boolean {
  if (!isPlainObject(block)) return false;
  const trusted = normalizeState(block.provenance);
  if (trusted === 'explicit' || trusted === 'inferred') return true;
  // A confirmation the server itself recorded on a stored row is proof on its
  // own; an import never carries one, because no row exists to sign it over yet.
  if (trusted === 'teacher_confirmed' && isPlainObject(block.confirmation)) return true;
  // The claim the review screen sends when the teacher rewrote the key. It
  // counts only together with the server's own record of that confirmation —
  // never because the request said so.
  return (
    options.teacherAnswerConfirmed === true && normalizeState(block.sourceProvenance) === 'teacher_confirmed'
  );
}

/**
 * The record of an authenticated teacher's explicit confirmation that one
 * reviewed draft's answer key is correct.
 *
 * Written by the server's own answer-confirmation route from the session, never
 * from a request body. It names the review session, the draft, the teacher and
 * the server clock, and it carries the two fingerprints that decide what it is
 * good for: the normalized answer it confirmed and the content it was confirmed
 * against. Any later edit to either one changes a fingerprint, so the record no
 * longer matches and the confirmation is refused instead of inherited.
 */
export interface CmqAnswerConfirmationRecord {
  /** The review session the confirmation was given in. */
  reviewId: string;
  /** The workspace the session belongs to. */
  workspaceId: string;
  /** The authenticated teacher whose action confirmed the key. */
  teacherId: string;
  /** The draft of that session the confirmation was given for. */
  draftKey: string;
  /** SHA-256 of the normalized answer keys the teacher confirmed. */
  answerFingerprint: string;
  /** SHA-256 of the whole reviewed content at the moment of confirmation. */
  contentHash: string;
  /** Server clock at the moment of the confirmation. */
  confirmedAt: string;
  /** The server's HMAC over every field above, or null when no key is configured. */
  signature?: string | null;
}

/**
 * The exact bytes an answer-confirmation signature covers.
 *
 * The session, the workspace, the teacher, the draft and both fingerprints are
 * part of the input, so a record can not be moved to another session, another
 * draft, another teacher or other content. The `cmq-answer-confirmation-v1`
 * label keeps this signature from ever being accepted where a content approval
 * or an answer-change confirmation is expected.
 */
function answerConfirmationSigningInput(record: CmqAnswerConfirmationRecord): string {
  return JSON.stringify([
    'cmq-answer-confirmation-v1',
    record.reviewId,
    record.workspaceId,
    record.teacherId,
    record.draftKey,
    record.answerFingerprint,
    record.contentHash,
    record.confirmedAt
  ]);
}

/**
 * Signs an answer confirmation with the server's CMQ key. Returns null when no
 * key is configured: the caller must then record no confirmation at all,
 * because an unsigned one would look like a teacher's action while proving
 * nothing.
 */
export function signAnswerConfirmation(record: CmqAnswerConfirmationRecord): string | null {
  const key = config.cmqConfirmationKey;
  if (!key || !record.reviewId || !record.draftKey) return null;
  return crypto.createHmac('sha256', key).update(answerConfirmationSigningInput(record)).digest('hex');
}

/**
 * Whether an answer confirmation really was issued by this server for this
 * session, this draft, this teacher and this exact answer and content. A
 * missing key, a missing signature or any edited field returns false: the
 * record is unverifiable, never assumed authentic.
 *
 * Previous keys are accepted for the same rotation window as the other CMQ
 * signatures.
 */
export function verifyAnswerConfirmationSignature(record: CmqAnswerConfirmationRecord): boolean {
  const keys = confirmationVerificationKeys();
  const signature = typeof record.signature === 'string' ? record.signature.trim() : '';
  if (!keys.length || !record.reviewId || !record.draftKey || !CONFIRMATION_SIGNATURE.test(signature)) return false;
  const input = answerConfirmationSigningInput(record);
  const provided = Buffer.from(signature, 'hex');
  let valid = false;
  for (const key of keys) {
    const expected = crypto.createHmac('sha256', key).update(input).digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(provided, expected)) valid = true;
  }
  return valid;
}

/**
 * The record of the authenticated teacher action that confirmed an answer.
 * Written by the server only — never accepted from a package or an edit body.
 */
export interface CmqConfirmation {
  /** The authenticated user whose review confirmed the answer. */
  by: string;
  /** Server clock at the moment of the confirmation. */
  at: string;
  /** Which authenticated action confirmed it. */
  method: CmqConfirmationMethod;
  /**
   * The server's HMAC over `by`, `at`, `method` and the question's row id.
   * `null` when no signing key is configured. A record whose signature does not
   * verify against the question it is attached to proves nothing, so a backup
   * file that edits any of those fields is rejected on restore.
   */
  signature: string | null;
}

export interface CmqConfidence {
  overall: number | null;
  text: number | null;
  options: number | null;
  answer: number | null;
  score: number | null;
  image: number | null;
}

export interface CmqExtraction {
  provider: string;
  model: string;
  promptVersion: string;
}

export interface CmqProvenance {
  /** Shape version of this block, so a later addition stays readable. */
  version: 1;
  /** The importing client's review-batch id, when it had one. Informational. */
  packageId: string | null;
  /** SHA-256 of the whole package, when the client computed one. */
  packageHash: string | null;
  /** The source document the package was extracted from. */
  sourceFile: string | null;
  /** The question's own id inside the package. */
  questionId: string | null;
  /** The CMQ question type as the source stated it. */
  originalType: string | null;
  /** Source page, when the extractor recorded one. */
  page: number | null;
  /** Which extractor produced the question (from the package manifest). */
  extraction: CmqExtraction | null;
  /** The answer state the source package claimed. Kept verbatim; never trusted alone. */
  sourceProvenance: CmqProvenanceState;
  /**
   * The answer state the server trusts. `teacher_confirmed` here always has a
   * `confirmation` record behind it; a claimed confirmation the server could not
   * verify stays `unknown` here and lives on in `sourceProvenance`.
   */
  provenance: CmqProvenanceState;
  /** The authenticated teacher action that confirmed the answer, or null. */
  confirmation: CmqConfirmation | null;
  /** Extraction confidence, or null when the source stated none. */
  confidence: CmqConfidence | null;
  /**
   * What the server's own check found in the uploaded document, field by field:
   * the document id, the SHA-256 of its bytes, and the page and excerpt behind
   * the question, each option, the answer and the explanation.
   *
   * Written by the server on every approval and import from the document it
   * extracted itself. A package, a create body or an edit body can never supply
   * one — `sanitizeCmqProvenance` reads it back only from storage.
   */
  sourceEvidence: Record<string, any> | null;
  /** Server clock at the moment the question was written. */
  importedAt: string;
  /** Server-side id of the import request that created the question. */
  importBatchId: string | null;
}

export interface CmqStampOptions {
  /**
   * The extraction of the uploaded document this question is grounded in — the
   * hash of the exact bytes and the page text the server read from them. It is
   * supplied by the server from the review's document, never by a request body.
   */
  source?: Record<string, any> | null;
  /** The source hash the package claims, compared with the uploaded file's. */
  claimedHash?: string | null;
  /** Server-generated id of the import request this row belongs to. */
  importBatchId?: string | null;
  /** Server clock override (tests). */
  importedAt?: string;
  /** Re-reading an already stored block: keep its own timestamps. */
  preserveTimestamps?: boolean;
  /**
   * The server compared the stored answer with the submitted one and they
   * differ. Only this — never a client's own `provenance` claim — can move the
   * answer state to `teacher_confirmed`.
   */
  answerChanged?: boolean;
  /**
   * The authenticated user performing that review, taken from the session and
   * never from the request body. Without it the answer is not confirmed: the
   * server can not name who reviewed it.
   */
  confirmedBy?: string | null;
  /**
   * The question row's own server id, which the confirmation signature is bound
   * to. Taken from the stored row, never from a request body or a backup file.
   */
  questionRowId?: string | null;
  /**
   * The authenticated teacher whose explicit action approves this question's
   * *content*. Only a route where that approval is the operation itself (the
   * import of a reviewed package, or an explicit re-approval of a stored
   * question) passes it, and only from the session — never from a request body.
   * It is recorded only when the server's own re-grounding makes the content
   * approvable, so it can never approve content the document contradicts.
   */
  approveContentBy?: string | null;
}

const LIMITS = {
  /** A provenance block is a few hundred bytes; anything near this is hostile. */
  blockBytes: 4096,
  packageId: 64,
  sourceFile: 200,
  questionId: 80,
  originalType: 40,
  extraction: 80,
  actor: 64,
  page: 100000
};

const HASH = /^[a-f0-9]{64}$/i;
/** A confirmation signature is a hex HMAC-SHA256 digest. */
const CONFIRMATION_SIGNATURE = /^[a-f0-9]{64}$/i;

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A bounded, trimmed string, or null when there is nothing left. */
function text(value: unknown, max: number): string | null {
  if (value == null) return null;
  const clean = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return clean.length ? clean : null;
}

/** A confidence measurement: a real number in [0, 1], otherwise absent. */
function confidenceValue(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(1, Math.max(0, number));
}

/**
 * Confidence is kept field by field. An overall value the package did not state
 * is derived as the *minimum* of the fields it did state — the same rule the
 * offline reader uses, and a minimum can never inflate a weak extraction.
 * A package that stated nothing keeps `null`: absence is preserved.
 */
function normalizeConfidence(raw: unknown): CmqConfidence | null {
  if (raw == null) return null;
  const source: Record<string, unknown> = isPlainObject(raw)
    ? raw
    : (typeof raw === 'number' || typeof raw === 'string' ? { overall: raw } : {});
  const out: CmqConfidence = { overall: null, text: null, options: null, answer: null, score: null, image: null };
  for (const field of CMQ_CONFIDENCE_FIELDS) out[field] = confidenceValue(source[field]);
  if (out.overall == null) {
    const stated = CMQ_CONFIDENCE_FIELDS.filter((field) => field !== 'overall')
      .map((field) => out[field])
      .filter((value): value is number => value != null);
    out.overall = stated.length ? Math.min(...stated) : null;
  }
  const any = CMQ_CONFIDENCE_FIELDS.some((field) => out[field] != null);
  return any ? out : null;
}

function normalizeExtraction(raw: unknown): CmqExtraction | null {
  if (!isPlainObject(raw)) return null;
  const provider = text(raw.provider, LIMITS.extraction);
  const model = text(raw.model, LIMITS.extraction);
  const promptVersion = text(raw.promptVersion, LIMITS.extraction);
  if (!provider && !model && !promptVersion) return null;
  return { provider: provider || '', model: model || '', promptVersion: promptVersion || '' };
}

/**
 * The record of the teacher's explicit approval of a question's *content*.
 *
 * It is deliberately separate from `confirmation` (which is about the answer)
 * and from the verdict (which says what the document settled). Only the server
 * writes it, from an authenticated action: at import, and on an explicit
 * re-approval of a stored question. It names the reviewer, the server clock and
 * the content fingerprint it was given for, so an approval can never be
 * inherited by content the teacher did not review.
 */
export interface CmqContentApproval {
  by: string;
  at: string;
  verdict: 'verified' | 'needs_review';
  contentFingerprint: string;
  /**
   * The server's HMAC over the reviewer, the moment, the verdict, the content
   * fingerprint and the question row this approval was given for.
   *
   * A workspace backup is editable JSON, so the four fields above prove nothing
   * on their own: without this signature an approval could be written by anyone
   * who can edit the file. It is `null` only on a record stored before approvals
   * were signed, and a restored block carrying one is dropped.
   */
  signature: string | null;
}

/**
 * A stored content approval, or null when any part of it is missing or when it
 * was given for other content than the evidence it is attached to.
 */
function normalizeContentApproval(raw: unknown, contentFingerprint: string | null): CmqContentApproval | null {
  if (!isPlainObject(raw)) return null;
  const by = text(raw.by, LIMITS.actor);
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : null;
  const verdict = raw.verdict === 'verified' || raw.verdict === 'needs_review' ? raw.verdict : null;
  const fingerprint = HASH.test(String(raw.contentFingerprint || ''))
    ? String(raw.contentFingerprint).toLowerCase()
    : null;
  if (!by || !at || !verdict || !fingerprint) return null;
  // An approval for other content authorizes nothing.
  if (!contentFingerprint || fingerprint !== contentFingerprint) return null;
  // Whether the signature is authentic is decided against the question row (see
  // `verifyContentApprovalSignature`); here only its shape is kept.
  const signature =
    typeof raw.signature === 'string' && CONFIRMATION_SIGNATURE.test(raw.signature.trim())
      ? raw.signature.trim().toLowerCase()
      : null;
  return { by, at, verdict, contentFingerprint: fingerprint, signature };
}

/**
 * A stored evidence block, bounded. Only read back from storage
 * (`preserveTimestamps`), never from a request: the evidence is the server's own
 * measurement and a client must not be able to hand one in.
 */
/**
 * The teacher's review decision stored beside the approval: who decided, when,
 * and whether the question was approved, rejected or sent back for an edit.
 *
 * It is bounded and shape-checked like every other stored record. An `approved`
 * decision proves nothing by itself — only the signed approval authorizes — but
 * a `rejected` or `needs_edit` decision always removes authority, so carrying it
 * through a backup or an edit is safe.
 */
function normalizeReviewDecision(raw: unknown): Record<string, any> | null {
  if (!isPlainObject(raw)) return null;
  const status = String(raw.status || '');
  if (status !== 'approved' && status !== 'rejected' && status !== 'needs_edit') return null;
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : null;
  return { status, by: text(raw.by, LIMITS.actor), at };
}

function normalizeSourceEvidence(raw: unknown): Record<string, any> | null {
  if (!isPlainObject(raw)) return null;
  const verdict = String(raw.verdict || '');
  if (verdict !== 'verified' && verdict !== 'needs_review' && verdict !== 'rejected') return null;
  const row = (value: unknown) => {
    if (!isPlainObject(value)) return null;
    const page = Number(value.page);
    return {
      state: String(value.state || 'none').slice(0, 20),
      page: Number.isInteger(page) && page > 0 && page <= LIMITS.page ? page : null,
      excerpt: String(value.excerpt || '').slice(0, 300)
    };
  };
  // The fingerprint of the content this verdict was computed for. Only a
  // SHA-256 digest is kept; anything else is dropped so a malformed or
  // hand-written value can never pass as proof that the row is unchanged.
  const contentFingerprint = HASH.test(String(raw.contentFingerprint || ''))
    ? String(raw.contentFingerprint).toLowerCase()
    : null;
  return {
    verdict,
    // The teacher's own review decision, beside the approval. It is read back
    // from storage only; `approved` here never authorizes anything on its own —
    // the exam gate requires the signed approval — while `rejected` and
    // `needs_edit` only ever remove authority.
    review: normalizeReviewDecision(raw.review),
    documentId: text(raw.documentId, 64),
    fileHash: HASH.test(String(raw.fileHash || '')) ? String(raw.fileHash).toLowerCase() : null,
    extractionStatus: text(raw.extractionStatus, 20),
    contentFingerprint,
    // The teacher's explicit approval of exactly this content, when one was
    // recorded. Read back from storage only, and only while it names this
    // fingerprint: content that changed after the approval carries none.
    approval: normalizeContentApproval(raw.approval, contentFingerprint),
    pages: Number.isFinite(Number(raw.pages)) ? Math.max(0, Math.min(2000, Number(raw.pages))) : 0,
    text: row(raw.text),
    options: (Array.isArray(raw.options) ? raw.options : []).slice(0, 20).map((option: any, index: number) => ({
      index: Number.isInteger(option && option.index) ? option.index : index,
      text: String((option && option.text) || '').slice(0, 200),
      ...(row(option) || { state: 'none', page: null, excerpt: '' })
    })),
    // The grouped true/false statements are read back exactly like the options,
    // so the per-statement page and excerpt survive a backup/restore round-trip
    // instead of being dropped as an unknown key.
    statements: (Array.isArray(raw.statements) ? raw.statements : []).slice(0, 8).map((statement: any, index: number) => ({
      index: Number.isInteger(statement && statement.index) ? statement.index : index,
      text: String((statement && statement.text) || '').slice(0, 200),
      ...(row(statement) || { state: 'none', page: null, excerpt: '' })
    })),
    answer: row(raw.answer),
    explanation: row(raw.explanation),
    reasons: (Array.isArray(raw.reasons) ? raw.reasons : []).slice(0, 12).map((reason: any) => ({
      code: String((reason && reason.code) || '').slice(0, 60),
      severity: String((reason && reason.severity) || 'warn').slice(0, 10)
    }))
  };
}

function normalizePage(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const page = Number(raw);
  if (!Number.isInteger(page) || page < 1 || page > LIMITS.page) return null;
  return page;
}

function normalizeState(raw: unknown): CmqProvenanceState {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (CMQ_PROVENANCE_STATES as readonly string[]).includes(clean) ? (clean as CmqProvenanceState) : 'unknown';
}

/**
 * The exact bytes a confirmation signature covers: the record's own fields and
 * the question row it belongs to. Changing any of them — the reviewer, the
 * moment, the method or the question identity — produces a different digest, so
 * a signature copied from another record can never verify here.
 */
function confirmationSigningInput(
  questionRowId: string,
  confirmation: { by: string; at: string; method: string }
): string {
  return JSON.stringify(['cmq-confirmation-v1', questionRowId, confirmation.by, confirmation.at, confirmation.method]);
}

/**
 * Whether this instance can authenticate a confirmation at all. Without a
 * usable key the server must not issue one: an unsigned `teacher_confirmed`
 * record looks verified but proves nothing, so the answer state stays where it
 * was and the caller reports the configuration problem instead.
 */
export function confirmationSigningAvailable(): boolean {
  return !!config.cmqConfirmationKey;
}

/**
 * Signs a confirmation record with the server's confirmation key. Returns null
 * when no key is configured — the caller must then record no confirmation
 * rather than an unsigned one.
 */
export function signConfirmation(
  questionRowId: string,
  confirmation: { by: string; at: string; method: string }
): string | null {
  const key = config.cmqConfirmationKey;
  if (!key || !questionRowId) return null;
  return crypto.createHmac('sha256', key).update(confirmationSigningInput(questionRowId, confirmation)).digest('hex');
}

/** Every key a stored signature may have been issued with: current, then previous. */
function confirmationVerificationKeys(): Buffer[] {
  const current = config.cmqConfirmationKey;
  return current ? [current, ...config.cmqConfirmationPreviousKeys] : [];
}

/**
 * Whether a confirmation record really was issued by this server for this
 * question. A missing key, a missing signature or any edited field returns
 * false: the record is unverifiable, never assumed authentic.
 *
 * A signature made before a rotation still verifies while the old root secret
 * is listed in `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS`, so rotating the key does
 * not silently invalidate legitimate historical confirmations.
 */
export function verifyConfirmationSignature(
  questionRowId: string,
  confirmation: { by: string; at: string; method: string; signature?: string | null }
): boolean {
  const keys = confirmationVerificationKeys();
  const signature = typeof confirmation.signature === 'string' ? confirmation.signature.trim() : '';
  if (!keys.length || !questionRowId || !CONFIRMATION_SIGNATURE.test(signature)) return false;
  const input = confirmationSigningInput(questionRowId, confirmation);
  const provided = Buffer.from(signature, 'hex');
  let valid = false;
  // Every candidate key is compared, in constant time, so the loop neither
  // short-circuits on the matching key nor leaks which one it was.
  for (const key of keys) {
    const expected = crypto.createHmac('sha256', key).update(input).digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(provided, expected)) valid = true;
  }
  return valid;
}

/** The fields of a content approval the server's signature covers. */
type SignedApproval = Pick<CmqContentApproval, 'by' | 'at' | 'verdict' | 'contentFingerprint'>;

/**
 * The exact bytes a content-approval signature covers: the question row the
 * approval was given for, the fingerprint of the content it approved, the
 * verdict it was recorded for, and the reviewer and moment.
 *
 * The record id is part of the input, so an approval can not be moved to
 * another question; the fingerprint is too, so it can not be moved to other
 * content. The `cmq-approval-v1` label keeps this signature from ever being
 * accepted where an answer confirmation (or anything else) is expected.
 */
function approvalSigningInput(questionRowId: string, approval: SignedApproval): string {
  return JSON.stringify([
    'cmq-approval-v1',
    questionRowId,
    approval.contentFingerprint,
    approval.verdict,
    approval.by,
    approval.at
  ]);
}

/**
 * Signs a teacher's content approval with the server's CMQ key. Returns null
 * when no key is configured: the caller must then record no approval at all,
 * because an unsigned approval would look like a review while proving nothing.
 */
export function signContentApproval(questionRowId: string, approval: SignedApproval): string | null {
  const key = config.cmqConfirmationKey;
  if (!key || !questionRowId) return null;
  return crypto.createHmac('sha256', key).update(approvalSigningInput(questionRowId, approval)).digest('hex');
}

/**
 * Whether a content approval really was issued by this server for this question
 * and this exact content. A missing key, a missing signature or any edited field
 * returns false: the approval is unverifiable, never assumed authentic.
 *
 * Previous keys are accepted for the same rotation window as confirmations.
 */
export function verifyContentApprovalSignature(
  questionRowId: string,
  approval: SignedApproval & { signature?: string | null }
): boolean {
  const keys = confirmationVerificationKeys();
  const signature = typeof approval.signature === 'string' ? approval.signature.trim() : '';
  if (!keys.length || !questionRowId || !CONFIRMATION_SIGNATURE.test(signature)) return false;
  const input = approvalSigningInput(questionRowId, approval);
  const provided = Buffer.from(signature, 'hex');
  let valid = false;
  for (const key of keys) {
    const expected = crypto.createHmac('sha256', key).update(input).digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(provided, expected)) valid = true;
  }
  return valid;
}

/**
 * A stored confirmation record, or null when any part of it is missing.
 * `by` and `at` are both required: a record that does not say who reviewed the
 * answer and when proves nothing, so it is dropped rather than partly kept. The
 * signature is kept only when it has the shape of an HMAC digest; whether it is
 * authentic is decided against the question row (see `verifyConfirmationSignature`).
 */
function normalizeConfirmation(raw: unknown): CmqConfirmation | null {
  if (!isPlainObject(raw)) return null;
  const by = text(raw.by, LIMITS.actor);
  const method = typeof raw.method === 'string' && (CMQ_CONFIRMATION_METHODS as readonly string[]).includes(raw.method)
    ? (raw.method as CmqConfirmationMethod)
    : null;
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : null;
  if (!by || !method || !at) return null;
  const signature =
    typeof raw.signature === 'string' && CONFIRMATION_SIGNATURE.test(raw.signature.trim())
      ? raw.signature.trim().toLowerCase()
      : null;
  return { by, at, method, signature };
}

/**
 * Turns whatever arrived into the bounded record the server is willing to store.
 * Returns null when there is nothing meaningful to keep, so a legacy package or
 * a manual question simply carries no provenance block at all.
 *
 * A source that claims `teacher_confirmed` keeps that claim in
 * `sourceProvenance`, but the trusted `provenance` starts at `unknown`: only an
 * authenticated teacher review (see `mergeCmqProvenance`) can confirm it.
 */
export function sanitizeCmqProvenance(raw: unknown, options: CmqStampOptions = {}): CmqProvenance | null {
  if (!isPlainObject(raw)) return null;
  let encoded: string;
  try {
    encoded = JSON.stringify(raw);
  } catch (error) {
    // A cyclic or unserializable value is hostile, not a package.
    return null;
  }
  if (encoded.length > LIMITS.blockBytes) return null;

  const packageId = text(raw.packageId, LIMITS.packageId);
  const hash = text(raw.packageHash, 64);
  const packageHash = hash && HASH.test(hash) ? hash.toLowerCase() : null;
  const sourceFile = text(raw.sourceFile, LIMITS.sourceFile);
  const questionId = text(raw.questionId, LIMITS.questionId);
  const originalType = text(raw.originalType, LIMITS.originalType);
  const page = normalizePage(raw.page);
  const extraction = normalizeExtraction(raw.extraction);
  // The claim is what the source said, kept whether or not the server trusts it.
  // A stored block already carries the claim in `sourceProvenance`; a package
  // only ever sends `provenance`.
  const sourceProvenance = normalizeState(raw.sourceProvenance ?? raw.provenance);
  // A confirmation record is read back from storage only. A package, a create
  // body or an edit body can not hand the server one, so neither the teacher nor
  // the moment can be forged.
  const confirmation = options.preserveTimestamps ? normalizeConfirmation(raw.confirmation) : null;
  // A stored block may carry a trusted state the server deliberately set below
  // the source claim — a restore downgrades an unverifiable `teacher_confirmed`
  // to `unknown` while keeping the claim. Re-deriving it from `sourceProvenance`
  // would silently re-promote it, so a stored `unknown` stays unknown.
  const storedTrusted = options.preserveTimestamps ? normalizeState(raw.provenance) : null;
  // A confirmation record is the only thing that makes the trusted state
  // `teacher_confirmed`. A claim without one is not a confirmation: the trusted
  // state stays unknown while the claim survives in `sourceProvenance`.
  const provenance: CmqProvenanceState = confirmation
    ? 'teacher_confirmed'
    : sourceProvenance === 'teacher_confirmed' || storedTrusted === 'unknown'
      ? 'unknown'
      : sourceProvenance;
  const confidence = normalizeConfidence(raw.confidence);

  // Nothing but an "unknown" answer state: not a provenance record.
  const meaningful = !!(packageId || packageHash || sourceFile || questionId || originalType || page || extraction || confidence) ||
    sourceProvenance !== 'unknown';
  if (!meaningful) return null;

  const importedAt = options.preserveTimestamps && typeof raw.importedAt === 'string' && !Number.isNaN(Date.parse(raw.importedAt))
    ? new Date(raw.importedAt).toISOString()
    : (options.importedAt || new Date().toISOString());
  const importBatchId = options.preserveTimestamps
    ? text(raw.importBatchId, LIMITS.packageId)
    : text(options.importBatchId, LIMITS.packageId);

  return {
    version: 1,
    packageId,
    packageHash,
    sourceFile,
    questionId,
    originalType,
    page,
    extraction,
    sourceProvenance,
    provenance,
    confirmation,
    confidence,
    // Read back from storage only. A request body cannot hand the server its own
    // evidence: the controller writes this field from the document it extracted.
    sourceEvidence: options.preserveTimestamps ? normalizeSourceEvidence(raw.sourceEvidence) : null,
    importedAt,
    importBatchId
  };
}

/** The answer keys a teacher's review can rewrite. */
const ANSWER_KEYS = ['correct', 'correctIndexes', 'pairs', 'numericAnswer', 'tolerance', 'acceptedAnswers'] as const;

/**
 * The claim and answer of a grouped true/false question, compared without the
 * ids and marks a review may legitimately retouch: only rewriting a statement's
 * text or its answer is a review of the answer itself.
 */
function statementsAnswerKey(value: unknown): string {
  const list = Array.isArray(value) ? value : [];
  return JSON.stringify(
    list.map((row: any) => [
      isPlainObject(row) ? String(row.text ?? '') : '',
      isPlainObject(row) && typeof row.correct === 'boolean' ? row.correct : null
    ])
  );
}

/**
 * Whether an edit actually rewrote the answer.
 *
 * Both sides must already be normalized (`normalizeQuestionDraft`), so a legacy
 * row's missing default and the same default the schema now fills in compare
 * equal. Points, text and taxonomy are deliberately not answer keys: fixing a
 * typo or a score is not a review of the answer.
 */
export function answerChanged(before: unknown, after: unknown): boolean {
  const a: Record<string, unknown> = isPlainObject(before) ? before : {};
  const b: Record<string, unknown> = isPlainObject(after) ? after : {};
  if (ANSWER_KEYS.some((key) => JSON.stringify(a[key] ?? null) !== JSON.stringify(b[key] ?? null))) return true;
  // A grouped question keeps its key inside `statements`, so a flipped statement
  // answer is an answer rewrite even though `correct` itself stays null.
  return statementsAnswerKey(a.statements) !== statementsAnswerKey(b.statements);
}

/**
 * Applies a teacher's edit to an already stored block.
 *
 * The source facts are measurements of the original import and stay exactly as
 * they were stored. The one legitimate change during review is the answer's
 * provenance, and the server decides it: `teacher_confirmed` is set only when
 * `options.answerChanged` is true and `options.confirmedBy` names the
 * authenticated reviewer, i.e. when the submitted answer really differs from the
 * stored one and the server knows who submitted it. A client that merely sends
 * `provenance: "teacher_confirmed"`, or a `confirmation` of its own, changes
 * nothing, so the confirmation can not be forged. A client can not use
 * an edit to downgrade a confirmed answer or to attach a different package, a
 * different confidence, or a different import moment either.
 */
export function mergeCmqProvenance(
  existing: unknown,
  incoming: unknown,
  options: CmqStampOptions = {}
): CmqProvenance | null {
  const stored = sanitizeCmqProvenance(existing, { preserveTimestamps: true });
  const actor = text(options.confirmedBy, LIMITS.actor);
  // A review only counts when the server saw the answer change *and* knows who
  // made the change. Either half alone proves nothing.
  const confirmed = options.answerChanged === true && !!actor;

  const stamp = (block: CmqProvenance): CmqProvenance => {
    const confirmation = {
      by: actor as string,
      at: options.importedAt || new Date().toISOString(),
      method: 'answer_change' as CmqConfirmationMethod
    };
    // The signature binds the reviewer, the moment and the method to this
    // question's row, so a later backup file can not alter any of them.
    const signature = options.questionRowId ? signConfirmation(options.questionRowId, confirmation) : null;
    // Fail closed: without a usable key (or a row to bind the signature to) the
    // server can not prove a confirmation, so it records none. The block comes
    // back unchanged, which keeps the answer state and every source fact.
    if (!signature) return block;
    return { ...block, provenance: 'teacher_confirmed', confirmation: { ...confirmation, signature } };
  };

  /**
   * A stored `teacher_confirmed` is trusted only while it still proves itself
   * for this row. When a key is available and the record does not verify — a
   * row written before signatures existed, or one signed under another key — it
   * drops to `unknown` with the claim kept in `sourceProvenance`, and a later
   * genuine review signs it again.
   */
  const trustworthy = (block: CmqProvenance): CmqProvenance => {
    if (block.provenance !== 'teacher_confirmed' || !block.confirmation) return block;
    if (!options.questionRowId || !confirmationSigningAvailable()) return block;
    if (verifyConfirmationSignature(options.questionRowId, block.confirmation)) return block;
    return { ...block, provenance: 'unknown', confirmation: null };
  };

  if (!stored) {
    // A question with no import record (written by hand, or imported before the
    // block existed) has nothing the server could have reviewed. Its first
    // block is accepted, but a self-asserted confirmation is not: without a real
    // answer change that claim stays a claim in `sourceProvenance`.
    const adopted = sanitizeCmqProvenance(incoming, options);
    if (!adopted) return null;
    return confirmed ? stamp(adopted) : adopted;
  }

  const base = trustworthy(stored);
  // A confirmation is terminal: an ordinary edit neither renews it nor
  // downgrades it, so its original reviewer and moment are never rewritten.
  if (!confirmed || base.provenance === 'teacher_confirmed') return base;
  return stamp(base);
}

/**
 * The provenance block of a question being copied (duplicate, shared-bank
 * import, shared-exam receipt). The copy keeps the original source attribution
 * verbatim; the copy relationship itself is recorded by the row's own
 * `sourceQuestionId`/`sourceSharedExamId`, never by rewriting provenance.
 *
 * A confirmation does not travel: its signature is bound to the *source* row,
 * so on a brand-new row it could never verify. The copy therefore keeps the
 * claim (`sourceProvenance`) and starts as `unknown` instead of inheriting a
 * confirmation no teacher made for it.
 *
 * A content approval does not travel either, for the same reason: it is signed
 * over the source row too. The copy keeps the verdict and every source fact, so
 * the new row is still approvable, but it starts unapproved — an approval this
 * row could never prove would both look like a review and keep the copy's own
 * teacher from recording one.
 */
export function carryCmqProvenance(source: unknown): CmqProvenance | null {
  const block = sanitizeCmqProvenance(source, { preserveTimestamps: true });
  if (!block) return null;
  const carried: CmqProvenance = {
    ...block,
    sourceEvidence: block.sourceEvidence ? { ...block.sourceEvidence, approval: null } : null
  };
  if (block.provenance !== 'teacher_confirmed') return carried;
  return { ...carried, provenance: 'unknown', confirmation: null };
}

/**
 * The trusted provenance block read from an untrusted store — a workspace
 * backup file being restored.
 *
 * A backup is JSON a workspace manager can edit, so neither a structurally valid
 * `confirmation` nor a structurally valid content `approval` is proof on its
 * own:
 *
 *  - a `teacher_confirmed` block is kept only when its signature verifies
 *    against the question row it is being restored to; otherwise the block is
 *    downgraded to `unknown` and the confirmation is dropped,
 *  - a content approval is kept only when its signature verifies against that
 *    same row and the exact content fingerprint it names; otherwise the approval
 *    is dropped and the question restores as merely approvable (`needs_approval`
 *    at the exam gate) until a teacher approves it again.
 *
 * `sourceProvenance`, the verdict and every other source fact stay exactly as
 * they were, so a block that was not confirmed or approved restores as before.
 */
export function verifyRestoredCmqProvenance(raw: unknown, questionRowId: string): CmqProvenance | null {
  const block = sanitizeCmqProvenance(raw, { preserveTimestamps: true });
  if (!block) return null;
  const provenance =
    block.provenance !== 'teacher_confirmed' ||
    (!!block.confirmation && verifyConfirmationSignature(questionRowId, block.confirmation))
      ? block
      : // Unverifiable: never report a confirmation the server can not prove.
        { ...block, provenance: 'unknown' as CmqProvenanceState, confirmation: null };
  const evidence = provenance.sourceEvidence;
  const approval = evidence && evidence.approval;
  if (!approval || verifyContentApprovalSignature(questionRowId, approval)) return provenance;
  return { ...provenance, sourceEvidence: { ...evidence, approval: null } };
}
