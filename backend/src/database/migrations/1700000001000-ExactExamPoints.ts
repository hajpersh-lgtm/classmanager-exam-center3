import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 10 — exact exam question scores.
 *
 * A score stated by the source document must reach the exam unchanged, but
 * `exam_questions.points` was numeric(8,2) and silently rounded anything with
 * more than two decimals. The column becomes double precision, which stores
 * the JavaScript number the API received without further rounding. Existing
 * values are preserved (only widened), and the down migration restores the
 * previous type with the same two-decimal rounding.
 */
export class ExactExamPoints1700000001000 implements MigrationInterface {
  name = 'ExactExamPoints1700000001000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE exam_questions ALTER COLUMN points TYPE double precision USING points::double precision`);
    await q.query(`ALTER TABLE exam_questions ALTER COLUMN points SET DEFAULT 1`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE exam_questions ALTER COLUMN points TYPE numeric(8,2) USING round(points::numeric, 2)`
    );
    await q.query(`ALTER TABLE exam_questions ALTER COLUMN points SET DEFAULT 1`);
  }
}
