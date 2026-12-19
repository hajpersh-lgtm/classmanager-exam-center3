import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 41 — multi-credential provider management.
 *
 * Adds the encrypted credential store for the Content Studio. Secrets are kept
 * only as AES-256-GCM ciphertext (`v1:<iv>:<tag>:<ct>`) with a masked hint;
 * a partial unique index guarantees at most one active credential per scope.
 * Requests and usage rows keep the credential id that was pinned for the run
 * (no foreign key, so deleting a credential never erases audit/usage history).
 *
 * Purely additive and backward-compatible: existing rows have credential_id
 * NULL and generation falls back to the server environment variables until an
 * active credential is registered.
 */
export class ContentStudioProviderCredentials1700000004100 implements MigrationInterface {
  name = 'ContentStudioProviderCredentials1700000004100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_provider_credentials (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scope varchar(60) NOT NULL DEFAULT 'content_studio',
        display_name varchar(120) NOT NULL,
        provider_key varchar(60) NOT NULL,
        encrypted_secret text NOT NULL,
        secret_key_version varchar(30) NOT NULL DEFAULT 'v1',
        secret_hint varchar(40) NOT NULL DEFAULT '',
        status varchar(30) NOT NULL DEFAULT 'unverified',
        is_active boolean NOT NULL DEFAULT false,
        last_tested_at timestamptz,
        last_test_status varchar(20),
        last_test_error varchar(120),
        last_used_at timestamptz,
        last_error_code varchar(60),
        quota_status varchar(30) NOT NULL DEFAULT 'unknown',
        created_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS ai_content_provider_credentials_one_active_idx
         ON ai_content_provider_credentials (scope)
         WHERE is_active = true AND deleted_at IS NULL`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_content_provider_credentials_scope_idx
         ON ai_content_provider_credentials (scope, created_at DESC)`
    );
    await q.query(
      `ALTER TABLE ai_content_requests ADD COLUMN IF NOT EXISTS credential_id uuid`
    );
    await q.query(
      `ALTER TABLE ai_content_usage ADD COLUMN IF NOT EXISTS credential_id uuid`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_content_requests_credential_idx
         ON ai_content_requests (credential_id)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_content_usage_credential_idx
         ON ai_content_usage (credential_id)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS ai_content_usage_credential_idx`);
    await q.query(`DROP INDEX IF EXISTS ai_content_requests_credential_idx`);
    await q.query(`ALTER TABLE ai_content_usage DROP COLUMN IF EXISTS credential_id`);
    await q.query(`ALTER TABLE ai_content_requests DROP COLUMN IF EXISTS credential_id`);
    await q.query(`DROP INDEX IF EXISTS ai_content_provider_credentials_scope_idx`);
    await q.query(`DROP INDEX IF EXISTS ai_content_provider_credentials_one_active_idx`);
    await q.query(`DROP TABLE IF EXISTS ai_content_provider_credentials`);
  }
}
