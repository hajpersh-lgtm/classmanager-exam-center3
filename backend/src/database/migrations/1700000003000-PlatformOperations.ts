import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 30 — platform operations (Phase H).
 *
 * Purely additive:
 *  - `platform_settings` stores one validated JSON value per platform-wide
 *    setting (registration policy, maintenance mode, AI availability, upload
 *    limits). The effective default lives in code; a missing row means "use the
 *    code default", never "unknown".
 *  - `feature_flags` stores only explicit overrides of the code registry. A
 *    missing row means the registry default applies, so an emergency rollback
 *    is a single `enabled = false` write and a fresh install never needs a seed.
 *  - `ai_quota_adjustments` is the controlled ledger for administrator quota
 *    grants and refunds. A refund references the usage event it reverses, and a
 *    partial unique index makes a second refund of the same event impossible
 *    even under concurrent requests.
 *
 * The three aggregation indexes on `ai_usage_events` keep the admin analytics
 * queries bounded; no existing column or row is changed.
 */
export class PlatformOperations1700000003000 implements MigrationInterface {
  name = 'PlatformOperations1700000003000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS platform_settings (
        key varchar(80) PRIMARY KEY,
        value jsonb NOT NULL,
        updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS feature_flags (
        key varchar(80) PRIMARY KEY,
        enabled boolean NOT NULL,
        updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_quota_adjustments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period varchar(10) NOT NULL,
        delta int NOT NULL,
        kind varchar(20) NOT NULL,
        reason text NOT NULL,
        reference varchar(64),
        actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_quota_adjustments_kind_chk CHECK (kind IN ('adjustment', 'refund')),
        CONSTRAINT ai_quota_adjustments_delta_chk CHECK (delta <> 0)
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_quota_adjustments_user_idx ON ai_quota_adjustments (user_id, created_at DESC)`
    );
    // One refund per usage event, enforced by the database rather than by a
    // read-then-write check that two concurrent admins could both pass.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS ai_quota_adjustments_refund_uq
         ON ai_quota_adjustments (reference)
       WHERE kind = 'refund' AND reference IS NOT NULL`
    );

    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_usage_events_feature_idx ON ai_usage_events (feature, created_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_usage_events_provider_idx ON ai_usage_events (provider, created_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_usage_events_status_idx ON ai_usage_events (status, created_at DESC)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS ai_usage_events_status_idx`);
    await q.query(`DROP INDEX IF EXISTS ai_usage_events_provider_idx`);
    await q.query(`DROP INDEX IF EXISTS ai_usage_events_feature_idx`);
    await q.query(`DROP INDEX IF EXISTS ai_quota_adjustments_refund_uq`);
    await q.query(`DROP INDEX IF EXISTS ai_quota_adjustments_user_idx`);
    await q.query(`DROP TABLE IF EXISTS ai_quota_adjustments`);
    await q.query(`DROP TABLE IF EXISTS feature_flags`);
    await q.query(`DROP TABLE IF EXISTS platform_settings`);
  }
}
