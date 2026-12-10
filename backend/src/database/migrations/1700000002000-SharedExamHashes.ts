import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 20 — content fingerprints for the colleague bank.
 *
 * A published shared exam carries the same normalized content hash the exam
 * itself does, so an exact repeat published by another teacher is recognised
 * and kept out of the public bank instead of being listed twice.
 *
 * Non-destructive: one additive column with a default, plus its index.
 */
export class SharedExamHashes1700000002000 implements MigrationInterface {
  name = 'SharedExamHashes1700000002000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE shared_exams ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`CREATE INDEX IF NOT EXISTS shared_exams_content_hash_idx ON shared_exams (content_hash)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS shared_exams_content_hash_idx`);
    await q.query(`ALTER TABLE shared_exams DROP COLUMN IF EXISTS content_hash`);
  }
}
