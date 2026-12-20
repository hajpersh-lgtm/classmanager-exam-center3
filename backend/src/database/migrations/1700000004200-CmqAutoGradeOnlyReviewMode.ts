import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schema version 42 — persist the CMQ conversion-only policy on its server
 * review session, so approval and import cannot be switched to ordinary mode
 * by a direct or modified client request.
 *
 * Rollback policy (deliberately documented, see `docs/CMQ_STANDARD_SPEC.md`
 * §12.2): `down()` drops the column the *current* code reads on every review
 * session, so it is only valid together with a code rollback — the schema is
 * then older than the entity, and a server running this version would fail on
 * its first review query. Nothing irreplaceable is destroyed: the flag is a
 * policy on an ephemeral review session (it expires on its own), not teacher
 * content, and no document, question or approval row is touched. The rollback is
 * therefore not gated on data, but it is not a production step either.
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
