import { createHash } from 'node:crypto';
import { canonicalJson } from '../../common/canonical-json';

/**
 * R3 — the server-side import approval gate.
 *
 * A CMQ package is validated and reviewed in the browser, so the only thing the
 * server ever receives is a batch of drafts. Technical validation is not
 * teacher approval, and a package-level upload must never approve its own
 * questions, so every draft needs its own approval record created by this
 * module before the bulk-import route will store it.
 *
 * An approval is deliberately *not* a CMQ answer confirmation: approving a
 * question for the bank says nothing about its correct answer, so nothing here
 * touches `cmq.confirmation` or `question.answer_confirmed`.
 *
 * The record stores only what is needed to prove the approval:
 *
 *  - who approved it (`teacher_id`) and in which review session (`review_id`),
 *  - for which workspace (`workspace_id`),
 *  - which draft of that session (`draft_key`),
 *  - and a hash of the *exact reviewed content* (`content_hash`).
 *
 * Because the hash is computed from the server-validated draft, a client that
 * sends different content at import time — an edit made after approval, a
 * swapped answer key, a different question — produces a different hash and the
 * approval no longer authorizes anything. Nothing about the content is trusted
 * from the request itself.
 */

/** How long a review session (and its approvals) stays usable. */
export const IMPORT_REVIEW_TTL_MS = 6 * 60 * 60 * 1000;

/** One request may import at most this many questions (the route's own cap). */
export const MAX_IMPORT_QUESTIONS = 500;

/** A draft key is chosen by the client but bounded and character-restricted. */
const DRAFT_KEY = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * The fields that make up "the reviewed content". Everything the teacher can
 * change during review is here; nothing volatile (the import moment, the batch
 * id, a confirmation record) is, so approving a question and then importing the
 * same question produces the same hash.
 */
const CONTENT_FIELDS = [
  'type',
  'text',
  'options',
  'correct',
  'correctIndexes',
  'pairs',
  'shuffleRight',
  'numericAnswer',
  'tolerance',
  'caseSensitive',
  'acceptedAnswers',
  'points',
  'scoreState',
  'explanation',
  'formulas',
  // Legacy/direct media URLs are reviewed content too; changing one must void
  // the approval even when the binary assets array is unchanged.
  'mediaUrl',
  'grade',
  'branch',
  'field',
  'subject',
  'chapter',
  'topic',
  'difficulty'
] as const;

/** The CMQ source facts the question carries; a package swap changes the hash. */
const CMQ_SOURCE_FIELDS = [
  'packageHash',
  'sourceFile',
  'questionId',
  'originalType',
  'page',
  'extraction',
  'sourceProvenance',
  'provenance',
  'confidence'
  // The grounding evidence is deliberately NOT hashed here. It is derived from a
  // source document (its id, its hash, the verdict and the excerpts), so binding
  // the approval to it would make a deleted, unreadable or re-uploaded document
  // void a teacher's approval of content they already reviewed. The approval is
  // a decision about the question and its provenance; the evidence is history
  // that travels beside it and can never authorize or refuse anything.
] as const;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The hash of one reviewed draft's content.
 *
 * `draft` is the payload the server itself produced by validating the request
 * (`QuestionsController.validate`), so every default, normalization and
 * canonicalization is already applied and two identical submissions hash
 * identically.
 */
function contentPart(draft: any): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  CONTENT_FIELDS.forEach((field) => {
    content[field] = draft && draft[field] !== undefined ? draft[field] : null;
  });
  // Images are compared by their bytes, not by their (huge) base64 body, so the
  // hash input stays bounded while an added, removed or replaced image still
  // changes the hash.
  content.assets = (Array.isArray(draft && draft.assets) ? draft.assets : []).map((asset: any) => ({
    path: String((asset && asset.path) || ''),
    mime: String((asset && asset.mime) || ''),
    size: Number((asset && asset.size) || 0),
    sha256: sha256(String((asset && asset.dataUrl) || ''))
  }));
  // A matching pair's generated id is per-row, not part of what the teacher
  // reviewed: only the two sides are hashed, so the same pair hashes the same
  // way at approval time and at import time.
  content.pairs = (Array.isArray(draft && draft.pairs) ? draft.pairs : []).map((pair: any) => ({
    left: String((pair && pair.left) || ''),
    right: String((pair && pair.right) || '')
  }));
  // A grouped true/false question is reviewed statement by statement: each
  // statement's own text, answer and mark are part of the reviewed content, so
  // editing one voids the approval. The statement ids are generated per row and
  // are therefore left out. A question with no statements adds no key at all, so
  // every hash stored before grouped true/false existed still verifies.
  const statements = (Array.isArray(draft && draft.statements) ? draft.statements : []).filter(
    (statement: any) => statement && typeof statement === 'object'
  );
  if (statements.length) {
    content.statements = statements.map((statement: any) => ({
      text: String(statement.text || ''),
      correct: statement.correct === true ? true : statement.correct === false ? false : null,
      points: Number(statement.points) || 0
    }));
  }
  return content;
}

