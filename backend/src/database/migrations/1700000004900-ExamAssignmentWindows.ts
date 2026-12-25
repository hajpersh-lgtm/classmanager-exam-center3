import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 49 — each assignment carries its own window and rules.
 *
 * Until now an assignment had one timestamp (`due_at`, the end of its window)
 * and inherited the exam's duration and controls. A teacher who assigned the
 * same exam to two classes could not give them different start times, durations
 * or navigation rules.
 *
 * Three columns are added, all additive and all nullable/defaulted so every
 * existing assignment keeps its current behaviour:
 *
 * - `starts_at` — when the assignment opens. NULL means "no opening time", the
 *   state of every assignment created before this version.
 * - `duration_minutes` — the editable duration for this assignment. NULL means
 *   "use the exam's own duration", which is exactly what the old code did, so
 *   no historical assignment changes length.
 * - `settings` — per-assignment overrides (`shuffleQuestions`,
 *   `allowPreviousQuestion`). An empty object means "inherit the exam", which
 *   is again the old behaviour; the attempt resolves the effective controls
 *   once, at start, and freezes them on its own snapshot.
 *
 * `due_at` already exists and stays the assignment's end time; it is reused,
 * never duplicated. No attempt, answer, grading record or published result is
 * read or written here, and no assignment gains a start time, duration or rule
 * it did not already have.
 */
export class ExamAssignmentWindows1700000004900 implements MigrationInterface {
  name = 'ExamAssignmentWindows1700000004900';

  public async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE exam_assignments ADD COLUMN IF NOT EXISTS starts_at timestamptz');
    await q.query('ALTER TABLE exam_assignments ADD COLUMN IF NOT EXISTS duration_minutes int');
    await q.query("ALTER TABLE exam_assignments ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb");
    // A start after the end can never describe a usable window. Existing rows
    // have no start time, so this only guards new writes; it is added as a
    // NOT VALID constraint first so a legacy row can never block the migration.
    await q.query(
      `ALTER TABLE exam_assignments ADD CONSTRAINT exam_assignments_window_check
         CHECK (starts_at IS NULL OR due_at IS NULL OR starts_at < due_at) NOT VALID`
    );
    await q.query('ALTER TABLE exam_assignments VALIDATE CONSTRAINT exam_assignments_window_check');
  }

  /**
   * Rollback drops the three columns and the window constraint. The exam, its
   * questions, attempts and results stay untouched; the only effect is that
   * every assignment returns to the single end-time model it had before.
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE exam_assignments DROP CONSTRAINT IF EXISTS exam_assignments_window_check');
    await q.query('ALTER TABLE exam_assignments DROP COLUMN IF EXISTS settings');
    await q.query('ALTER TABLE exam_assignments DROP COLUMN IF EXISTS duration_minutes');
    await q.query('ALTER TABLE exam_assignments DROP COLUMN IF EXISTS starts_at');
  }
}
