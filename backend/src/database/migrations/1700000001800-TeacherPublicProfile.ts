import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 18 — professional teacher profile and the public
 * creator page.
 *
 * Everything here is additive: the existing identity columns of
 * `teacher_profiles` (name, national code, phone, grade) keep their meaning and
 * their rows are untouched. The new columns only ever hold the teacher's own
 * editable professional information.
 *
 * Two supporting tables:
 *  - `teacher_profile_photos` stores one standardized square avatar per teacher
 *    as `bytea`, following the student-photo policy from schema 17: there is no
 *    public file path and no object-storage URL, so the only way to read the
 *    bytes is a route that checks who is asking.
 *  - `creator_publications` connects each published item to the account that
 *    created it. It holds only curated public metadata (title, summary,
 *    subject, grade); exam questions, answer keys, student data and uploaded
 *    files are never copied here, so the public page can never reach them.
 *
 * Non-destructive and reversible: `down()` drops the two tables and the added
 * columns, leaving every pre-existing row exactly as it was.
 */
export class TeacherPublicProfile1700000001800 implements MigrationInterface {
  name = 'TeacherPublicProfile1700000001800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE teacher_profiles
        ADD COLUMN IF NOT EXISTS display_name varchar(120) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS username varchar(40),
        ADD COLUMN IF NOT EXISTS province varchar(60) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS city varchar(80) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS school_name varchar(160) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS job_title varchar(120) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS teaching_grades jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS teaching_subjects jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS bio varchar(600) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS specialties jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS support_email varchar(160) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS support_phone varchar(20) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS contact_visibility varchar(10) NOT NULL DEFAULT 'private',
        ADD COLUMN IF NOT EXISTS public_enabled boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS public_slug varchar(60),
        ADD COLUMN IF NOT EXISTS public_headline varchar(160) NOT NULL DEFAULT ''
    `);
    // One username and one public identifier per account. The indexes are on the
    // lower-cased value so a case change can never create a second claim.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS teacher_profiles_username_uq
         ON teacher_profiles (lower(username)) WHERE username IS NOT NULL`
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS teacher_profiles_public_slug_uq
         ON teacher_profiles (lower(public_slug)) WHERE public_slug IS NOT NULL`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS teacher_profile_photos (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        mime varchar(40) NOT NULL,
        data bytea NOT NULL,
        size int NOT NULL,
        width int NOT NULL,
        height int NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS creator_publications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind varchar(20) NOT NULL,
        ref_id uuid,
        title varchar(200) NOT NULL,
        summary varchar(600) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        grade varchar(60) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'draft',
        published_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS creator_publications_owner_idx
         ON creator_publications (owner_user_id, status)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS creator_publications_public_idx
         ON creator_publications (status, published_at DESC)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS creator_publications`);
    await q.query(`DROP TABLE IF EXISTS teacher_profile_photos`);
    await q.query(`DROP INDEX IF EXISTS teacher_profiles_public_slug_uq`);
    await q.query(`DROP INDEX IF EXISTS teacher_profiles_username_uq`);
    await q.query(`
      ALTER TABLE teacher_profiles
        DROP COLUMN IF EXISTS display_name,
        DROP COLUMN IF EXISTS username,
        DROP COLUMN IF EXISTS province,
        DROP COLUMN IF EXISTS city,
        DROP COLUMN IF EXISTS school_name,
        DROP COLUMN IF EXISTS job_title,
        DROP COLUMN IF EXISTS teaching_grades,
        DROP COLUMN IF EXISTS teaching_subjects,
        DROP COLUMN IF EXISTS bio,
        DROP COLUMN IF EXISTS specialties,
        DROP COLUMN IF EXISTS support_email,
        DROP COLUMN IF EXISTS support_phone,
        DROP COLUMN IF EXISTS contact_visibility,
        DROP COLUMN IF EXISTS public_enabled,
        DROP COLUMN IF EXISTS public_slug,
        DROP COLUMN IF EXISTS public_headline
    `);
  }
}
