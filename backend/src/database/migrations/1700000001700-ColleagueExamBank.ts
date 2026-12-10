import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 17 — the colleague exam bank.
 *
 * A teacher publishes a complete exam as a *template*; colleagues import a
 * personal copy into their own workspace. The template keeps every version's
 * frozen snapshot, so a later correction never rewrites what a colleague
 * already received, and the copy row records which version that colleague holds
 * so a new version can be offered without forcing a replacement.
 *
 * Immutability: a version row is written once and never updated. The receiving
 * teacher's own exam lives in `exams` and its student-facing content lives in
 * `exams.published_snapshot` — neither is touched by a template update.
 *
 * Non-destructive: new tables only.
 */
export class ColleagueExamBank1700000001700 implements MigrationInterface {
  name = 'ColleagueExamBank1700000001700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
        source_exam_id uuid REFERENCES exams(id) ON DELETE SET NULL,
        title varchar(200) NOT NULL,
        description text NOT NULL DEFAULT '',
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        duration_minutes integer NOT NULL DEFAULT 0,
        type varchar(20) NOT NULL DEFAULT 'graded',
        settings jsonb NOT NULL DEFAULT '{}'::jsonb,
        status varchar(20) NOT NULL DEFAULT 'published',
        current_version integer NOT NULL DEFAULT 1,
        question_count integer NOT NULL DEFAULT 0,
        total_score numeric NOT NULL DEFAULT 0,
        import_count integer NOT NULL DEFAULT 0,
        published_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exam_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        shared_exam_id uuid NOT NULL REFERENCES shared_exams(id) ON DELETE CASCADE,
        version integer NOT NULL,
        title varchar(200) NOT NULL,
        description text NOT NULL DEFAULT '',
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        duration_minutes integer NOT NULL DEFAULT 0,
        type varchar(20) NOT NULL DEFAULT 'graded',
        settings jsonb NOT NULL DEFAULT '{}'::jsonb,
        snapshot jsonb NOT NULL,
        note text NOT NULL DEFAULT '',
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (shared_exam_id, version)
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exam_copies (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        shared_exam_id uuid NOT NULL REFERENCES shared_exams(id) ON DELETE CASCADE,
        version integer NOT NULL,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        exam_id uuid REFERENCES exams(id) ON DELETE SET NULL,
        copied_by uuid REFERENCES users(id) ON DELETE SET NULL,
        pending_version integer,
        decided_at timestamptz,
        status varchar(20) NOT NULL DEFAULT 'active',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS shared_exams_filter_idx ON shared_exams (status, grade, subject)`);
    await q.query(`CREATE INDEX IF NOT EXISTS shared_exam_copies_exam_idx ON shared_exam_copies (exam_id)`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS shared_exam_copies_unique_uq
         ON shared_exam_copies (shared_exam_id, workspace_id)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS shared_exam_copies`);
    await q.query(`DROP TABLE IF EXISTS shared_exam_versions`);
    await q.query(`DROP TABLE IF EXISTS shared_exams`);
  }
}
