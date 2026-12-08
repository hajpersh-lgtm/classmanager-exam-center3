import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 14 — teacher registration requests.
 *
 * Public teacher sign-up no longer creates an account: it records a request
 * here, and only a platform administrator turns a request into a login account
 * (with a password the administrator sets). Nothing is stored that could be
 * used to sign in — no password hash, no session material.
 *
 *  - A partial unique index keeps at most one *pending* request per email, so a
 *    repeated submission cannot pile up rows, while an earlier rejected or
 *    approved request does not block a later one.
 *  - Purely additive: no existing table or row is dropped, rewritten or
 *    re-statused. Existing teacher accounts keep `status = 'active'`, their
 *    workspace and their sessions exactly as they were; `must_change_password`
 *    already exists (version 5) and defaults to false.
 */
export class TeacherRegistrationRequests1700000001400 implements MigrationInterface {
  name = 'TeacherRegistrationRequests1700000001400';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS teacher_registration_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(160) NOT NULL,
        email varchar(255) NOT NULL,
        workspace_name varchar(160) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        rejection_reason text NOT NULL DEFAULT '',
        reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at timestamptz,
        created_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS teacher_registration_requests_pending_email_uq
         ON teacher_registration_requests (lower(email)) WHERE status = 'pending'`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS teacher_registration_requests_status_idx
         ON teacher_registration_requests (status, created_at DESC)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS teacher_registration_requests`);
  }
}
