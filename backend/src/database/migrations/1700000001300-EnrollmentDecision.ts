import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 13 — explicit enrollment decisions.
 *
 * A join request the teacher declines must stay distinguishable from a
 * membership the teacher later removes: the student has to see «ردشده» and may
 * send a new request with a fresh invitation. The status domain gains
 * `rejected`; existing rows are untouched.
 */
export class EnrollmentDecision1700000001300 implements MigrationInterface {
  name = 'EnrollmentDecision1700000001300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE student_enrollments DROP CONSTRAINT IF EXISTS student_enrollments_status_check`);
    await q.query(
      `ALTER TABLE student_enrollments ADD CONSTRAINT student_enrollments_status_check
         CHECK (status IN ('active','pending','rejected','removed'))`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`UPDATE student_enrollments SET status = 'removed' WHERE status = 'rejected'`);
    await q.query(`ALTER TABLE student_enrollments DROP CONSTRAINT IF EXISTS student_enrollments_status_check`);
    await q.query(
      `ALTER TABLE student_enrollments ADD CONSTRAINT student_enrollments_status_check
         CHECK (status IN ('active','pending','removed'))`
    );
  }
}
