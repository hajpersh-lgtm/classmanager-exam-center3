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
 * read leaves the question in `needs_review`.
 *
 * This evidence is history, not a gate. It records what a document once settled
 * and it can be missing, stale or unfavourable; no approval, import or exam path
 * reads its verdict to decide anything. What authorizes a question is the
 * teacher's signed approval of its content, and what a question needs to be
 * approved is every mandatory field. Editing a question reads no document and
 * recomputes no verdict: the record travels with the question as history and
 * only the content fingerprint moves with the content.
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
  /**
   * The grouped true/false statements, field by field. A grouped question is one
   * question with several statements, so each statement is grounded on its own:
   * the page and excerpt behind it travel here exactly as an option's do, and the
   * matcher's per-statement state says whether that statement was found in the
   * uploaded document.
   */
  statements: Array<CmqEvidenceField & { index: number; text: string }>;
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
    // A grouped true/false question carries its statements here; the matcher
    // grounds each statement on its own, so they must reach it as a list.
    statements: Array.isArray(draft && draft.statements) ? draft.statements : [],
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
    statements: (Array.isArray(evidence.statements) ? evidence.statements : []).slice(0, 8).map((row: any, index: number) => ({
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

/**
 * What the teacher is told when the server can not sign a content approval: the
 * question is stored, but it is not approved and can not join an exam until the
 * operator configures the signing key and the teacher approves it again.
 */
export const CONTENT_APPROVAL_UNAVAILABLE_MESSAGE =
  'کلید امضای سرور برای ثبت تأیید معلم در دسترس نیست؛ این سؤال در بانک ذخیره شد اما تأیید آن ثبت نشد و تا تأیید دوباره در آزمون قرار نمی‌گیرد.';

/**
 * The blocking message for a draft that carries no CMQ block at all.
 *
 * It names the identity block, not a source document: the block says which CMQ
 * question this is, and dropping it would let a request leave the CMQ flow and
 * become an ordinary question.
 */
export const CMQ_IDENTITY_BLOCK_MISSING_MESSAGE =
  'این سؤال هویت CMQ خود را همراه ندارد؛ سؤالی که از مسیر بازبینی CMQ می‌آید باید بلوک cmq خود را داشته باشد و حذف آن، سؤال را به سؤال عادی تبدیل نمی‌کند.';

/**
 * The gate every CMQ-only route applies to a submitted draft.
 *
 * Whether a request belongs to the CMQ flow is decided by the route and by the
 * server-side review session it names — never by the payload. The approval and
 * import routes exist only to move questions out of a CMQ review, so every
 * draft they receive is a CMQ draft: a request whose `cmq` block was omitted,
 * nulled or emptied is refused here instead of falling through to the ordinary
 * question rules. Nothing here reads a source document, a PDF, extracted text or
 * a match verdict: the only thing this gate proves is that the draft still
 * carries the CMQ identity of the question it claims to be.
 */
export function cmqRouteContentBlocker(draft: any): string | null {
  const cmq = draft && typeof draft === 'object' ? draft.cmq : null;
  const meaningful = !!cmq && typeof cmq === 'object' && !Array.isArray(cmq) && Object.keys(cmq).length > 0;
  if (!meaningful) return CMQ_IDENTITY_BLOCK_MISSING_MESSAGE;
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
 * Keeps the stored source evidence when an edit opened no document.
 *
 * Editing a question never loads, extracts or compares a source file, so an edit
 * has nothing new to say about the file a question once came from. The stored
 * record is history — the document id, the SHA-256 of exactly those bytes, the
 * extraction status, the pages, the excerpts and the verdict that file settled
 * when it was read — and this function keeps it as it is instead of writing a
 * freshly computed result over it:
 *
 *  - the fresh result names a document (the import path): it is authoritative,
 *    because that document really was read for this write;
 *  - unchanged content (the same fingerprint): the whole stored record is kept,
 *    approval included, since it describes exactly this content;
 *  - changed content: the record is kept as history and only the fingerprint is
 *    re-bound to the content being stored, while the teacher's approval and the
 *    review decision drop with it — an approval belongs to one exact content and
 *    the question has to be approved again.
 *
 * The verdict is never recomputed here. It is a statement about the content the
 * document was read for, not a gate, and no approval, import or exam path reads
 * it: what authorizes a question is the teacher's signed approval of its
 * content, checked against the fingerprint this function re-binds.
 */
export function preserveSourceEvidence<T extends CmqSourceEvidence>(previous: any, next: T): T {
  if (!previous || typeof previous !== 'object') return next;
  // The source was resolved: the fresh result already names the document it was
  // grounded in, so it is the authoritative one.
  if (!next || next.documentId || next.fileHash) return next;
  const verdict = previous.verdict;
  // Nothing historical to keep: this write is the question's first record.
  if (verdict !== 'verified' && verdict !== 'needs_review' && verdict !== 'rejected') return next;
  const before = typeof previous.contentFingerprint === 'string' ? previous.contentFingerprint : '';
  const after = typeof next.contentFingerprint === 'string' ? next.contentFingerprint : '';
  if (before && before === after) return { ...previous };
  return { ...previous, contentFingerprint: after, approval: null, review: null };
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
