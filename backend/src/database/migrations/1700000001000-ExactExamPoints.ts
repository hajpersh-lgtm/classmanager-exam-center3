import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 10 — exact exam question scores.
 *
 * A score stated by the source document must reach the exam unchanged, but
 * `exam_questions.points` was numeric(8,2) and silently rounded anything with
 * more than two decimals. The column becomes numeric without a precision or
 * scale, which keeps every decimal digit of the score exactly as it was
 * stated instead of approximating it as binary floating point. Existing
 * values are preserved (only widened), and the down migration restores the
 * previous type with the same two-decimal rounding.
 */
export class ExactExamPoints1700000001000 implements MigrationInterface {
  name = 'ExactExamPoints1700000001000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE exam_questions ALTER COLUMN points TYPE numeric USING points::numeric`);
    await q.query(`ALTER TABLE exam_questions ALTER COLUMN points SET DEFAULT 1`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // numeric(8,2) tops out below 1,000,000. Refuse an explicit, actionable
    // failure instead of letting the ALTER abort mid-rollback with a numeric
    // overflow that names no row and no cause.
    const overflow = await q.query(
      `SELECT count(*)::int AS n FROM exam_questions WHERE points IS NOT NULL AND abs(points) >= 1000000`
    );
    const blocked = Number(overflow && overflow[0] && overflow[0].n) || 0;
    if (blocked > 0) {
      throw new Error(
        `ExactExamPoints cannot be rolled back: ${blocked} exam question(s) carry a score that numeric(8,2) ` +
          'cannot represent. Correct those scores before rolling back this migration.'
      );
    }
    await q.query(
      `ALTER TABLE exam_questions ALTER COLUMN points TYPE numeric(8,2) USING round(points::numeric, 2)`
    );
    await q.query(`ALTER TABLE exam_questions ALTER COLUMN points SET DEFAULT 1`);
  }
}
