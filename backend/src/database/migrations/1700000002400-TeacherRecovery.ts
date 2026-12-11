import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 24 — super-admin teacher password recovery.
 *
 * A platform administrator can issue a one-time recovery token for a teacher
 * account. The token is delivered to the teacher out of band and lets them
 * choose a new password without email or SMS infrastructure.
 *
 * Only the SHA-256 hash of the token is stored, so a database read cannot
 * replay it. A row is spent by stamping `used_at` inside the same transaction
 * that writes the new password, and `revoked_at` retires a token when a newer
 * one is issued for the same account.
 *
 * Additive and reversible: `down` drops exactly this table and never touches
 * users, sessions or audit rows.
 */
export class TeacherRecovery1700000002400 implements MigrationInterface {
  name = 'TeacherRecovery1700000002400';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS teacher_recovery_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose varchar(40) NOT NULL,
        token_hash varchar(64) NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        used_at timestamptz,
        revoked_at timestamptz
      )
    `);
    // The public reset route looks a token up by its hash alone; uniqueness also
    // means two tokens can never collide into one row.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS teacher_recovery_tokens_hash_uq
        ON teacher_recovery_tokens (token_hash)
    `);
    // Issuing revokes the previous outstanding token of the same purpose, and
    // the lookup always filters by (user, purpose, live expiry).
    await q.query(`
      CREATE INDEX IF NOT EXISTS teacher_recovery_tokens_lookup_idx
        ON teacher_recovery_tokens (user_id, purpose, expires_at DESC)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS teacher_recovery_tokens_lookup_idx`);
    await q.query(`DROP INDEX IF EXISTS teacher_recovery_tokens_hash_uq`);
    await q.query(`DROP TABLE IF EXISTS teacher_recovery_tokens`);
  }
}
