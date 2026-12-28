import { MigrationInterface, QueryRunner } from 'typeorm';

/** Schema version 55 — persist explicit teacher approval of AI grading suggestions. */
export class AiExamGradingBatchApproval1700000005500 implements MigrationInterface {
  name = 'AiExamGradingBatchApproval1700000005500';

  public async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE ai_exam_grading_batch_items DROP CONSTRAINT ai_exam_grading_batch_items_status_chk');
    await q.query(`
      ALTER TABLE ai_exam_grading_batch_items
        ADD CONSTRAINT ai_exam_grading_batch_items_status_chk
        CHECK (status IN ('queued', 'processing', 'ready_for_review', 'needs_teacher_review', 'skipped', 'failed', 'approved'))
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`
      UPDATE ai_exam_grading_batch_items SET status = 'ready_for_review'
       WHERE status = 'approved'
    `);
    await q.query('ALTER TABLE ai_exam_grading_batch_items DROP CONSTRAINT ai_exam_grading_batch_items_status_chk');
    await q.query(`
      ALTER TABLE ai_exam_grading_batch_items
        ADD CONSTRAINT ai_exam_grading_batch_items_status_chk
        CHECK (status IN ('queued', 'processing', 'ready_for_review', 'needs_teacher_review', 'skipped', 'failed'))
    `);
  }
}
