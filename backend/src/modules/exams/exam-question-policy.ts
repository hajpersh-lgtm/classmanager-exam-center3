import { shared } from '../../shared/engine';
import { questionContentFingerprint } from '../questions/cmq-import-approval';
import { buildContentEvidence, cmqContentApproved } from '../questions/cmq-source-verify';
import type { CmqClassification } from '../questions/cmq-question-registry';

/**
 * Whether one question may be attached to an exam, and whether it may be
 * published.
 *
 * A question in the bank is not automatically an exam question. The exam route
 * has to answer, on the server and at the moment of the write:
 *
 *  - **what is this question?** The classification comes from the CMQ question
 *    registry, not from the payload. A missing `payload.cmq` key is not proof of
 *    anything: it is the exact fact an attacker removes. `cmq` keeps the full
 *    gate below; `ordinary` is a question the server created through the
 *    ordinary path; `legacy_unclassified` is a row with no evidence either way
 *    and is refused at publish;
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
 * Two entry points, because the two decisions differ in exactly one place: a
 * legacy row may not reach a **publishable exam** (`cmqExamVerdict`), but it is
 * not the CMQ gate's business when a teacher shares their own ordinary question
 * to the bank (`cmqBankVerdict`). Neither treats an unclassified row as CMQ
 * evidence, and neither lets a `cmq` row skip the gate.
 */

export type CmqExamVerdict =
  | 'not_cmq'
  | 'ok'
  | 'needs_review'
  | 'needs_approval'
  | 'rejected'
  | 'changed'
  | 'document_missing'
  | 'unclassified';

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
 * The CMQ gate itself, for a question the registry says is CMQ.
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
function cmqGate(payload: any, source: Record<string, any> | null, questionRowId: string): CmqExamVerdict {
  // The registry says this row is CMQ. A marker that is missing, null, a
  // primitive, an array or a malformed object can not downgrade it to an
  // ordinary question: it is a CMQ row whose grounding block is gone, which is
  // precisely the state that must fail closed.
  const cmq = payload && typeof payload === 'object' ? payload.cmq : undefined;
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

/**
 * The verdict for a question being attached to an exam or published with one.
 *
 * `classification` is the registry's answer, and it decides which rule applies:
 *
 *  - `ordinary` — no CMQ policy at all (`not_cmq`), and the bank rules alone
 *    decide;
 *  - `cmq` — the full gate above, whatever the payload looks like now;
 *  - `legacy_unclassified` (or anything unrecognised) — `unclassified`: it may
 *    sit in a draft, but it can not reach a publishable exam until a teacher
 *    records what it is.
 *
 * A caller that has no registry row passes `undefined`; the answer then comes
 * from the payload alone, which can only ever be `cmq` or `unclassified`. It is
 * never `not_cmq`, so an unread registry can not turn a question ordinary.
 */
export function cmqExamVerdict(
  payload: any,
  source: Record<string, any> | null,
  questionRowId: string,
  classification?: CmqClassification
): CmqExamVerdict {
  const kind: CmqClassification =
    classification === 'cmq' || classification === 'ordinary' || classification === 'legacy_unclassified'
      ? classification
      : payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'cmq')
        ? 'cmq'
        : 'legacy_unclassified';
  if (kind === 'ordinary') return 'not_cmq';
  if (kind === 'legacy_unclassified') return 'unclassified';
  return cmqGate(payload, source, questionRowId);
}

/**
 * The verdict for a question a teacher is sharing to the cross-workspace bank.
 *
 * Same CMQ gate, but a `legacy_unclassified` row is not the CMQ gate's business:
 * it claims no source, exactly like an ordinary one, and blocking it here would
 * stop every pre-registry question from being shared without making anything
 * safer — the publishable-exam decision is where an unclassified row is refused.
 */
export function cmqBankVerdict(
  payload: any,
  source: Record<string, any> | null,
  questionRowId: string,
  classification?: CmqClassification
): CmqExamVerdict {
  if (classification === 'ordinary' || classification === 'legacy_unclassified') return 'not_cmq';
  const claimsCmq =
    !!payload &&
    typeof payload === 'object' &&
    Object.prototype.hasOwnProperty.call(payload, 'cmq');
  if (classification !== 'cmq' && !claimsCmq) return 'not_cmq';
  return cmqGate(payload, source, questionRowId);
}

/**
 * The provenance state the question bank shows for one question.
 *
 * It answers the teacher's question — "may I use this question, and if not,
 * why?" — with the same rules the exam gate applies, read from the registry
 * rather than from the payload: `classification` comes from
 * `effectiveClassification`, so a stripped marker can not turn a CMQ row into an
 * ordinary one. `sourceAvailable` says whether the document the evidence names
 * (by id, or by the same bytes) is readable in this workspace; the gate re-reads
 * it at attach time, and the list only reports what the gate would find.
 */
export type CmqProvenanceStatus =
  | 'ordinary'
  | 'verified'
  | 'needs_review'
  | 'needs_approval'
  | 'changed'
  | 'invalid'
  | 'missing_source'
  | 'unclassified';

export interface CmqProvenanceSummary {
  status: CmqProvenanceStatus;
  /** Why the question can not be used as-is; empty when it is ready. */
  reason: string;
}

export function cmqProvenanceStatus(
  payload: any,
  questionRowId: string,
  classification: CmqClassification,
  sourceAvailable = false
): CmqProvenanceSummary {
  if (classification === 'ordinary') return { status: 'ordinary', reason: '' };
  if (classification !== 'cmq') return { status: 'unclassified', reason: examQuestionMessage('unclassified') };
  const cmq = payload && typeof payload === 'object' ? payload.cmq : undefined;
  if (!cmq || typeof cmq !== 'object' || Array.isArray(cmq)) {
    return {
      status: 'missing_source',
      reason: 'بلوک منبع این سؤال ناقص یا نامعتبر است؛ تا بازبینی و تأیید مجدد منبع در آزمون قابل استفاده نیست.'
    };
  }
  const stored =
    cmq.sourceEvidence && typeof cmq.sourceEvidence === 'object' && !Array.isArray(cmq.sourceEvidence)
      ? cmq.sourceEvidence
      : null;
  if (!stored) {
    return {
      status: 'missing_source',
      reason: 'شاهد منبع این سؤال ثبت نشده است؛ تا اتصال سند منبع در آزمون قابل استفاده نیست.'
    };
  }
  if (stored.verdict === 'rejected') return { status: 'invalid', reason: examQuestionMessage('rejected') };
  if (!stored.contentFingerprint || stored.contentFingerprint !== questionContentFingerprint(payload)) {
    return { status: 'changed', reason: examQuestionMessage('changed') };
  }
  if (!contentSettled(stored)) return { status: 'needs_review', reason: examQuestionMessage('needs_review') };
  // Approvable is not approved: a `needs_review` verdict needs the teacher's
  // explicit approval before it may be used. A `verified` verdict does not.
  if (stored.verdict !== 'verified' && !approvalProven(stored, questionRowId)) {
    return { status: 'needs_approval', reason: examQuestionMessage('needs_approval') };
  }
  if (!sourceAvailable) return { status: 'missing_source', reason: examQuestionMessage('document_missing') };
  return { status: 'verified', reason: '' };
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
    case 'unclassified':
      return 'این سؤال در سوابق سرور طبقه‌بندی نشده است، بنابراین در آزمون قابل انتشار قرار نمی‌گیرد. ابتدا سؤال‌های قدیمی بانک را طبقه‌بندی کنید.';
    default:
      return 'این سؤال برای استفاده در آزمون معتبر نیست.';
  }
}
