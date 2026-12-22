/*
 * The bank-publication CMQ boundary, in one place.
 *
 * Every route that makes a question visible outside its own workspace has to
 * ask the same two questions: what does the registry say this question is, and
 * has a teacher approved this exact content? The teacher publish route, the
 * moderation restore, the platform-admin share and the moderation centre all
 * publish a row, so they all run this check — a route that skipped it would be a
 * way around the CMQ policy.
 *
 * It reads the registry through the caller's own EntityManager, so when the
 * caller is inside a transaction the decision is made on the same snapshot as
 * the write it authorizes. A source document is never read: the approval is the
 * teacher's decision, not the file's.
 */

import { EntityManager } from 'typeorm';
import { errors } from '../../common/errors';
import { cmqBankVerdict, examQuestionMessage, incompleteMessage } from '../exams/exam-question-policy';
import { effectiveClassification, readRegistry } from './cmq-question-registry';

export interface BankPublishCandidate {
  id: string;
  workspaceId: string;
  payload: unknown;
}

/**
 * Throws unless this question may be published to the shared bank.
 *
 * An unclassified row is refused: sharing it would hand another workspace a
 * question whose CMQ status nobody established, and that copy would inherit the
 * uncertainty as a brand-new row. A CMQ row that is incomplete, rejected or not
 * approved for this exact content is refused with the same message the teacher
 * sees everywhere else.
 */
export async function assertBankPublishable(manager: EntityManager, question: BankPublishCandidate): Promise<void> {
  const registry = await readRegistry(manager, question.workspaceId, [question.id]);
  const classification = effectiveClassification(registry.get(question.id), question.payload, question.workspaceId);
  if (classification === 'legacy_unclassified') {
    throw errors.validation(
      'این سؤال در سوابق سرور طبقه‌بندی نشده است و پیش از انتشار در بانک مشترک باید طبقه‌بندی شود.',
      { questionId: question.id, code: 'CMQ_UNCLASSIFIED' }
    );
  }
  const verdict = cmqBankVerdict(question.payload, null, question.id, classification);
  if (verdict !== 'ok' && verdict !== 'not_cmq') {
    throw errors.validation(
      verdict === 'incomplete' ? incompleteMessage(question.payload) : examQuestionMessage(verdict),
      { questionId: question.id }
    );
  }
}
