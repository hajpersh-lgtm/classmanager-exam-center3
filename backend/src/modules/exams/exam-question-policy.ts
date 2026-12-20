import { shared } from '../../shared/engine';
import { questionContentFingerprint } from '../questions/cmq-import-approval';
import { buildContentEvidence } from '../questions/cmq-source-verify';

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
 *    `canApproveContent` rule the approval and import gates use),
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
  | 'rejected'
  | 'changed'
  | 'document_missing';

export function cmqExamVerdict(payload: any, source: Record<string, any> | null): CmqExamVerdict {
  const cmq = payload && typeof payload.cmq === 'object' && payload.cmq ? payload.cmq : null;
  const stored = cmq && cmq.sourceEvidence && typeof cmq.sourceEvidence === 'object' ? cmq.sourceEvidence : null;
  // No grounding block: nothing was claimed, so nothing has to be re-proved.
  if (!stored) return 'not_cmq';
  if (stored.verdict === 'rejected') return 'rejected';
  // The same rule the approval and import gates apply: the document has to have
  // settled the content. A verdict left at `needs_review` only because the
  // answer's origin or the question's page was the extractor's own uncertainty
  // is a fact the teacher's approval settled, so it does not bar the exam.
  if (!shared.cmq.canApproveContent(stored)) return 'needs_review';
  // A verified verdict that can not be tied to the current content is not proof
  // of anything: the row was edited, restored or written by another path after
  // the evidence was taken.
  if (!stored.contentFingerprint || stored.contentFingerprint !== questionContentFingerprint(payload)) {
    return 'changed';
  }
  // The document the evidence names must still exist in this workspace; without
  // it the server can not re-check the verdict and refuses rather than assuming.
  if (!source) return 'document_missing';
  const recomputed = buildContentEvidence(payload, cmq, source, null);
  if (recomputed.verdict === 'rejected') return 'rejected';
  if (!shared.cmq.canApproveContent(recomputed)) return 'needs_review';
  if (recomputed.contentFingerprint !== stored.contentFingerprint) return 'changed';
  return 'ok';
}

/** The teacher-facing reason a question can not join an exam. */
export function examQuestionMessage(verdict: CmqExamVerdict): string {
  switch (verdict) {
    case 'rejected':
      return 'این سؤال در سند بارگذاری‌شده پیدا نشد؛ سؤالی که از فایل استخراج نشده در آزمون قرار نمی‌گیرد.';
    case 'needs_review':
      return 'این سؤال با سند بارگذاری‌شده کاملاً تطبیق داده نشده است؛ تا تأیید کامل منبع، در آزمون قرار نمی‌گیرد.';
    case 'changed':
      return 'محتوای این سؤال پس از تأیید منبع تغییر کرده است؛ باید دوباره بازبینی و تأیید شود.';
    case 'document_missing':
      return 'سند منبع این سؤال در دسترس نیست؛ صحت آن دوباره قابل بررسی نیست، بنابراین در آزمون قرار نمی‌گیرد.';
    default:
      return 'این سؤال برای استفاده در آزمون معتبر نیست.';
  }
}
