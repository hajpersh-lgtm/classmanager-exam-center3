import { shared } from '../../shared/engine';
import { questionContentFingerprint } from '../questions/cmq-import-approval';
import { cmqContentApproved } from '../questions/cmq-source-verify';
import type { CmqClassification } from '../questions/cmq-question-registry';

/**
 * Whether one question may be attached to an exam, and whether it may be
 * published.
 *
 * The teacher's own review is the approval. A question is ready when the
 * teacher approved exactly this content and the content is complete — a source
 * document, a PDF, extracted text or a match verdict is *not* part of the
 * decision. Historical source evidence may still travel with a question and is
 * kept untouched, but nothing is gated on it any more.
 *
 * The exam route has to answer, on the server and at the moment of the write:
 *
 *  - **what is this question?** The classification comes from the CMQ question
 *    registry, not from the payload. A missing `payload.cmq` key is not proof of
 *    anything: it is the exact fact an attacker removes. `cmq` keeps the full
 *    gate below; `ordinary` is a question the server created through the
 *    ordinary path; `legacy_unclassified` is a row with no evidence either way
 *    and is refused at publish;
 *  - is the question still `active`, or has it been archived (checked by the
 *    caller, which reads it under a share lock),
 *  - are every mandatory CMQ field present and structurally valid,
 *  - did this teacher explicitly approve this content — being approvable is not
 *    being approved,
 *  - is the content still the content that approval was given for, and
 *  - did this server issue that approval for this row?
 *
 * The last two are what stop a question from carrying an approval it earned
 * before it was edited, restored from a backup, or written by a path that did
 * not re-prove it. The check never trusts a value the client sent: the
 * fingerprint and the approval come from the payload the server stored, and the
 * approval's HMAC is verified here against the question's own row id.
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
  | 'needs_approval'
  | 'rejected'
  | 'changed'
  | 'incomplete'
  | 'unclassified';

/**
 * Whether the stored evidence carries an approval this server can prove for
 * *this* question row.
 *
 * `cmqContentApproved` only says the record is complete and names the same
 * content fingerprint; it can not tell a teacher's approval from a copied one.
 * The signature is what binds the approval to the row and the fingerprint, so an
 * approval lifted from another row — a restore of an older backup, a
 * shared-exam copy, a hand-written payload — verifies nowhere and authorizes
 * nothing. Without a row id or a usable signing key nothing verifies either, so
 * the answer is no.
 */
function approvalProven(evidence: any, questionRowId: string): boolean {
  return !!questionRowId && cmqContentApproved(evidence, questionRowId);
}

/** The evidence container a CMQ payload keeps its review record in. */
function storedEvidence(payload: any): Record<string, any> | null {
  const cmq = payload && typeof payload === 'object' ? payload.cmq : null;
  if (!cmq || typeof cmq !== 'object' || Array.isArray(cmq)) return null;
  const stored = cmq.sourceEvidence;
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : null;
}

/** The teacher's stored decision, when the question carries one. */
function storedDecision(payload: any): string | null {
  const stored = storedEvidence(payload);
  const review = stored && stored.review && typeof stored.review === 'object' ? stored.review : null;
  const decision = review ? String(review.status || '') : '';
  return decision === 'rejected' || decision === 'needs_edit' || decision === 'approved' ? decision : null;
}

/** Every mandatory field this question is missing, from the shared rule. */
export function cmqMissingFields(payload: any): Array<{ field: string; label: string; message: string }> {
  const rows = shared.cmq.missingMandatoryFields(payload);
  return Array.isArray(rows) ? rows : [];
}

/** The teacher-facing reason a question can not be approved yet. */
export function incompleteMessage(payload: any): string {
  const missing = cmqMissingFields(payload);
  if (!missing.length) return '';
  const labels = missing.map((row) => row.label).filter(Boolean);
  return `این سؤال کامل نیست؛ این فیلدها باید تکمیل شوند: ${labels.join('، ')}.`;
}

/**
 * The CMQ gate itself, for a question the registry says is CMQ.
 *
 * The registry says this row is CMQ. A marker that is missing, null, a
 * primitive, an array or a malformed object can not downgrade it to an ordinary
 * question: it is a CMQ row whose block is gone, which is precisely the state
 * that must fail closed — and that a teacher can repair by reviewing it again.
 */
