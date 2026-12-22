import { shared } from '../../shared/engine';
import { questionContentFingerprint } from './cmq-import-approval';
import { signContentApproval, verifyContentApprovalSignature } from './cmq-provenance';
import type { CmqContentApproval } from './cmq-provenance';

export type { CmqContentApproval };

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
   * The teacher's explicit approval of exactly this content, when one was
   * recorded. Separate from the verdict (what the document settled) and from
   * `cmq.confirmation` (which confirms the *answer*): a question may be
   * approvable without having been approved, and only an approval makes a
   * `needs_review` question usable in an exam.
   */
  approval?: CmqContentApproval | null;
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
    // CMQ source verification is text-only. Preserve media in the draft so the
    // shared matcher can explicitly refuse media it cannot prove against the PDF.
    mediaUrl: draft && draft.mediaUrl,
    assets: Array.isArray(draft && draft.assets) ? draft.assets : [],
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

/**
 * What the teacher is told when the server can not sign a content approval: the
 * question is stored, but it is not approved and can not join an exam until the
 * operator configures the signing key and the teacher approves it again.
 */
export const CONTENT_APPROVAL_UNAVAILABLE_MESSAGE =
  'کلید امضای سرور برای ثبت تأیید معلم در دسترس نیست؛ این سؤال در بانک ذخیره شد اما تأیید آن ثبت نشد و تا تأیید دوباره در آزمون قرار نمی‌گیرد.';

/**
 * What the teacher is told when a re-approval can not be re-proved.
 *
 * Approving content is a claim that this workspace's own document still contains
 * it. When that document is gone, unreadable, or belongs to another workspace,
 * there is nothing left to re-read the content against, so no approval is
 * issued — not even from evidence stored earlier for the same text.
 */
export const CONTENT_SOURCE_UNAVAILABLE_MESSAGE =
  'سند منبع این سؤال در دسترس نیست یا قابل بازخوانی نیست؛ تأیید محتوا فقط زمانی ثبت می‌شود که همان سند در همین فضای کاری دوباره خوانده و محتوا با آن تطبیق داده شود.';

/** The blocking message for a CMQ draft that carries no source block at all. */
export const CMQ_SOURCE_BLOCK_MISSING_MESSAGE =
  'این سؤال اطلاعات منبع CMQ را همراه ندارد؛ سؤالی که از بستهٔ CMQ وارد می‌شود باید بلوک منبع خود را داشته باشد و حذف آن، سؤال را به سؤال عادی تبدیل نمی‌کند.';

/**
 * The gate every CMQ-only route applies to a submitted draft.
 *
 * Whether a request belongs to the CMQ flow is decided by the route and by the
 * server-side review session it names — never by the payload. The approval and
 * import routes exist only to move questions out of a CMQ review, so every
 * draft they receive is a CMQ draft: a request whose `cmq` block was omitted,
 * nulled or emptied is refused here instead of falling through to the ordinary
 * question rules, and the content verdict is always the one the server
 * recomputed against the review's own document.
 */
export function cmqRouteContentBlocker(draft: any): string | null {
  const cmq = draft && typeof draft === 'object' ? draft.cmq : null;
  const meaningful = !!cmq && typeof cmq === 'object' && !Array.isArray(cmq) && Object.keys(cmq).length > 0;
  if (!meaningful) return CMQ_SOURCE_BLOCK_MISSING_MESSAGE;
  return null;
}

/**
 * The one completeness gate every approval, import and bank-review path applies.
 *
 * A teacher approves a *complete* question. This is the product's mandatory
 * field contract (`CM.cmq.missingMandatoryFields`), the same rule the review
 * screen shows on the card, so the button and the server can never disagree.
 * Nothing here looks at a source document: the approval is the teacher's
 * decision about the question, not the file's.
 */
export function cmqMandatoryBlocker(draft: any): string | null {
  const missing = shared.cmq.missingMandatoryFields(draft);
  const rows = Array.isArray(missing) ? missing : [];
  if (!rows.length) return null;
  const labels = rows.map((row: any) => row.label).filter(Boolean);
  return `این سؤال کامل نیست؛ این فیلدها باید تکمیل شوند: ${labels.join('، ')}.`;
}

/**
 * Whether the stored evidence carries the teacher's explicit approval of the
 * content it was computed for. A stored approval for other content (an edited
 * row, a copied block) authorizes nothing.
 */
