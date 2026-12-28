import { MigrationInterface, QueryRunner } from 'typeorm';

/** Schema version 52 — shared PostgreSQL circuit-breaker state for AI routes. */
export class AiProviderCircuitBreakers1700000005200 implements MigrationInterface {
  name = 'AiProviderCircuitBreakers1700000005200';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_provider_circuit_breakers (
        task_key varchar(80) NOT NULL,
        provider varchar(60) NOT NULL,
        model varchar(120) NOT NULL,
        state varchar(16) NOT NULL DEFAULT 'closed',
        failures integer NOT NULL DEFAULT 0,
        reopen_count integer NOT NULL DEFAULT 0,
        window_started_at timestamptz NOT NULL DEFAULT now(),
        opened_until timestamptz,
        probe_lease_until timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (task_key, provider, model),
        CONSTRAINT ai_provider_circuit_breakers_state_chk
          CHECK (state IN ('closed', 'open', 'half_open')),
        CONSTRAINT ai_provider_circuit_breakers_failures_chk
          CHECK (failures >= 0 AND reopen_count >= 0)
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS ai_provider_circuit_breakers_open_idx
        ON ai_provider_circuit_breakers (state, opened_until)
        WHERE state <> 'closed'
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS ai_provider_circuit_breakers_open_idx');
    await q.query('DROP TABLE IF EXISTS ai_provider_circuit_breakers');
  }
}
