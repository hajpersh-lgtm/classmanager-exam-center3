import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 16 — student profile photos.
 *
 * A photo belongs to the global student identity (the national-code row), not
 * to one teacher's workspace, so a teacher who later adds the same student can
 * see the existing photo. The file bytes never leave the server through a
 * public URL: they are read through an authorized endpoint that checks an active
 * enrollment in the caller's workspace.
 *
 * Two variants are kept apart on purpose: `original` is exactly what was
 * uploaded, `standard` is the standardized version once one exists. The unique
 * key is (student_id, variant), so a replace is an update, never a second row.
 *
 * Non-destructive: a new table only.
 */
export class StudentPhotos1700000001600 implements MigrationInterface {
  name = 'StudentPhotos1700000001600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS student_photos (
        student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        variant varchar(20) NOT NULL DEFAULT 'original',
        content_type varchar(60) NOT NULL DEFAULT 'image/jpeg',
        size_bytes integer NOT NULL DEFAULT 0,
        content bytea NOT NULL,
        uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (student_id, variant)
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS student_photos_updated_idx ON student_photos (updated_at DESC)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS student_photos`);
  }
}
