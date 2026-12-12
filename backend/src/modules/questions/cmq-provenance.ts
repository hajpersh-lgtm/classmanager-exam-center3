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
 *   - Once stored, the *source facts* (package, question identity, extraction
 *     origin, confidence) are immutable. A teacher editing the text, answers or
 *     points can only promote the answer state to `teacher_confirmed`; the
 *     original measurement is never rewritten or erased.
 *   - A missing confidence stays missing (`confidence: null`) and an unknown
 *     provenance stays `unknown`. Nothing is defaulted to a high confidence.
 *
 * The block is stored inside `questions.payload.cmq` (jsonb). It is not part of
 * the content hash used for duplicate detection, it is not part of the search
 * haystack, and it is never included in a student-facing projection.
 */

/** The four answer-provenance states the CMQ contract defines. */
export const CMQ_PROVENANCE_STATES = ['explicit', 'inferred', 'teacher_confirmed', 'unknown'] as const;
export type CmqProvenanceState = (typeof CMQ_PROVENANCE_STATES)[number];

/** The per-field confidence measurements a package may state. */
export const CMQ_CONFIDENCE_FIELDS = ['overall', 'text', 'options', 'answer', 'score', 'image'] as const;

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
  /** Where the answer key came from: stated, inferred, confirmed or unknown. */
  provenance: CmqProvenanceState;
  /** Extraction confidence, or null when the source stated none. */
  confidence: CmqConfidence | null;
  /** Server clock at the moment the question was written. */
  importedAt: string;
  /** Server-side id of the import request that created the question. */
  importBatchId: string | null;
}

export interface CmqStampOptions {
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
}

const LIMITS = {
  /** A provenance block is a few hundred bytes; anything near this is hostile. */
  blockBytes: 4096,
  packageId: 64,
  sourceFile: 200,
  questionId: 80,
  originalType: 40,
  extraction: 80,
  page: 100000
};

const HASH = /^[a-f0-9]{64}$/i;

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
 * Turns whatever arrived into the bounded record the server is willing to store.
 * Returns null when there is nothing meaningful to keep, so a legacy package or
 * a manual question simply carries no provenance block at all.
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
  const provenance = normalizeState(raw.provenance);
  const confidence = normalizeConfidence(raw.confidence);

  // Nothing but an "unknown" answer state: not a provenance record.
  const meaningful = !!(packageId || packageHash || sourceFile || questionId || originalType || page || extraction || confidence) ||
    provenance !== 'unknown';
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
    provenance,
    confidence,
    importedAt,
    importBatchId
  };
}

/** The answer keys a teacher's review can rewrite. */
const ANSWER_KEYS = ['correct', 'correctIndexes', 'pairs', 'numericAnswer', 'tolerance', 'acceptedAnswers'] as const;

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
  return ANSWER_KEYS.some((key) => JSON.stringify(a[key] ?? null) !== JSON.stringify(b[key] ?? null));
}

/**
 * Applies a teacher's edit to an already stored block.
 *
 * The source facts are measurements of the original import and stay exactly as
 * they were stored. The one legitimate change during review is the answer's
 * provenance, and the server decides it: `teacher_confirmed` is set only when
 * `options.answerChanged` is true, i.e. when the submitted answer really differs
 * from the stored one. A client that merely sends `provenance: "teacher_confirmed"`
 * changes nothing, so the confirmation can not be forged. A client can not use
 * an edit to downgrade a confirmed answer or to attach a different package, a
 * different confidence, or a different import moment either.
 */
export function mergeCmqProvenance(
  existing: unknown,
  incoming: unknown,
  options: CmqStampOptions = {}
): CmqProvenance | null {
  const stored = sanitizeCmqProvenance(existing, { preserveTimestamps: true });
  const confirmed = options.answerChanged === true;

  if (!stored) {
    // A question with no import record (written by hand, or imported before the
    // block existed) has nothing the server could have reviewed. Its first
    // block is accepted, but a self-asserted confirmation is not: without a real
    // answer change that claim degrades to `unknown`.
    const adopted = sanitizeCmqProvenance(incoming, options);
    if (!adopted) return null;
    if (adopted.provenance === 'teacher_confirmed' && !confirmed) {
      return { ...adopted, provenance: 'unknown' };
    }
    return adopted;
  }

  if (confirmed && stored.provenance !== 'teacher_confirmed') {
    return { ...stored, provenance: 'teacher_confirmed' };
  }
  return stored;
}

/**
 * The provenance block of a question being copied (duplicate, shared-bank
 * import, shared-exam receipt). The copy keeps the original source attribution
 * verbatim; the copy relationship itself is recorded by the row's own
 * `sourceQuestionId`/`sourceSharedExamId`, never by rewriting provenance.
 */
export function carryCmqProvenance(source: unknown): CmqProvenance | null {
  return sanitizeCmqProvenance(source, { preserveTimestamps: true });
}
