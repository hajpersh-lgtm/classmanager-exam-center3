import { MigrationInterface, QueryRunner } from 'typeorm';

/** Schema version 56 — persist explicit per-provider cost consent in the product. */
export class AiProviderCostConsent1700000005600 implements MigrationInterface {
  name = 'AiProviderCostConsent1700000005600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE ai_provider_cost_consents (
        provider_key varchar(60) PRIMARY KEY,
        consented boolean NOT NULL DEFAULT false,
        consented_by uuid NULL,
        consented_at timestamptz NULL,
        reason varchar(500) NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_provider_cost_consents_key_chk
          CHECK (provider_key ~ '^[a-z0-9][a-z0-9_-]{1,59}$'),
        CONSTRAINT ai_provider_cost_consents_reason_chk
          CHECK (NOT consented OR (reason IS NOT NULL AND length(trim(reason)) >= 3))
      )
    `);
    await q.query(`
      CREATE INDEX ai_provider_cost_consents_actor_idx
        ON ai_provider_cost_consents (consented_by, updated_at DESC)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS ai_provider_cost_consents');
  }
}
