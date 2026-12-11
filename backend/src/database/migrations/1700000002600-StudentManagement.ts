import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 26 — super-admin student, class and relationship
 * management.
 *
 * Everything here is additive provenance, never a rewrite of existing data:
 *
 *  - `student_enrollments` keeps the administrative decision that created or
 *    ended a membership (`decided_by/at`, `decision_reason`), the revocation
 *    (`revoked_at/by/scope/reason`) and the restoration (`restored_at/by`).
 *    A membership row is never deleted, so revoking a teacher's relationship
 *    with a student leaves every educational record untouched and auditable.
 *
 *  - `students` keeps an account suspension separately from the identity
 *    itself (`suspended_at/by`, `suspension_reason`). Deactivating a global
 *    student never deletes the row, their national code or their history.
 *
 * The two new indexes serve the admin directory filters, which always read a
 * (student, status) or (workspace, status) pair. Existing rows get the column
 * defaults (empty text, NULL timestamps) and nothing is backfilled, because
 * inventing a decision history would be fabricated data.
 *
 * Reversible: `down` drops exactly the columns and indexes this version added.
 */
export class StudentManagement1700000002600 implements MigrationInterface {
  name = 'StudentManagement1700000002600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE student_enrollments
        ADD COLUMN IF NOT EXISTS decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS decided_at timestamptz,
        ADD COLUMN IF NOT EXISTS decision_reason text NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
        ADD COLUMN IF NOT EXISTS revoked_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS revoked_scope varchar(20),
        ADD COLUMN IF NOT EXISTS revoke_reason text NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS restored_at timestamptz,
        ADD COLUMN IF NOT EXISTS restored_by uuid REFERENCES users(id) ON DELETE SET NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS student_enrollments_student_status_idx
        ON student_enrollments (student_id, status)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS student_enrollments_workspace_status_idx
        ON student_enrollments (workspace_id, status)
    `);

    await q.query(`
      ALTER TABLE students
        ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
        ADD COLUMN IF NOT EXISTS suspended_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS suspension_reason text NOT NULL DEFAULT ''
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS suspension_reason`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS suspended_by`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS suspended_at`);

    await q.query(`DROP INDEX IF EXISTS student_enrollments_workspace_status_idx`);
    await q.query(`DROP INDEX IF EXISTS student_enrollments_student_status_idx`);

    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS restored_by`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS restored_at`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS revoke_reason`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS revoked_scope`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS revoked_by`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS revoked_at`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS decision_reason`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS decided_at`);
    await q.query(`ALTER TABLE student_enrollments DROP COLUMN IF EXISTS decided_by`);
  }
}
