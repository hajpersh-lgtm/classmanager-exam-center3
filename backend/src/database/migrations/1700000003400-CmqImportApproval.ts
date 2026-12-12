import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 34 — Server Mode CMQ import approval (R3).
 *
 * Purely additive. Two tables make "no question enters the bank without an
 * explicit teacher approval" a database fact rather than a UI rule:
 *
 *  - `cmq_import_reviews` — one server-minted review session per package review,
 *    bound to one workspace and one teacher and expiring on its own.
 *  - `cmq_import_approvals` — one explicit per-question approval, carrying the
 *    SHA-256 of the exact reviewed content so an edit after approval invalidates
 *    it. The unique index makes a re-approval an update of the same draft
 *    instead of a second, competing record.
 *
 * There are no foreign keys to `questions`: an approval exists before any
 * question row does, and a consumed approval is deleted after the import.
 * Nothing is back-filled — a question imported before this version keeps its
 * history exactly as it was.
 */
export class CmqImportApproval1700000003400 implements MigrationInterface {
  name = 'CmqImportApproval1700000003400';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS cmq_import_reviews (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL,
        teacher_id uuid NOT NULL,
        source_file varchar(180) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'open',
        imported_count int NOT NULL DEFAULT 0,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_import_reviews_owner_idx
        ON cmq_import_reviews (workspace_id, teacher_id)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_import_reviews_expiry_idx
        ON cmq_import_reviews (expires_at)
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS cmq_import_approvals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        review_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        teacher_id uuid NOT NULL,
        draft_key varchar(64) NOT NULL,
        content_hash varchar(64) NOT NULL,
        position int NOT NULL DEFAULT 0,
        approved_at timestamptz NOT NULL DEFAULT now(),
        consumed_at timestamptz,
        CONSTRAINT cmq_import_approvals_review_draft_uq UNIQUE (review_id, draft_key)
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_import_approvals_owner_idx
        ON cmq_import_approvals (workspace_id, teacher_id, review_id)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS cmq_import_approvals');
    await q.query('DROP TABLE IF EXISTS cmq_import_reviews');
  }
}
