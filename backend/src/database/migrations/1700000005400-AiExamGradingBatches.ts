import { MigrationInterface, QueryRunner } from 'typeorm';

/** Schema version 54 — durable, resumable AI grading batches scoped to one exam. */
export class AiExamGradingBatches1700000005400 implements MigrationInterface {
  name = 'AiExamGradingBatches1700000005400';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE ai_exam_grading_batches (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        requested_by uuid NOT NULL REFERENCES users(id),
        status varchar(24) NOT NULL DEFAULT 'queued',
        total_items integer NOT NULL DEFAULT 0,
        processed_items integer NOT NULL DEFAULT 0,
        review_required_items integer NOT NULL DEFAULT 0,
        failed_items integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_exam_grading_batches_status_chk
          CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_issues')),
        CONSTRAINT ai_exam_grading_batches_counts_chk
          CHECK (total_items >= 0 AND processed_items >= 0 AND review_required_items >= 0 AND failed_items >= 0
            AND processed_items <= total_items)
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX ai_exam_grading_batches_one_active_exam_uq
        ON ai_exam_grading_batches (exam_id)
        WHERE status IN ('queued', 'processing')
    `);
    await q.query(`
      CREATE TABLE ai_exam_grading_batch_items (
        id bigserial PRIMARY KEY,
        batch_id uuid NOT NULL REFERENCES ai_exam_grading_batches(id) ON DELETE CASCADE,
        attempt_id uuid NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
        status varchar(24) NOT NULL DEFAULT 'queued',
        suggestions jsonb NOT NULL DEFAULT '[]'::jsonb,
        provider varchar(60),
        model varchar(120),
        latency_ms integer,
        error_code varchar(100),
        attempts integer NOT NULL DEFAULT 0,
        lease_until timestamptz,
        processed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_exam_grading_batch_items_status_chk
          CHECK (status IN ('queued', 'processing', 'ready_for_review', 'needs_teacher_review', 'skipped', 'failed')),
        CONSTRAINT ai_exam_grading_batch_items_attempt_uq UNIQUE (batch_id, attempt_id),
        CONSTRAINT ai_exam_grading_batch_items_attempts_chk CHECK (attempts >= 0)
      )
    `);
    await q.query(`
      CREATE INDEX ai_exam_grading_batch_items_queue_idx
        ON ai_exam_grading_batch_items (status, lease_until, id)
        WHERE status IN ('queued', 'processing')
    `);
    await q.query(`
      CREATE INDEX ai_exam_grading_batch_items_batch_idx
        ON ai_exam_grading_batch_items (batch_id, status, id)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS ai_exam_grading_batch_items_batch_idx');
    await q.query('DROP INDEX IF EXISTS ai_exam_grading_batch_items_queue_idx');
    await q.query('DROP TABLE IF EXISTS ai_exam_grading_batch_items');
    await q.query('DROP INDEX IF EXISTS ai_exam_grading_batches_one_active_exam_uq');
    await q.query('DROP TABLE IF EXISTS ai_exam_grading_batches');
  }
}
