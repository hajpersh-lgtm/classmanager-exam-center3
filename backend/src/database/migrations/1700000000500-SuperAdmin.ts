import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 5 — the super-admin foundation.
 *
 *  - `must_change_password` lets the one-time bootstrap account replace its
 *    initial password before using the admin surface.
 *  - A partial index makes the "is there a platform admin?" check cheap.
 *
 * Deliberately creates no account: a migration must never mint a super admin.
 * The first account is created only through the secret-protected bootstrap
 * endpoint. Purely additive; existing users keep their role and data.
 */
export class SuperAdmin1700000000500 implements MigrationInterface {
  name = 'SuperAdmin1700000000500';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS users_platform_admin_idx ON users (is_platform_admin) WHERE is_platform_admin = true`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS users_platform_admin_idx`);
    await q.query(`ALTER TABLE users DROP COLUMN IF EXISTS must_change_password`);
  }
}
