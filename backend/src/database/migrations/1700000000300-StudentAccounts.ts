import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 4 — student accounts owned by the teacher.
 *
 *  - students gains a globally unique username (case-insensitive) and the
 *    timestamp of the last successful sign-in.
 *  - student_credentials is renamed to the account vocabulary it always held:
 *    a password hash. Existing hashes are preserved untouched, so every
 *    current student keeps signing in — their code becomes their username and
 *    their existing PIN stays their password until the teacher resets it.
 *
 * Additive and data-preserving: no student, credential or session is removed.
 */
export class StudentAccounts1700000000300 implements MigrationInterface {
  name = 'StudentAccounts1700000000300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS username varchar(60)`);
    await q.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS last_login_at timestamptz`);

    // Backfill usernames from the existing code so legacy accounts stay usable.
    // A code is only unique per workspace, so a duplicate base gets a short
    // workspace suffix instead of blocking the migration.
    await q.query(`
      WITH ranked AS (
        SELECT id,
               lower(code) AS base,
               row_number() OVER (PARTITION BY lower(code) ORDER BY created_at, id) AS rn
        FROM students
        WHERE username IS NULL
      )
      UPDATE students s
      SET username = CASE
            WHEN r.rn = 1 THEN r.base
            ELSE r.base || '-' || substr(replace(s.workspace_id::text, '-', ''), 1, 4)
          END
      FROM ranked r
      WHERE s.id = r.id`);

    await q.query(`
      WITH dupes AS (
        SELECT id,
               username,
               row_number() OVER (PARTITION BY lower(username) ORDER BY created_at, id) AS rn
        FROM students
        WHERE username IS NOT NULL
      )
      UPDATE students s
      SET username = d.username || '-' || d.rn
      FROM dupes d
      WHERE s.id = d.id AND d.rn > 1`);

    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS students_username_lower_uq ON students (lower(username)) WHERE username IS NOT NULL`);
    await q.query(`CREATE INDEX IF NOT EXISTS students_workspace_status_idx ON students (workspace_id, status)`);

    // The credential column has always stored a password hash; name it so.
    await q.query(`DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'student_credentials' AND column_name = 'pin_hash') THEN
          ALTER TABLE student_credentials RENAME COLUMN pin_hash TO password_hash;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'student_credentials' AND column_name = 'pin_salt') THEN
          ALTER TABLE student_credentials RENAME COLUMN pin_salt TO password_salt;
        END IF;
      END $$`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'student_credentials' AND column_name = 'password_hash') THEN
          ALTER TABLE student_credentials RENAME COLUMN password_hash TO pin_hash;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'student_credentials' AND column_name = 'password_salt') THEN
          ALTER TABLE student_credentials RENAME COLUMN password_salt TO pin_salt;
        END IF;
      END $$`);
    await q.query(`DROP INDEX IF EXISTS students_workspace_status_idx`);
    await q.query(`DROP INDEX IF EXISTS students_username_lower_uq`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS last_login_at`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS username`);
  }
}
