import { shared } from '../../shared/engine';
import { questionContentFingerprint } from '../questions/cmq-import-approval';
import { buildContentEvidence, cmqContentApproved } from '../questions/cmq-source-verify';

/**
 * Whether one question may be attached to an exam.
 *
 * A question in the bank is not automatically an exam question. The exam route
 * has to answer, on the server and at the moment of the write:
 *
 *  - does the question still exist and belong to this workspace (checked by the
 *    caller, which reads it under a share lock),
 *  - is it still `active`, or has it been archived,
 *  - if it came from CMQ, did the document settle its content (the shared
 *    `canApproveContent` rule the approval and import gates use), and did the
 *    teacher explicitly approve that content — being approvable is not being
 *    approved,
 *  - is its content still the content that verdict was computed for, and
 *  - does the source document it names still produce that verdict when the
 *    server re-reads it now?
 *
 * The last two are what stop a question from carrying an approval it earned
 * before it was edited, restored from a backup, or written by a path that did
 * not re-ground it. The check never trusts a value the client sent: the
 * fingerprint and the verdict come from the payload the server stored, and the
 * verdict is recomputed here from the document the server itself extracted.
 *
 * A question with no CMQ grounding block at all is an ordinary hand-written (or
 * legacy-imported) question: it makes no claim about a source, so the CMQ policy
 * does not apply to it and its eligibility is decided by the bank rules alone.
 */

export type CmqExamVerdict =
  | 'not_cmq'
  | 'ok'
  | 'needs_review'
  | 'needs_approval'
  | 'rejected'
  | 'changed'
  | 'document_missing';

/**
 * Whether the document settled this content — the same rule the approval and
 * import gates apply. It says nothing about whether a teacher agreed with it.
 */
function contentSettled(evidence: any): boolean {
  return !!evidence && shared.cmq.canApproveContent(evidence);
}

/**
 * Whether the stored evidence carries an approval this server can prove for
 * *this* question row.
 *
 * `cmqContentApproved` only says the record is complete and names the same
 * content fingerprint; it can not tell a teacher's approval from a copied one.
 * The signature is what binds the approval to the row, the fingerprint, the
 * verdict, the reviewer and the moment, so an approval lifted from another row
 * — a restore of an older backup, a shared-exam copy, a hand-written payload —
 * verifies nowhere and authorizes nothing. Without a row id or a usable signing
 * key nothing verifies either, so the answer is no.
 */
function approvalProven(evidence: any, questionRowId: string): boolean {
  // Pass the row id into the shared verifier: it checks both the approval
  // record and its HMAC against this exact question row. Calling it without
  // the id always fails closed, even for a valid signed approval.
  return !!questionRowId && cmqContentApproved(evidence, questionRowId);
}

/**
 * Whether this evidence may be used in an exam.
 *
 * Three independent facts, in this order:
 *
 *  1. **the content is approvable** — the document settled it (`verified`, or a
 *     `needs_review` whose only reasons are the extractor's own uncertainty);
 *  2. **the teacher explicitly approved it** — only a `verified` question is
 *     exam-ready on the document's word alone. A `needs_review` question is
 *     merely *approvable*: until the server recorded the teacher's explicit
 *     approval for exactly this content, it stays out of every exam. Being
 *     approvable is never the same as being approved;
 *  3. **the approval still describes this content** — the fingerprint in the
 *     evidence must match the stored content, so an edit, a restore or another
 *     write path voids it and the question has to be approved again;
 *  4. **this server issued that approval for this row** — the record has to
 *     carry an `cmq-approval-v1` signature that verifies against the question's
 *     own row id, its content fingerprint, its verdict, the reviewer and the
 *     moment. A record that is merely well-shaped proves nothing: a payload, a
 *     backup file or a received shared-exam copy can carry one, and it
 *     authorizes nothing here until it verifies.
 */
export function cmqExamVerdict(
  payload: any,
  source: Record<string, any> | null,
  questionRowId: string
): CmqExamVerdict {
  const hasCmqBlock =
    !!payload &&
    typeof payload === 'object' &&
    Object.prototype.hasOwnProperty.call(payload, 'cmq');
  if (!hasCmqBlock) return 'not_cmq';

  // Presence, not shape, establishes that this row claims CMQ origin. A null,
  // primitive, array or malformed object must never downgrade it to an ordinary
  // question.
  const cmq = payload.cmq;
  if (!cmq || typeof cmq !== 'object' || Array.isArray(cmq)) return 'needs_review';
  const stored =
    cmq.sourceEvidence && typeof cmq.sourceEvidence === 'object' && !Array.isArray(cmq.sourceEvidence)
      ? cmq.sourceEvidence
      : null;
  if (!stored) return 'needs_review';
  if (stored.verdict === 'rejected') return 'rejected';
  // Evidence that can not be tied to the current content is not proof of
  // anything: the row was edited, restored or written by another path after the
  // evidence was taken.
  if (!stored.contentFingerprint || stored.contentFingerprint !== questionContentFingerprint(payload)) {
    return 'changed';
  }
  if (!contentSettled(stored)) return 'needs_review';
  const approved = approvalProven(stored, questionRowId);
  // Approvable is not approved: a `needs_review` verdict exists precisely
  // because the document left something for the teacher to decide.
  if (stored.verdict !== 'verified' && !approved) return 'needs_approval';
  // The document the evidence names must still be readable in this workspace;
  // without it the server can not re-check the verdict and refuses rather than
  // assuming.
  if (!source) return 'document_missing';
  const recomputed = buildContentEvidence(payload, cmq, source, null);
  if (recomputed.verdict === 'rejected') return 'rejected';
  if (!contentSettled(recomputed)) return 'needs_review';
  if (recomputed.contentFingerprint !== stored.contentFingerprint) return 'changed';
  if (recomputed.verdict !== 'verified' && !approved) return 'needs_approval';
  return 'ok';
}

/** The teacher-facing reason a question can not join an exam. */
export function examQuestionMessage(verdict: CmqExamVerdict): string {
  switch (verdict) {
    case 'rejected':
      return 'این سؤال در سند بارگذاری‌شده پیدا نشد؛ سؤالی که از فایل استخراج نشده در آزمون قرار نمی‌گیرد.';
    case 'needs_review':
      return 'این سؤال با سند بارگذاری‌شده کاملاً تطبیق داده نشده است؛ تا تأیید کامل منبع، در آزمون قرار نمی‌گیرد.';
    case 'needs_approval':
      return 'این سؤال از نظر محتوا قابل تأیید است، اما معلم هنوز آن را صریحاً تأیید نکرده است؛ پیش از افزودن به آزمون، محتوای آن را تأیید کنید.';
    case 'changed':
      return 'محتوای این سؤال پس از تأیید منبع تغییر کرده است؛ باید دوباره بازبینی و تأیید شود.';
    case 'document_missing':
      return 'سند منبع این سؤال در این فضای کاری در دسترس نیست؛ صحت آن دوباره قابل بررسی نیست، بنابراین در آزمون قرار نمی‌گیرد. همان فایل منبع را در این فضای کاری بارگذاری کنید تا سؤال دوباره بررسی شود.';
    default:
      return 'این سؤال برای استفاده در آزمون معتبر نیست.';
  }
}