/**
 * The evidence a content hash covers: the server's grounding result without the
 * teacher's content-approval record.
 *
 * The approval is a fact about the *decision*, not about the content, and it is
 * written onto the question at import — after this hash has been verified. It
 * therefore must not be part of the hash, or the import that records it would
 * change the very hash that authorized it. Everything else in the evidence (the
 * verdict, the document, the file hash, the fingerprint and the reasons) stays
 * covered, so a different document or a changed verdict still breaks the hash.
 */
export function approvalContentHash(draft: any): string {
  const source: Record<string, unknown> = {};
  const cmq = draft && typeof draft.cmq === 'object' && draft.cmq ? draft.cmq : null;
  if (cmq) {
    CMQ_SOURCE_FIELDS.forEach((field) => {
      source[field] = cmq[field] === undefined ? null : cmq[field];
    });
  }
  const content = contentPart(draft);
  content.cmq = cmq ? source : null;
  return sha256(canonicalJson(content));
}

/**
 * The fingerprint of a question's reviewed content alone — everything a teacher
 * can edit, and nothing about its provenance or the moment it was written.
 *
 * It is stored with the server's grounding evidence at import time and
 * recomputed from the stored payload before the question may join an exam: a
 * question whose text, options, answer, points or explanation changed after it
 * was verified no longer matches, so its approval can not be borrowed by the
 * edited row.
 */
export function questionContentFingerprint(draft: any): string {
  return sha256(canonicalJson(contentPart(draft)));
}

/**
 * The fields that make up "the answer key". Only what the grader compares
 * against a student's response: the type (it decides how the key is read) and
 * the key itself, per type. The question's text, options' wording, points and
 * taxonomy are deliberately absent — they are the content approval's business,
 * not the answer's.
 */
const ANSWER_KEY_FIELDS = [
  'type',
  'correct',
  'correctIndexes',
  'pairs',
  'numericAnswer',
  'tolerance',
  'caseSensitive',
  'acceptedAnswers'
] as const;

/**
 * The fingerprint of one draft's normalized answer key.
 *
 * It is what an answer confirmation is bound to, and it is recomputed from the
 * server-validated draft at approval and again at import: a key that changed
 * after the teacher confirmed it produces a different fingerprint, so the
 * confirmation no longer authorizes anything. A matching pair's generated id is
 * not part of it (only the two sides are), so the same key fingerprints the same
 * way on every pass.
 */
export function answerKeyFingerprint(draft: any): string {
  const key: Record<string, unknown> = {};
  ANSWER_KEY_FIELDS.forEach((field) => {
    key[field] = draft && draft[field] !== undefined ? draft[field] : null;
  });
  key.pairs = (Array.isArray(draft && draft.pairs) ? draft.pairs : []).map((pair: any) => ({
    left: String((pair && pair.left) || ''),
    right: String((pair && pair.right) || '')
  }));
  // A grouped true/false answer key is the set of statements with their own
  // answers: a statement's text is what its correct flag answers, so both are
  // part of the key and either one changing voids a confirmation. A question
  // with no statements adds no key, leaving every earlier fingerprint intact.
  const statements = (Array.isArray(draft && draft.statements) ? draft.statements : []).filter(
    (statement: any) => statement && typeof statement === 'object'
  );
  if (statements.length) {
    key.statements = statements.map((statement: any) => ({
      text: String(statement.text || ''),
      correct: statement.correct === true
    }));
  }
  return sha256(canonicalJson(key));
}

/** Whether a client-supplied draft key is usable, or the reason it is not. */
export function draftKeyProblem(value: unknown): string | null {
  const key = typeof value === 'string' ? value : '';
  if (!DRAFT_KEY.test(key)) {
    return 'شناسه پیش‌نویس معتبر نیست.';
  }
  return null;
}

/** A draft key a request actually carries, normalized for storage. */
export function readDraftKey(value: unknown): string {
  const problem = draftKeyProblem(value);
  if (problem) {
    const error = new Error(problem) as Error & { code?: string };
    error.code = 'DRAFT_KEY_INVALID';
    throw error;
  }
  return String(value);
}

/** Whether an approval row is still usable at `now`. */
export function approvalExpired(expiresAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!expiresAt) return true;
  const moment = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  return Number.isNaN(moment.getTime()) || moment.getTime() <= now.getTime();
}