function cmqGate(payload: any, questionRowId: string): CmqExamVerdict {
  const cmq = payload && typeof payload === 'object' ? payload.cmq : undefined;
  if (!cmq || typeof cmq !== 'object' || Array.isArray(cmq)) return 'needs_approval';
  // A teacher's explicit rejection stands until the question is reviewed again.
  if (storedDecision(payload) === 'rejected') return 'rejected';
  // Completeness first: an incomplete question is never approvable, so telling
  // the teacher "not approved" would hide the field they have to fix.
  if (cmqMissingFields(payload).length) return 'incomplete';
  const stored = storedEvidence(payload);
  if (!stored || !approvalProven(stored, questionRowId)) return 'needs_approval';
  // Evidence that can not be tied to the current content is not proof of
  // anything: the row was edited, restored or written by another path after the
  // approval was taken.
  const fingerprint = typeof stored.contentFingerprint === 'string' ? stored.contentFingerprint : '';
  if (!fingerprint || fingerprint !== questionContentFingerprint(payload)) return 'changed';
  return 'ok';
}

/**
 * The verdict for a question being attached to an exam or published with one.
 *
 * `classification` is the registry's answer, and it decides which rule applies:
 *
 *  - `ordinary` — no CMQ policy at all (`not_cmq`), and the bank rules alone
 *    decide;
 *  - `cmq` — the gate above, whatever the payload looks like now;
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
  _source: Record<string, any> | null,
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
  return cmqGate(payload, questionRowId);
}

/**
 * The verdict for a question a teacher is sharing to the cross-workspace bank.
 *
 * Same gate, but a `legacy_unclassified` row is not the CMQ gate's business: it
 * claims no CMQ block, exactly like an ordinary one, and blocking it here would
 * stop every pre-registry question from being shared without making anything
 * safer — the publishable-exam decision is where an unclassified row is refused.
 */
export function cmqBankVerdict(
  payload: any,
  _source: Record<string, any> | null,
  questionRowId: string,
  classification?: CmqClassification
): CmqExamVerdict {
  if (classification === 'ordinary' || classification === 'legacy_unclassified') return 'not_cmq';
  const claimsCmq =
    !!payload &&
    typeof payload === 'object' &&
    Object.prototype.hasOwnProperty.call(payload, 'cmq');
  if (classification !== 'cmq' && !claimsCmq) return 'not_cmq';
  return cmqGate(payload, questionRowId);
}

/**
 * The provenance state the question bank shows for one question.
 *
 * It answers the teacher's question — "may I use this question, and if not,
 * why?" — with the same rules the exam gate applies, read from the registry
 * rather than from the payload: `classification` comes from
 * `effectiveClassification`, so a stripped marker can not turn a CMQ row into an
 * ordinary one.
 */
export type CmqProvenanceStatus =
  | 'ordinary'
  | 'approved'
  | 'needs_approval'
  | 'rejected'
  | 'changed'
  | 'incomplete'
  | 'unclassified';

export interface CmqProvenanceSummary {
  status: CmqProvenanceStatus;
  /** Why the question can not be used as-is; empty when it is ready. */
  reason: string;
}

export function cmqProvenanceStatus(
  payload: any,
  questionRowId: string,
  classification: CmqClassification
): CmqProvenanceSummary {
  if (classification === 'ordinary') return { status: 'ordinary', reason: '' };
  if (classification !== 'cmq') return { status: 'unclassified', reason: examQuestionMessage('unclassified') };
  const verdict = cmqGate(payload, questionRowId);
  if (verdict === 'ok') return { status: 'approved', reason: '' };
  if (verdict === 'incomplete') return { status: 'incomplete', reason: incompleteMessage(payload) };
  if (verdict === 'rejected') return { status: 'rejected', reason: examQuestionMessage('rejected') };
  if (verdict === 'changed') return { status: 'changed', reason: examQuestionMessage('changed') };
  return { status: 'needs_approval', reason: examQuestionMessage('needs_approval') };
}

/** The teacher-facing reason a question can not join an exam. */
export function examQuestionMessage(verdict: CmqExamVerdict): string {
  switch (verdict) {
    case 'rejected':
      return 'این سؤال را معلم رد کرده است؛ تا بازبینی و تأیید دوباره در آزمون قرار نمی‌گیرد.';
    case 'needs_approval':
      return 'این سؤال هنوز تأیید معلم را ندارد؛ پیش از افزودن به آزمون، محتوای آن را بررسی و تأیید کنید.';
    case 'changed':
      return 'محتوای این سؤال پس از تأیید تغییر کرده است؛ باید دوباره بازبینی و تأیید شود.';
    case 'incomplete':
      return 'این سؤال کامل نیست و تا تکمیل فیلدهای اجباری قابل استفاده در آزمون نیست.';
    case 'unclassified':
      return 'این سؤال در سوابق سرور طبقه‌بندی نشده است، بنابراین در آزمون قابل انتشار قرار نمی‌گیرد. ابتدا سؤال‌های قدیمی بانک را طبقه‌بندی کنید.';
    default:
      return 'این سؤال برای استفاده در آزمون معتبر نیست.';
  }
}
