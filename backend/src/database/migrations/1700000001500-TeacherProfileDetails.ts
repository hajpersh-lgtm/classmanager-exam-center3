import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 15 — teacher profile details.
 *
 * The profile grows from «name + national code + phone» to a description of what
 * the teacher actually teaches: the kind of teaching, the schools, several
 * grades and several subjects. All of it is optional and editable, so an
 * existing (complete) profile keeps opening the workspace untouched.
 *
 * The avatar lives in its own table and is served only through an authorized
 * route; a picture is never exposed as a static file.
 *
 * The `badges`, `title` and `accent_color` columns are deliberately present and
 * empty: the public designer profile is shaped so badges, achievements and
 * profile colours can be added later without another migration.
 *
 * Non-destructive: additive columns and a new table only.
 */
export class TeacherProfileDetails1700000001500 implements MigrationInterface {
  name = 'TeacherProfileDetails1700000001500';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE teacher_profiles
        ADD COLUMN IF NOT EXISTS schools jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS activity_type varchar(20) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS grades jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS subjects jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS last_subject varchar(120) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS badges jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS title varchar(80) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS accent_color varchar(20) NOT NULL DEFAULT ''
    `);
    // The single `grade` column keeps driving the class/grade preselection; the
    // new array is the full list an elementary teacher may teach.
    await q.query(`
      CREATE TABLE IF NOT EXISTS teacher_avatars (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        content_type varchar(60) NOT NULL DEFAULT 'image/jpeg',
        size_bytes integer NOT NULL DEFAULT 0,
        content bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS teacher_avatars`);
    await q.query(`
      ALTER TABLE teacher_profiles
        DROP COLUMN IF EXISTS schools,
        DROP COLUMN IF EXISTS activity_type,
        DROP COLUMN IF EXISTS grades,
        DROP COLUMN IF EXISTS subjects,
        DROP COLUMN IF EXISTS last_subject,
        DROP COLUMN IF EXISTS badges,
        DROP COLUMN IF EXISTS title,
        DROP COLUMN IF EXISTS accent_color
    `);
  }
}
