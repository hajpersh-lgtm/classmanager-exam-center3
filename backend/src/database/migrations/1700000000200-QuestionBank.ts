import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 3 — the shared question bank.
 *
 *  - questions gains the workflow columns that separate a teacher's private
 *    bank from the cross-workspace shared bank (visibility, publish_status,
 *    moderation) and the provenance of an imported shared question.
 *  - question_reports holds teacher reports about shared content. A platform
 *    admin reviews them; publishing never exposes a workspace id or a teacher
 *    identity on its own.
 *
 * Purely additive: existing questions stay private and keep their data.
 */
export class QuestionBank1700000000200 implements MigrationInterface {
  name = 'QuestionBank1700000000200';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS visibility varchar(20) NOT NULL DEFAULT 'private'`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS publish_status varchar(20) NOT NULL DEFAULT 'private'`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS shared_at timestamptz`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS shared_by uuid REFERENCES users(id) ON DELETE SET NULL`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS report_count int NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS moderation_note text NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS source_question_id uuid`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS bank_version int NOT NULL DEFAULT 1`);

    await q.query(`DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'questions_visibility_chk') THEN
          ALTER TABLE questions ADD CONSTRAINT questions_visibility_chk CHECK (visibility IN ('private','shared'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'questions_publish_status_chk') THEN
          ALTER TABLE questions ADD CONSTRAINT questions_publish_status_chk CHECK (publish_status IN ('private','published','rejected'));
        END IF;
      END $$`);

    await q.query(`CREATE INDEX IF NOT EXISTS questions_shared_idx ON questions (publish_status, visibility, created_at DESC)`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_workspace_bank_idx ON questions (workspace_id, status, created_at DESC)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS question_reports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        question_id uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        reporter_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
        reason varchar(60) NOT NULL DEFAULT '',
        note text NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
        resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
        resolved_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT question_reports_unique_reporter UNIQUE (question_id, reporter_user_id)
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS question_reports_status_idx ON question_reports (status, created_at DESC)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS question_reports`);
    await q.query(`DROP INDEX IF EXISTS questions_shared_idx`);
    await q.query(`DROP INDEX IF EXISTS questions_workspace_bank_idx`);
    for (const column of [
      'bank_version',
      'source_question_id',
      'moderation_note',
      'report_count',
      'shared_by',
      'shared_at',
      'publish_status',
      'visibility'
    ]) {
      await q.query(`ALTER TABLE questions DROP COLUMN IF EXISTS ${column}`);
    }
  }
}
