import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 15 — the shared exam bank (بانک آزمون همکاران).
 *
 * A publication is a frozen copy: `shared_exams.snapshot` holds the whole exam
 * (questions, keys, points, settings) exactly as the publishing teacher had it,
 * so the source exam can be edited, archived or deleted without changing what
 * the bank shows or what any other teacher already received.
 *
 * `source_exam_id` deliberately carries no foreign key: deleting the teacher's
 * own draft must never remove the bank entry, and a withdrawn entry keeps its
 * row so imports made while it was published keep a usable history.
 *
 * `shared_exam_imports` is the provenance ledger for received copies. The copy
 * itself is a normal exam row in the receiving workspace (its own questions,
 * own publication snapshot), so every rule the exam tables already enforce —
 * student snapshots, answers, grades — applies to it unchanged.
 *
 * Non-destructive: two additive tables plus one nullable column on `exams`.
 */
export class SharedExamBank1700000001500 implements MigrationInterface {
  name = 'SharedExamBank1700000001500';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source_exam_id uuid,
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
        search_text text NOT NULL DEFAULT '',
        filters jsonb NOT NULL DEFAULT '{}'::jsonb,
        status varchar(20) NOT NULL DEFAULT 'published',
        snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
        designer_user_id uuid,
        designer_name varchar(160) NOT NULL DEFAULT '',
        published_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // One bank entry per source exam; publishing again refreshes that row.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS shared_exams_source_uq
        ON shared_exams (workspace_id, source_exam_id) WHERE source_exam_id IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exams_status_idx ON shared_exams (status, published_at DESC)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exams_workspace_idx ON shared_exams (workspace_id, status)
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS shared_exam_imports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        shared_exam_id uuid REFERENCES shared_exams(id) ON DELETE SET NULL,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        imported_by uuid,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS shared_exam_imports_exam_uq
        ON shared_exam_imports (exam_id)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exam_imports_workspace_idx
        ON shared_exam_imports (workspace_id, created_at DESC)
    `);

    // A received copy keeps the link to its bank entry. Nullable and without a
    // foreign key: the bank row may be withdrawn or removed, the copy stays.
    await q.query(`ALTER TABLE exams ADD COLUMN IF NOT EXISTS source_shared_exam_id uuid`);
    await q.query(`
      CREATE INDEX IF NOT EXISTS exams_source_shared_idx
        ON exams (source_shared_exam_id) WHERE source_shared_exam_id IS NOT NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS exams_source_shared_idx`);
    await q.query(`ALTER TABLE exams DROP COLUMN IF EXISTS source_shared_exam_id`);
    await q.query(`DROP TABLE IF EXISTS shared_exam_imports`);
    await q.query(`DROP TABLE IF EXISTS shared_exams`);
  }
}
