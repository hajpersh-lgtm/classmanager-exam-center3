import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 47 — how far a student has moved through an exam.
 *
 * An exam may now forbid going back to a question already left behind
 * (`settings.allowPreviousQuestion === false`). The rule cannot live in the
 * student's browser: a reload, a second tab or a direct request would each be
 * free to reopen question 1. The server therefore keeps, per attempt, the
 * furthest question the student has reached, in the attempt's own frozen order,
 * and refuses a write to anything earlier.
 *
 * `furthest_index` is operational progress, not a record of the student's work:
 * every attempt that already existed starts at 0, which is exactly the state of
 * a student who has not moved past the first question yet. No answer, mark or
 * submission is touched, and no exam gains the restriction retroactively —
 * an exam saved before this version carries no `allowPreviousQuestion` key, and
 * a missing key means "allowed".
 */
export class ExamNavigationProgress1700000004700 implements MigrationInterface {
  name = 'ExamNavigationProgress1700000004700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS furthest_index int');
    // Existing attempts have no recorded progress; zero is the honest value for
    // "has not moved past the first question", and it keeps the column NOT NULL
    // so no reader has to invent a meaning for NULL.
    await q.query('UPDATE exam_attempts SET furthest_index = 0 WHERE furthest_index IS NULL');
    await q.query('ALTER TABLE exam_attempts ALTER COLUMN furthest_index SET DEFAULT 0');
    await q.query('ALTER TABLE exam_attempts ALTER COLUMN furthest_index SET NOT NULL');
  }

  /**
   * Rollback drops the progress counter only. No answer, mark or released
   * result depends on it; the effect of a rollback is that the
   * "no going back" rule stops being enforced, which is the pre-version state.
   * It is still only valid together with a code rollback, because the current
   * application reads the column on every attempt write.
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE exam_attempts DROP COLUMN IF EXISTS furthest_index');
  }
}
