import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 14 — teacher profile completion.
 *
 * A teacher must complete their own profile (first name, last name, national
 * code, phone) before the workspace APIs open. The data lives in its own table,
 * keyed by the authenticated user, so the existing `users` row and every
 * workspace/exam/student relationship stays untouched.
 *
 * The national code follows the student identity policy: only an HMAC for
 * lookup/uniqueness plus AES-GCM ciphertext and the last four digits. The
 * unique index enforces one account per code at the database level; existing
 * teachers simply have no row yet, which reads as an incomplete profile.
 *
 * Non-destructive: additive table only, no existing row is changed or removed.
 */
export class TeacherProfiles1700000001400 implements MigrationInterface {
  name = 'TeacherProfiles1700000001400';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS teacher_profiles (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        first_name varchar(80) NOT NULL DEFAULT '',
        last_name varchar(80) NOT NULL DEFAULT '',
        national_code_hmac varchar(64),
        national_code_enc text,
        national_code_last4 varchar(4),
        phone varchar(20) NOT NULL DEFAULT '',
        grade varchar(40) NOT NULL DEFAULT '',
        default_class_id uuid REFERENCES classes(id) ON DELETE SET NULL,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS teacher_profiles_national_code_hmac_uq
         ON teacher_profiles (national_code_hmac) WHERE national_code_hmac IS NOT NULL`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS teacher_profiles`);
  }
}
