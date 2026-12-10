import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 19 — study fields and chapter kinds.
 *
 * Grades 10–12 split into study fields (ریاضی و فیزیک، علوم تجربی، …), and the
 * same subject may belong to a grade under more than one field. The link table
 * therefore gains a `field` column and a matching primary key; rows written
 * before this version keep `field = ''`, which means «no field chosen yet» and
 * is read exactly like before.
 *
 * A chapter is not always a numbered textbook chapter: «ستایش و نیایش» in
 * Persian is a section of its own. `kind` separates a numbered chapter from an
 * independent section, a special section and a teacher's custom topic, and
 * `number` keeps the printed chapter number when the teacher types one.
 *
 * Non-destructive: additive columns with defaults plus a primary-key widening.
 */
export class TaxonomyFields1700000001900 implements MigrationInterface {
  name = 'TaxonomyFields1700000001900';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE taxonomy_grade_subjects ADD COLUMN IF NOT EXISTS field varchar(60) NOT NULL DEFAULT ''`);
    await q.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
           WHERE c.conname = 'taxonomy_grade_subjects_pkey'
             AND t.relname = 'taxonomy_grade_subjects'
             AND array_length(c.conkey, 1) = 2
        ) THEN
          ALTER TABLE taxonomy_grade_subjects DROP CONSTRAINT taxonomy_grade_subjects_pkey;
          ALTER TABLE taxonomy_grade_subjects ADD PRIMARY KEY (grade_id, subject_id, field);
        END IF;
      END $$;
    `);
    await q.query(`ALTER TABLE taxonomy_chapters ADD COLUMN IF NOT EXISTS kind varchar(20) NOT NULL DEFAULT 'chapter'`);
    await q.query(`ALTER TABLE taxonomy_chapters ADD COLUMN IF NOT EXISTS number integer`);
    await q.query(`CREATE INDEX IF NOT EXISTS taxonomy_grade_subjects_field_idx ON taxonomy_grade_subjects (field)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS taxonomy_grade_subjects_field_idx`);
    await q.query(`ALTER TABLE taxonomy_chapters DROP COLUMN IF EXISTS number`);
    await q.query(`ALTER TABLE taxonomy_chapters DROP COLUMN IF EXISTS kind`);
    await q.query(`ALTER TABLE taxonomy_grade_subjects DROP COLUMN IF EXISTS field`);
  }
}
