import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schema version 42 — persist the CMQ conversion-only policy on its server
 * review session, so approval and import cannot be switched to ordinary mode
 * by a direct or modified client request.
 */
export class CmqAutoGradeOnlyReviewMode1700000004200 implements MigrationInterface {
  name = 'CmqAutoGradeOnlyReviewMode1700000004200';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE cmq_import_reviews
      ADD COLUMN IF NOT EXISTS auto_grade_only boolean NOT NULL DEFAULT false
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE cmq_import_reviews DROP COLUMN IF EXISTS auto_grade_only');
  }
}
