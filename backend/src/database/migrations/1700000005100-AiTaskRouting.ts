import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schema version 51 — reusable task routing and system-wide provider credentials.
 *
 * The credential scope is separate from Content Studio so task routing can use
 * centrally managed keys without silently sharing a Content Studio credential.
 * Provider endpoints remain code-owned; this table stores only encrypted keys
 * and non-secret model/route metadata.
 */
export class AiTaskRouting1700000005100 implements MigrationInterface {
  name = 'AiTaskRouting1700000005100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE ai_content_provider_credentials
        ADD COLUMN IF NOT EXISTS default_model varchar(120) NOT NULL DEFAULT ''
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_task_routes (
        task_key varchar(80) PRIMARY KEY,
        policy jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_task_routes_policy_object_chk CHECK (jsonb_typeof(policy) = 'object')
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS ai_task_routes_updated_idx
        ON ai_task_routes (updated_at DESC)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS ai_task_routes_updated_idx');
    await q.query('DROP TABLE IF EXISTS ai_task_routes');
    await q.query('ALTER TABLE ai_content_provider_credentials DROP COLUMN IF EXISTS default_model');
  }
}
