import { EntityManager } from 'typeorm';
import { Exam, ExamQuestion, Question, SharedExamImport } from '../../database/entities';
import { shared } from '../../shared/engine';
import { carryCmqProvenance } from '../questions/cmq-provenance';
import { registerQuestion } from '../questions/cmq-question-registry';
import { questionContentFingerprint } from '../questions/cmq-import-approval';

/**
 * Turning a frozen bank snapshot into an exam inside a receiving workspace.
 *
 * Used by two paths — the first receipt of a bank exam and the acceptance of a
 * newer version — so both build the copy the same way: brand-new exam row,
 * brand-new question rows, one provenance row. Nothing in the snapshot is
 * linked back to the designer, so editing the copy (or the source) can never
 * change the other side, and student attempts keep their own snapshots.
 */

/**
 * A snapshot question becomes a normal question in the receiving workspace:
 * the same payload shape the question bank and the exam builder already use.
 */
export function questionPayload(source: any) {
  const draft: any = shared.schema.normalizeQuestionDraft(Object.assign({}, source));
  if (Array.isArray(source.assets) && source.assets.length) draft.assets = source.assets;
  // The frozen snapshot carries the provenance the question was imported with;
  // the received copy keeps it. The copy relationship itself is the shared-exam
  // import ledger, so the payload's attribution is never rewritten.
  const provenance = carryCmqProvenance(source.cmq);
  if (provenance) draft.cmq = provenance;
  else if (source && typeof source === 'object' && Object.prototype.hasOwnProperty.call(source, 'cmq')) {
    // The snapshot claimed CMQ but its block did not survive sanitization (too
    // large, malformed, or carrying nothing usable). The question is still CMQ:
    // dropping the block would turn a source-grounded question into an ordinary
    // one in the receiving workspace. Keep an invalid marker so the exam gate
    // refuses it until a teacher re-grounds it — the same fallback the duplicate
    // and shared-question paths already use.
    draft.cmq = { invalidSourceBlock: true };
  }
  Object.assign(draft, shared.taxonomy.classification(draft));
  return draft;
}

export interface CopyInput {
  workspaceId: string;
  userId: string;
  /** The bank entry this copy came from; no foreign key, so history survives. */
  sharedExamId: string;
  versionId: string | null;
  versionNumber: number;
  /** The received copy this one replaces, when it came from an accepted update. */
  previousExamId?: string | null;
}

export async function copyExamFromSnapshot(tx: EntityManager, snapshot: any, input: CopyInput): Promise<Exam> {
  const content: any = snapshot || {};
  const questions: any[] = Array.isArray(content.questions) ? content.questions : [];
  if (!questions.length) throw new Error('snapshot has no questions');

  const exam = await tx.save(Exam, {
    workspaceId: input.workspaceId,
    title: String(content.title || 'آزمون دریافتی').slice(0, 200),
    description: String(content.description || '').slice(0, 4000),
    grade: String(content.grade || '').slice(0, 60),
    subject: String(content.subject || '').slice(0, 120),
    durationMinutes: Math.max(0, Math.floor(Number(content.durationMinutes) || 0)),
    type: content.type === 'practice' ? 'practice' : 'graded',
    settings: content.settings && typeof content.settings === 'object' ? content.settings : {},
    status: 'draft',
    createdBy: input.userId,
    sourceSharedExamId: input.sharedExamId,
    supersedesExamId: input.previousExamId || null
  });

  for (let index = 0; index < questions.length; index += 1) {
    const payload = questionPayload(questions[index] || {});
    const saved = await tx.save(Question, {
      workspaceId: input.workspaceId,
      type: payload.type,
      payload,
      searchText: shared.taxonomy.searchText(payload),
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      bankVersion: 1,
      createdBy: input.userId
    });
    // A received question is a brand-new row, so it gets its own registry entry:
    // a CMQ question stays CMQ in this workspace (and keeps the full source
    // gate), and a question that carries no CMQ block can only have reached the
    // bank through the publish gate, which refuses anything unclassified — so
    // `ordinary` here is a decision the server already made, not an assumption.
    await registerQuestion(tx, {
      questionId: saved.id,
      workspaceId: input.workspaceId,
      classification: payload.cmq ? 'cmq' : 'ordinary',
      classificationSource: 'copy',
      reviewStatus: payload.cmq ? 'needs_review' : 'approved',
      sourceDocumentId: payload.cmq && payload.cmq.sourceEvidence ? String(payload.cmq.sourceEvidence.documentId || '') || null : null,
      sourceDocumentHash: payload.cmq && payload.cmq.sourceEvidence ? String(payload.cmq.sourceEvidence.fileHash || '') || null : null,
      contentFingerprint: questionContentFingerprint(payload)
    });
    const points = Number((questions[index] || {}).points);
    await tx.insert(ExamQuestion, {
      examId: exam.id,
      questionId: saved.id,
      position: index,
      points: String(Number.isFinite(points) && points > 0 ? points : 1)
    });
  }

  await tx.save(SharedExamImport, {
    sharedExamId: input.sharedExamId,
    workspaceId: input.workspaceId,
    examId: exam.id,
    versionId: input.versionId,
    versionNumber: input.versionNumber,
    previousExamId: input.previousExamId || null,
    importedBy: input.userId
  });

  return exam;
}
