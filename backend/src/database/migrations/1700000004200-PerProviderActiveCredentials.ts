import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schema version 42 — allow one active key per provider (not one globally).
 *
 * This is additive for existing installations: the previous active key stays
 * active, while different providers can now each retain an active credential.
 */
export class PerProviderActiveCredentials1700000004200 implements MigrationInterface {
  name = 'PerProviderActiveCredentials1700000004200';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE ai_content_provider_credentials
        ADD COLUMN IF NOT EXISTS activated_at timestamptz
    `);
    await q.query(`
      UPDATE ai_content_provider_credentials
         SET activated_at = COALESCE(activated_at, updated_at, now())
       WHERE is_active = true AND deleted_at IS NULL
    `);
    await q.query(`
      DROP INDEX IF EXISTS ai_content_provider_credentials_one_active_idx
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS ai_content_provider_credentials_one_active_provider_idx
        ON ai_content_provider_credentials (scope, provider_key)
        WHERE is_active = true AND deleted_at IS NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Restore the old global-one-active rule deterministically before creating
    // its unique index, so rollback cannot fail on multiple active providers.
    await q.query(`
      WITH ranked AS (
        SELECT id,
               row_number() OVER (
                 PARTITION BY scope
                 ORDER BY updated_at DESC, created_at DESC, id
               ) AS position
          FROM ai_content_provider_credentials
         WHERE is_active = true AND deleted_at IS NULL
      )
      UPDATE ai_content_provider_credentials c
         SET is_active = (ranked.position = 1), updated_at = now()
        FROM ranked
       WHERE c.id = ranked.id
    `);
    await q.query(`
      DROP INDEX IF EXISTS ai_content_provider_credentials_one_active_provider_idx
    `);
    await q.query(`
      ALTER TABLE ai_content_provider_credentials
        DROP COLUMN IF EXISTS activated_at
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS ai_content_provider_credentials_one_active_idx
        ON ai_content_provider_credentials (scope)
        WHERE is_active = true AND deleted_at IS NULL
    `);
  }
}
