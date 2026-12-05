import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 9 — idempotent AI quota refunds.
 *
 * Purely additive: one nullable column on `ai_usage_events`. The column is the
 * refund token for a failed provider call — the first transaction that sets it
 * decrements the teacher's daily counter, and every later attempt finds it
 * already set and does nothing. No existing column or table is changed.
 */
export class AiQuotaRefunds1700000000900 implements MigrationInterface {
  name = 'AiQuotaRefunds1700000000900';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE ai_usage_events ADD COLUMN IF NOT EXISTS refunded_at timestamptz`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE ai_usage_events DROP COLUMN IF EXISTS refunded_at`);
  }
}
