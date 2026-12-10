import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 17 — private student photos.
 *
 * One row per student, holding two independent files: the original upload and
 * the standardized square copy the profile shows. Both live in the database as
 * `bytea`, so there is no public file path, no static directory and no object
 * storage URL to leak: the only way to read them is the authenticated API,
 * which checks the teacher's workspace before it returns any bytes.
 *
 * Deleting a student cascades to the photo; deleting the photo never touches
 * the student, the enrollment or any exam history.
 */
export class StudentPhotos1700000001700 implements MigrationInterface {
  name = 'StudentPhotos1700000001700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS student_photos (
        student_id uuid PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
        original_mime varchar(40) NOT NULL,
        original_data bytea NOT NULL,
        original_size int NOT NULL,
        standardized_mime varchar(40) NOT NULL,
        standardized_data bytea NOT NULL,
        standardized_size int NOT NULL,
        updated_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS student_photos`);
  }
}
