import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 16 — exam versioning and approved replacement.
 *
 * A bank entry (`shared_exams`) keeps showing its newest content, but that
 * content now lives in `shared_exam_versions`: one immutable row per published
 * version, with the complete snapshot the receiving teacher will get. The old
 * row is never rewritten, so a teacher who received version 1 can still inspect
 * exactly what version 1 said after version 2 exists.
 *
 * `shared_exam_updates` is the per-workspace notification of a newer version.
 * It belongs to the receiving workspace, names the previously received copy,
 * and carries the teacher's own decision (pending | accepted | declined). One
 * row per (version, received copy): two teachers never share a decision.
 *
 * Non-destructive: two additive tables and nullable columns. Existing bank
 * entries become version 1 from the snapshot they already froze, and existing
 * provenance rows point at that version. Nothing is dropped or rewritten.
 */
export class SharedExamVersioning1700000001600 implements MigrationInterface {
  name = 'SharedExamVersioning1700000001600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exam_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        shared_exam_id uuid NOT NULL REFERENCES shared_exams(id) ON DELETE CASCADE,
        version int NOT NULL,
        snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
        content_hash varchar(64) NOT NULL DEFAULT '',
        title varchar(200) NOT NULL DEFAULT '',
        description text NOT NULL DEFAULT '',
        grade varchar(60) NOT NULL DEFAULT '',
        field varchar(120) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        chapter varchar(160) NOT NULL DEFAULT '',
        topic varchar(160) NOT NULL DEFAULT '',
        exam_type varchar(20) NOT NULL DEFAULT 'graded',
        difficulty varchar(20) NOT NULL DEFAULT '',
        duration_minutes int NOT NULL DEFAULT 0,
        question_count int NOT NULL DEFAULT 0,
        total_score numeric NOT NULL DEFAULT 0,
        status varchar(20) NOT NULL DEFAULT 'published',
        published_by uuid,
        published_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // The sequential number is the identity of a version inside its entry; the
    // unique index is the last line of defence against a duplicate publish.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS shared_exam_versions_uq
        ON shared_exam_versions (shared_exam_id, version)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exam_versions_entry_idx
        ON shared_exam_versions (shared_exam_id, version DESC)
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exam_updates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        shared_exam_id uuid NOT NULL REFERENCES shared_exams(id) ON DELETE CASCADE,
        version_id uuid NOT NULL REFERENCES shared_exam_versions(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        import_id uuid,
        exam_id uuid,
        from_version int NOT NULL DEFAULT 0,
        to_version int NOT NULL,
        exam_title varchar(200) NOT NULL DEFAULT '',
        designer_name varchar(160) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'pending',
        decided_by uuid,
        decided_at timestamptz,
        successor_exam_id uuid,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // One notice per (version, received copy): a retried publish or a repeated
    // acceptance can never create a second notification for the same teacher.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS shared_exam_updates_version_exam_uq
        ON shared_exam_updates (version_id, exam_id) WHERE exam_id IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exam_updates_workspace_idx
        ON shared_exam_updates (workspace_id, status, created_at DESC)
    `);

    // The bank entry's newest version, so a list can show it without a join.
    await q.query(`ALTER TABLE shared_exams ADD COLUMN IF NOT EXISTS current_version int NOT NULL DEFAULT 1`);
    // Provenance of a received copy: which version it came from and which copy
    // it replaced. Both nullable — older rows keep working unchanged.
    await q.query(`ALTER TABLE shared_exam_imports ADD COLUMN IF NOT EXISTS version_id uuid`);
    await q.query(`ALTER TABLE shared_exam_imports ADD COLUMN IF NOT EXISTS version_number int NOT NULL DEFAULT 1`);
    await q.query(`ALTER TABLE shared_exam_imports ADD COLUMN IF NOT EXISTS previous_exam_id uuid`);
    // The accepted successor points back at the copy it replaced. No foreign
    // key: deleting either exam must never cascade into the other's history.
    await q.query(`ALTER TABLE exams ADD COLUMN IF NOT EXISTS supersedes_exam_id uuid`);
    await q.query(`
      CREATE INDEX IF NOT EXISTS exams_supersedes_idx
        ON exams (supersedes_exam_id) WHERE supersedes_exam_id IS NOT NULL
    `);

    // Backfill: every entry that already froze a snapshot becomes version 1.
    // This invents nothing — the content is the snapshot the bank already held.
    await q.query(`
      INSERT INTO shared_exam_versions (
        shared_exam_id, version, snapshot, content_hash, title, description, grade, field,
        subject, chapter, topic, exam_type, difficulty, duration_minutes, question_count,
        total_score, status, published_by, published_at, created_at
      )
      SELECT s.id, 1, s.snapshot, '', s.title, s.description, s.grade, s.field,
             s.subject, s.chapter, s.topic, s.exam_type, s.difficulty, s.duration_minutes,
             s.question_count, s.total_score, 'published', s.designer_user_id,
             COALESCE(s.published_at, s.created_at), s.created_at
      FROM shared_exams s
      WHERE s.snapshot IS NOT NULL
        AND s.snapshot <> '{}'::jsonb
        AND NOT EXISTS (
          SELECT 1 FROM shared_exam_versions v WHERE v.shared_exam_id = s.id AND v.version = 1
        )
    `);
    await q.query(`
      UPDATE shared_exam_imports i
      SET version_id = v.id, version_number = 1
      FROM shared_exam_versions v
      WHERE v.shared_exam_id = i.shared_exam_id AND v.version = 1 AND i.version_id IS NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS exams_supersedes_idx`);
    await q.query(`ALTER TABLE exams DROP COLUMN IF EXISTS supersedes_exam_id`);
    await q.query(`ALTER TABLE shared_exam_imports DROP COLUMN IF EXISTS previous_exam_id`);
    await q.query(`ALTER TABLE shared_exam_imports DROP COLUMN IF EXISTS version_number`);
    await q.query(`ALTER TABLE shared_exam_imports DROP COLUMN IF EXISTS version_id`);
    await q.query(`ALTER TABLE shared_exams DROP COLUMN IF EXISTS current_version`);
    await q.query(`DROP TABLE IF EXISTS shared_exam_updates`);
    await q.query(`DROP TABLE IF EXISTS shared_exam_versions`);
  }
}
