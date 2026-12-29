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
    await q.query(`
      CREATE TABLE ai_provider_catalog (
        provider_key varchar(60) PRIMARY KEY,
        display_name varchar(120) NOT NULL,
        adapter_type varchar(40) NOT NULL,
        endpoint_url text NOT NULL,
        cost_status varchar(20) NOT NULL DEFAULT 'unknown',
        enabled boolean NOT NULL DEFAULT true,
        models jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_provider_catalog_key_chk
          CHECK (provider_key ~ '^[a-z0-9][a-z0-9_-]{1,59}  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS ai_provider_catalog');
    await q.query('DROP TABLE IF EXISTS ai_provider_cost_consents');
  }
}
),
        CONSTRAINT ai_provider_catalog_adapter_chk
          CHECK (adapter_type = 'openai_compatible'),
        CONSTRAINT ai_provider_catalog_cost_chk
          CHECK (cost_status IN ('paid', 'unknown')),
        CONSTRAINT ai_provider_catalog_models_chk
          CHECK (jsonb_typeof(models) = 'array')
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS ai_provider_cost_consents');
  }
}
