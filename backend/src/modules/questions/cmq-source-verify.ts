import { shared } from '../../shared/engine';
import { questionContentFingerprint } from './cmq-import-approval';

/**
 * Server-side content grounding for one CMQ question.
 *
 * The browser already shows the teacher a verdict, but a verdict computed in the
 * browser is a suggestion: the client is untrusted and the whole point of this
 * check is that nothing about a question may vouch for itself. So the server
 * recomputes it here, from the draft it validated and the text it extracted from
 * the document the teacher uploaded — never from `manifest.source.pages`, which
 * travels in the same ZIP as the questions and can be fabricated together with
 * them.
 *
 * The result is stored on the question's CMQ block (`cmq.sourceEvidence`) and
 * names the file it was taken from: the document id and the SHA-256 of the exact
 * bytes, plus the page and excerpt behind every field. Only `verified` means the
 * question was found in the uploaded document; anything the server could not
 * read keeps the question in `needs_review`.
 */

export interface CmqEvidenceField {
  state: string;
  page: number | null;
  excerpt: string;
}

export interface CmqSourceEvidence {
  verdict: 'verified' | 'needs_review' | 'rejected';
  documentId: string | null;
  fileHash: string | null;
  extractionStatus: string | null;
  /**
   * SHA-256 of the reviewed content (text, options, answer, points,
   * explanation, images) at the moment this evidence was computed. It never
   * depends on the source, so a later edit of any content field makes the stored
   * fingerprint stop matching the row and the question is no longer eligible for
   * an exam.
   */
  contentFingerprint: string;
  pages: number;
  text: CmqEvidenceField | null;
  options: Array<CmqEvidenceField & { index: number; text: string }>;
  answer: CmqEvidenceField | null;
  explanation: CmqEvidenceField | null;
  reasons: Array<{ code: string; severity: string }>;
}

const MAX_EXCERPT = 300;
const MAX_REASONS = 12;

function field(raw: any): CmqEvidenceField | null {
  if (!raw || typeof raw !== 'object') return null;
  const page = Number(raw.page);
  return {
    state: String(raw.state || 'none').slice(0, 20),
    page: Number.isInteger(page) && page > 0 ? page : null,
    excerpt: String(raw.excerpt || '').slice(0, MAX_EXCERPT)
  };
}

/**
 * The draft shape the shared matcher reads. It is built here rather than passed
 * through, so exactly these fields reach the matcher and nothing else.
 */
function contentDraft(draft: any, cmq: any): Record<string, any> {
  const page = Number(cmq && cmq.page);
  return {
    text: draft && draft.text,
    type: draft && draft.type,
    options: Array.isArray(draft && draft.options) ? draft.options : [],
    correct: draft && draft.correct,
    correctIndexes: draft && draft.correctIndexes,
    pairs: draft && draft.pairs,
    numericAnswer: draft && draft.numericAnswer,
    acceptedAnswers: draft && draft.acceptedAnswers,
    explanation: draft && draft.explanation,
    page: Number.isInteger(page) && page > 0 ? page : null,
    // The answer origin the package claimed. The matcher never trusts it, but
    // an `unknown` origin still means «the teacher must look at this».
    provenance: (cmq && cmq.sourceProvenance) || 'unknown',
    warnings: []
  };
}

/**
 * Recomputes the content verdict for one validated question against the
 * server-extracted document. Pure and deterministic: the same question and the
 * same document always produce the same evidence, so an approval hash taken at
 * review time still matches at import time.
 */
export function buildContentEvidence(
  draft: any,
  cmq: any,
  source: Record<string, any> | null,
  claimedHash?: string | null
): CmqSourceEvidence {
  const result = shared.cmq.evaluateContent(contentDraft(draft, cmq), {
    pageCount: source ? source.pageCount : null,
    source: source,
    claimedHash: claimedHash || null
  });
  const evidence = result.evidence || {};
  return {
    verdict: result.verdict,
    documentId: evidence.documentId || null,
    fileHash: evidence.fileHash || null,
    extractionStatus: evidence.extractionStatus || null,
    contentFingerprint: questionContentFingerprint(draft),
    pages: Number(evidence.sourcePages || 0),
    text: field(evidence.text),
    options: (Array.isArray(evidence.options) ? evidence.options : []).slice(0, 20).map((row: any, index: number) => ({
      index: Number.isInteger(row && row.index) ? row.index : index,
      text: String((row && row.text) || '').slice(0, 200),
      ...(field(row) || { state: 'none', page: null, excerpt: '' })
    })),
    answer: field(evidence.answer),
    explanation: field(evidence.explanation),
    reasons: (Array.isArray(result.reasons) ? result.reasons : []).slice(0, MAX_REASONS).map((row: any) => ({
      code: String((row && row.code) || '').slice(0, 60),
      severity: String((row && row.severity) || 'warn').slice(0, 10)
    }))
  };
}

/** The blocking message for a question the uploaded document does not contain. */
export const CONTENT_REJECTED_MESSAGE =
  'متن این سؤال در سند بارگذاری‌شده پیدا نشد؛ سؤالی که از فایل استخراج نشده به بانک سؤال منتقل نمی‌شود.';

/**
 * The blocking message for a question the uploaded document does not settle.
 * The teacher can still repair it: an edit is re-grounded against the same
 * document, so a corrected question can earn a clean verdict.
 */
export const CONTENT_NEEDS_REVIEW_MESSAGE =
  'این سؤال با سند بارگذاری‌شده کاملاً تطبیق داده نشده است؛ تا زمانی که متن، گزینه‌ها، پاسخ و توضیح آن در همان فایل پیدا شود، تأیید و ورود آن ممکن نیست.';

/**
 * The one policy every server path applies to a content verdict.
 *
 * A question may be approved, imported or attached to an exam when the document
 * settled its *content*: `verified`, or a `needs_review` whose only reasons are
 * facts the teacher's own explicit approval settles (where the question sits in
 * the file, and whether the answer was read or inferred). Content the document
 * does not contain — a missing or other file, text, an option, an answer or an
 * explanation that was not found — is refused, and so is a `rejected` verdict.
 *
 * The decision is the shared rule (`CM.cmq.canApproveContent`), so the review
 * screen and the server can not drift apart, and it is recomputed here from the
 * evidence the server itself produced, so a client can never hand in its own.
 */
export function contentVerdictBlocker(content: { verdict?: string; reasons?: any[] } | null | undefined): string | null {
  if (content && shared.cmq.canApproveContent(content)) return null;
  if (content && content.verdict === 'rejected') return CONTENT_REJECTED_MESSAGE;
  return CONTENT_NEEDS_REVIEW_MESSAGE;
}
