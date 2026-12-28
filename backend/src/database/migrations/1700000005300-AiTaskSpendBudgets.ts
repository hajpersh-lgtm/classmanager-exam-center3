import { MigrationInterface, QueryRunner } from 'typeorm';

/** Schema version 53 — per-task AI spend budgets, immutable price snapshots and reservations. */
export class AiTaskSpendBudgets1700000005300 implements MigrationInterface {
  name = 'AiTaskSpendBudgets1700000005300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE ai_provider_price_cards (
        provider varchar(60) NOT NULL,
        model varchar(120) NOT NULL,
        input_usd_per_million numeric(20,10) NOT NULL,
        output_usd_per_million numeric(20,10) NOT NULL,
        verified boolean NOT NULL DEFAULT false,
        version integer NOT NULL DEFAULT 1,
        updated_by uuid,
        reason varchar(500) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (provider, model),
        CONSTRAINT ai_provider_price_cards_rates_chk
          CHECK (input_usd_per_million >= 0 AND output_usd_per_million >= 0),
        CONSTRAINT ai_provider_price_cards_version_chk CHECK (version > 0)
      )
    `);
    await q.query(`
      CREATE TABLE ai_task_spend_budgets (
        task_key varchar(80) PRIMARY KEY,
        daily_budget_usd numeric(20,10) NOT NULL,
        updated_by uuid,
        reason varchar(500) NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_task_spend_budgets_amount_chk CHECK (daily_budget_usd >= 0)
      )
    `);
    await q.query(`
      CREATE TABLE ai_task_spend_daily (
        task_key varchar(80) NOT NULL,
        utc_day date NOT NULL,
        spent_usd numeric(20,10) NOT NULL DEFAULT 0,
        reserved_usd numeric(20,10) NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (task_key, utc_day),
        CONSTRAINT ai_task_spend_daily_amounts_chk CHECK (spent_usd >= 0 AND reserved_usd >= 0)
      )
    `);
    await q.query(`
      CREATE TABLE ai_task_spend_reservations (
        id bigserial PRIMARY KEY,
        task_key varchar(80) NOT NULL,
        utc_day date NOT NULL,
        provider varchar(60) NOT NULL,
        model varchar(120) NOT NULL,
        estimated_input_tokens integer NOT NULL,
        max_output_tokens integer NOT NULL,
        reserved_usd numeric(20,10) NOT NULL,
        actual_usd numeric(20,10),
        input_rate_snapshot numeric(20,10) NOT NULL,
        output_rate_snapshot numeric(20,10) NOT NULL,
        price_version integer NOT NULL,
        state varchar(16) NOT NULL DEFAULT 'reserved',
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        settled_at timestamptz,
        CONSTRAINT ai_task_spend_reservations_state_chk CHECK (state IN ('reserved', 'settled', 'charged')),
        CONSTRAINT ai_task_spend_reservations_amount_chk CHECK (reserved_usd >= 0 AND (actual_usd IS NULL OR actual_usd >= 0))
      )
    `);
    await q.query(`CREATE INDEX ai_task_spend_reservations_expiry_idx
      ON ai_task_spend_reservations (task_key, utc_day, expires_at) WHERE state = 'reserved'`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS ai_task_spend_reservations_expiry_idx');
    await q.query('DROP TABLE IF EXISTS ai_task_spend_reservations');
    await q.query('DROP TABLE IF EXISTS ai_task_spend_daily');
    await q.query('DROP TABLE IF EXISTS ai_task_spend_budgets');
    await q.query('DROP TABLE IF EXISTS ai_provider_price_cards');
  }
}
