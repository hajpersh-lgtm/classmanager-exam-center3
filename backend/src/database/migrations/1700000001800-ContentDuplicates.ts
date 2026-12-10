import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 18 — duplicate content detection.
 *
 * Every question/exam/game carries a normalized content hash. An exact repeat
 * is removed from the public bank (never from exam snapshots, answers or
 * scores); a near repeat is only reported to the administrator for review.
 * The `content_duplicates` table is the permanent, explainable record of both
 * decisions, so an automatic removal can always be traced and reverted.
 *
 * Non-destructive: additive columns with defaults, plus one new table.
 */
export class ContentDuplicates1700000001800 implements MigrationInterface {
  name = 'ContentDuplicates1700000001800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE exams ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_content_hash_idx ON questions (content_hash)`);
    await q.query(`CREATE INDEX IF NOT EXISTS exams_content_hash_idx ON exams (content_hash)`);
    await q.query(`CREATE INDEX IF NOT EXISTS games_content_hash_idx ON games (content_hash)`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS content_duplicates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind varchar(20) NOT NULL,
        content_hash varchar(64) NOT NULL DEFAULT '',
        canonical_id uuid,
        duplicate_id uuid,
        workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
        status varchar(20) NOT NULL DEFAULT 'reported',
        reason varchar(40) NOT NULL DEFAULT '',
        similarity numeric(5,2),
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
        resolved_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS content_duplicates_kind_status_idx ON content_duplicates (kind, status)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS content_duplicates`);
    await q.query(`DROP INDEX IF EXISTS games_content_hash_idx`);
    await q.query(`DROP INDEX IF EXISTS exams_content_hash_idx`);
    await q.query(`DROP INDEX IF EXISTS questions_content_hash_idx`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS content_hash`);
    await q.query(`ALTER TABLE exams DROP COLUMN IF EXISTS content_hash`);
    await q.query(`ALTER TABLE questions DROP COLUMN IF EXISTS content_hash`);
  }
}
