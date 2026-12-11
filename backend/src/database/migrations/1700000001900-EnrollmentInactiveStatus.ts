import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 19 — a deactivated membership stays a membership.
 *
 * Turning a student's account off from the teacher panel used to mark the
 * enrollment `removed`, which is indistinguishable from cutting the membership
 * and made re-activation impossible. Deactivation now keeps the row as
 * `inactive`: reads still require `active`, while the same teacher can switch
 * the account back on. The status domain gains the new value; no row changes
 * meaning and nothing is rewritten.
 */
export class EnrollmentInactiveStatus1700000001900 implements MigrationInterface {
  name = 'EnrollmentInactiveStatus1700000001900';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE student_enrollments DROP CONSTRAINT IF EXISTS student_enrollments_status_check`);
    await q.query(
      `ALTER TABLE student_enrollments ADD CONSTRAINT student_enrollments_status_check
         CHECK (status IN ('active','pending','rejected','inactive','removed'))`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    // `inactive` has no older equivalent; a deactivated membership is the
    // closest thing to a removed one, so the rows keep their access semantics.
    await q.query(`UPDATE student_enrollments SET status = 'removed' WHERE status = 'inactive'`);
    await q.query(`ALTER TABLE student_enrollments DROP CONSTRAINT IF EXISTS student_enrollments_status_check`);
    await q.query(
      `ALTER TABLE student_enrollments ADD CONSTRAINT student_enrollments_status_check
         CHECK (status IN ('active','pending','rejected','removed'))`
    );
  }
}
