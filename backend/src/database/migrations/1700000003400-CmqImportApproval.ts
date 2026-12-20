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

  /**
   * Rollback policy (data-safe, same gate as migration 43):
   *
   * `down()` drops `cmq_import_approvals` and `cmq_import_reviews`, which
   * destroys every open review session and — with it — the approvals that are
   * the only proof of who approved what, so it is refused while either table
   * holds a row, unless the operator explicitly acknowledges the loss with
   * `cmq.allow_destructive_rollback = 'on'`. A refused rollback changes
   * nothing; the safe path is a `pg_dump` of the two tables first.
   *
   * This rollback also removes tables the *current* application code requires
   * (every import-review endpoint reads them), so it is only valid together
   * with a rollback of the code to a version that predates this migration —
   * never as a schema-only operation on a live application.
   */
  public async down(q: QueryRunner): Promise<void> {
    const [{ reviews }] = await q.query(`SELECT count(*)::int AS reviews FROM cmq_import_reviews`);
    const [{ approvals }] = await q.query(`SELECT count(*)::int AS approvals FROM cmq_import_approvals`);
    if (Number(reviews) > 0 || Number(approvals) > 0) {
      const [setting] = await q.query(
        `SELECT current_setting('cmq.allow_destructive_rollback', true) AS flag`
      );
      if (String((setting && setting.flag) || '').trim().toLowerCase() !== 'on') {
        throw new Error(
          `Refusing to roll back the CMQ import-approval migration: it would permanently delete ${reviews} review session(s) ` +
            `and ${approvals} approval(s), and an approval is the only proof of who approved what. Back them up first ` +
            `(pg_dump --table=cmq_import_reviews --table=cmq_import_approvals --data-only <database>), then, only if the loss is intended, ` +
            `run with cmq.allow_destructive_rollback = 'on' (for example: ALTER DATABASE <database> SET cmq.allow_destructive_rollback = 'on'). ` +
            'Nothing was changed by this attempt.'
        );
      }
    }
    await q.query('DROP TABLE IF EXISTS cmq_import_approvals');
    await q.query('DROP TABLE IF EXISTS cmq_import_reviews');
  }
}
