/*
 * The bank-publication CMQ boundary, in one place.
 *
 * Every route that makes a question visible outside its own workspace has to
 * ask the same two questions: what does the registry say this question is, and
 * does the source evidence still support publishing it? The teacher publish
 * route, the moderation restore, the platform-admin share and the moderation
 * centre all publish a row, so they all run this check — a route that skipped it
 * would be a way around the CMQ policy.
 *
 * It reads the registry and the source document through the caller's own
 * EntityManager, so when the caller is inside a transaction the decision is made
 * on the same snapshot as the write it authorizes.
 */

import { EntityManager } from 'typeorm';
import { errors } from '../../common/errors';
import { CmqSourceDocument } from '../../database/entities';
import { cmqBankVerdict, examQuestionMessage } from '../exams/exam-question-policy';
import { effectiveClassification, readRegistry } from './cmq-question-registry';

export interface BankPublishCandidate {
  id: string;
  workspaceId: string;
  payload: unknown;
}

/** The stored source document a CMQ payload points at, in the descriptor shape. */
async function sourceForEvidence(
  manager: EntityManager,
  workspaceId: string,
  evidence: any
): Promise<Record<string, any> | null> {
  if (!evidence || typeof evidence !== 'object') return null;
  const repository = manager.getRepository(CmqSourceDocument);
  const id = typeof evidence.documentId === 'string' ? evidence.documentId : '';
  let row = id ? await repository.findOne({ where: { id, workspaceId } }) : null;
  if (!row) {
    const fileHash = typeof evidence.fileHash === 'string' ? evidence.fileHash.toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(fileHash)) return null;
    row = await repository.findOne({ where: { workspaceId, fileHash } });
  }
  if (!row) return null;
  return {
    documentId: row.id,
    fileHash: row.fileHash,
    fileName: row.fileName,
    extractionStatus: row.extractionStatus,
    pageCount: row.pageCount,
    pages: Array.isArray(row.pages) ? row.pages : [],
    emptyPages: Array.isArray(row.emptyPages) ? row.emptyPages : []
  };
}

/**
 * Throws unless this question may be published to the shared bank.
 *
 * An unclassified row is refused: sharing it would hand another workspace a
 * question whose CMQ status nobody established, and that copy would inherit the
 * uncertainty as a brand-new row. A CMQ row whose evidence no longer supports
 * its content is refused with the exam gate's own message, so the teacher sees
 * the same reason everywhere.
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
  const payload: any = question.payload || {};
  const block = payload.cmq && typeof payload.cmq === 'object' && !Array.isArray(payload.cmq) ? payload.cmq : null;
  const evidence = block && block.sourceEvidence && typeof block.sourceEvidence === 'object' ? block.sourceEvidence : null;
  let verdict = cmqBankVerdict(payload, null, question.id, classification);
  if (verdict === 'document_missing') {
    const source = await sourceForEvidence(manager, question.workspaceId, evidence);
    verdict = cmqBankVerdict(payload, source, question.id, classification);
  }
  if (verdict !== 'ok' && verdict !== 'not_cmq') {
    throw errors.validation(examQuestionMessage(verdict), { questionId: question.id });
  }
}
