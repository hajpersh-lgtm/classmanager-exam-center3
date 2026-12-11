import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 23 — management-center foundation.
 *
 * Two additive pieces that later admin PRs reuse:
 *
 *  - `users.last_login_at`: the last *successful* sign-in, in UTC. It starts
 *    NULL for every existing account, because no historical sign-in time was
 *    ever recorded and inventing one would be a fabricated metric. The login
 *    path updates it only after the password and the account state both pass.
 *
 *  - `admin_reauth_grants`: short-lived, per-user, per-scope confirmations for
 *    sensitive operations. Only the SHA-256 hash of the token is stored, so a
 *    database read can never replay a confirmation, and rows expire on their
 *    own. Revocation is a `revoked_at` stamp; issuing a new grant for the same
 *    user/scope revokes the previous one.
 *
 * Both steps are idempotent and reversible: `down` drops exactly what `up`
 * created and never touches user or audit rows.
 */
export class AdminFoundation1700000002300 implements MigrationInterface {
  name = 'AdminFoundation1700000002300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz`);
    // The dashboard sorts recently active accounts; a partial index keeps that
    // read cheap without indexing the NULL rows that existed before this schema.
    await q.query(`
      CREATE INDEX IF NOT EXISTS users_last_login_idx
        ON users (last_login_at DESC) WHERE last_login_at IS NOT NULL
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS admin_reauth_grants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        scope varchar(80) NOT NULL,
        token_hash varchar(64) NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        revoked_at timestamptz
      )
    `);
    // One row per token hash; the API looks a confirmation up by its hash.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS admin_reauth_grants_token_uq
        ON admin_reauth_grants (token_hash)
    `);
    // The lookup path is always (user, scope, live token).
    await q.query(`
      CREATE INDEX IF NOT EXISTS admin_reauth_grants_lookup_idx
        ON admin_reauth_grants (user_id, scope, expires_at DESC)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS admin_reauth_grants`);
    await q.query(`DROP INDEX IF EXISTS users_last_login_idx`);
    await q.query(`ALTER TABLE users DROP COLUMN IF EXISTS last_login_at`);
  }
}
