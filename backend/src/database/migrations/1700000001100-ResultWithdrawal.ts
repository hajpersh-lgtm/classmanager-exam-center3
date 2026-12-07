import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 11 — withdrawing a published result on reopen.
 *
 * The offline workspace lets a teacher reopen a corrected answer sheet and
 * edit it; while it is open the student must not keep seeing the old result.
 * Instead of deleting the published snapshot (which would erase the release
 * history), the row is marked withdrawn and a later release refreshes it.
 */
export class ResultWithdrawal1700000001100 implements MigrationInterface {
  name = 'ResultWithdrawal1700000001100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE published_results ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE published_results DROP COLUMN IF EXISTS withdrawn_at`);
  }
}
