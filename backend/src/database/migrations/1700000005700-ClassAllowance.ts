import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schema version 57 — the super-admin permission to own more than one class.
 *
 * The default is `false`, so every existing and future teacher account starts on
 * the platform's one-class policy without a data back-fill. Nothing here touches
 * the classes that already exist: an account that already holds several classes
 * keeps all of them, and the flag only decides whether another one may be
 * created.
 */
export class ClassAllowance1700000005700 implements MigrationInterface {
  name = 'ClassAllowance1700000005700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE teacher_profiles
        ADD COLUMN IF NOT EXISTS allow_multiple_classes boolean NOT NULL DEFAULT false
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE teacher_profiles DROP COLUMN IF EXISTS allow_multiple_classes');
  }
}