export function cmqContentApproved(evidence: any, questionRowId?: string | null): boolean {
  const approval = evidence && typeof evidence === 'object' ? evidence.approval : null;
  if (!approval || typeof approval !== 'object') return false;
  if (typeof approval.by !== 'string' || !approval.by.trim()) return false;
  if (typeof approval.at !== 'string' || Number.isNaN(Date.parse(approval.at))) return false;
  const fingerprint = typeof evidence.contentFingerprint === 'string' ? evidence.contentFingerprint : '';
  if (!fingerprint || approval.contentFingerprint !== fingerprint) return false;
  return !!questionRowId && verifyContentApprovalSignature(questionRowId, approval);
}

/**
 * The same evidence with the teacher's explicit content approval recorded on it.
 *
 * The approval is signed with the server's CMQ key over this question row and
 * this exact content fingerprint, so a workspace backup file can never carry a
 * forged one onto another row. Without a row id or a usable key nothing is
 * recorded (`approval: null`): an unsigned approval would look like a review
 * while proving nothing, exactly as with answer confirmations.
 */
export function withContentApproval<T extends { verdict?: string; contentFingerprint?: string }>(
  content: T,
  by: string,
  at: Date = new Date(),
  questionRowId?: string | null
): T & { approval: CmqContentApproval | null } {
  const approval: Pick<CmqContentApproval, 'by' | 'at' | 'verdict' | 'contentFingerprint'> = {
    by,
    at: at.toISOString(),
    verdict: content.verdict === 'verified' ? 'verified' : 'needs_review',
    contentFingerprint: String(content.contentFingerprint || '')
  };
  const signature = questionRowId ? signContentApproval(questionRowId, approval) : null;
  return { ...content, approval: signature ? { ...approval, signature } : null };
}

/**
 * Keeps the stored source evidence when an edit could not resolve the document.
 *
 * A question that was grounded once names the document it was read from and the
 * SHA-256 of exactly those bytes. An edit that does not re-open that document —
 * an administrative edit, a workspace whose document row was removed — computes
 * evidence with no source at all, and that result proves nothing about the file.
 * Writing it over the stored evidence would erase which document the question
 * came from and turn a settled question into an unsourced one.
 *
 * So when the fresh evidence names no document and the stored one does:
 *
 *  - unchanged content (the same fingerprint) keeps the whole stored evidence:
 *    the verdict, the excerpts and the approval all still describe this exact
 *    text, and nothing was re-read that could contradict them;
 *  - changed content keeps only the source identity (document id, file hash,
 *    extraction status and page count). The verdict is not carried: the document
 *    was never re-read, so the question stays in review until it is.
 */
export function preserveSourceEvidence<T extends CmqSourceEvidence>(previous: any, next: T): T {
  if (!previous || typeof previous !== 'object') return next;
  const documentId = typeof previous.documentId === 'string' && previous.documentId ? previous.documentId : null;
  const fileHash = typeof previous.fileHash === 'string' && previous.fileHash ? previous.fileHash : null;
  if (!documentId && !fileHash) return next;
  // The source was resolved: the fresh result already names the document it was
  // grounded in, so it is the authoritative one.
  if (!next || next.documentId || next.fileHash) return next;
  const before = typeof previous.contentFingerprint === 'string' ? previous.contentFingerprint : '';
  if (before && before === next.contentFingerprint) return { ...previous };
  return {
    ...next,
    documentId,
    fileHash,
    extractionStatus: typeof previous.extractionStatus === 'string' ? previous.extractionStatus : next.extractionStatus,
    pages: Number.isInteger(previous.pages) ? previous.pages : next.pages
  };
}

/**
 * Carries a stored approval onto freshly computed evidence.
 *
 * An approval is given for one exact content, so it survives only while the
 * content fingerprint is unchanged: an edit that rewrites the text, an option,
 * the answer, the points or the explanation produces a different fingerprint and
 * the approval is dropped, leaving the question to be approved again. The
 * previous approval is never rewritten — it is simply not carried, and the audit
 * trail of the original approval stays in the audit log.
 */
export function carryContentApproval<T extends { verdict?: string; contentFingerprint?: string }>(
  previous: any,
  next: T,
  complete: boolean,
  questionRowId?: string | null
): T {
  const approval = previous && typeof previous === 'object' ? previous.approval : null;
  // A question that is no longer complete carries no approval: there is nothing
  // a teacher could still be said to have approved.
  if (!approval || !next || !complete) return next;
  const before = typeof previous.contentFingerprint === 'string' ? previous.contentFingerprint : '';
  const after = typeof next.contentFingerprint === 'string' ? next.contentFingerprint : '';
  if (!before || before !== after) return next;
  if (!questionRowId || !verifyContentApprovalSignature(questionRowId, approval)) return next;
  return { ...next, approval };
}
