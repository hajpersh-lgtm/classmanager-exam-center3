import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 8 — provider-independent AI infrastructure.
 *
 * Purely additive:
 *  - `ai_usage_events` keeps one audit row per provider-bound request (identity,
 *    feature, provider/model, outcome, optional token counts). Prompts and
 *    provider responses are deliberately not stored.
 *  - `ai_usage_counters` holds the atomic per-teacher daily request counter used
 *    to reserve quota before a provider is called.
 *  - `ai_teacher_limits` optionally overrides the environment's default daily
 *    limit for one teacher.
 *
 * No existing table is changed, so exam, question bank and HTML5 game data keep
 * working unchanged.
 */
export class AiInfrastructure1700000000800 implements MigrationInterface {
  name = 'AiInfrastructure1700000000800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_usage_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
        feature varchar(60) NOT NULL,
        provider varchar(60) NOT NULL,
        model varchar(120) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL,
        error_code varchar(60),
        prompt_tokens int,
        completion_tokens int,
        total_tokens int,
        latency_ms int NOT NULL DEFAULT 0,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_usage_events_status_chk CHECK (status IN ('succeeded', 'failed', 'rejected'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_usage_events_user_created_idx ON ai_usage_events (user_id, created_at DESC)`
    );
    await q.query(`CREATE INDEX IF NOT EXISTS ai_usage_events_created_idx ON ai_usage_events (created_at DESC)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_usage_counters (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period varchar(10) NOT NULL,
        used int NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, period),
        CONSTRAINT ai_usage_counters_used_chk CHECK (used >= 0)
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_teacher_limits (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        daily_limit int NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_teacher_limits_daily_chk CHECK (daily_limit >= 0)
      )`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS ai_teacher_limits`);
    await q.query(`DROP TABLE IF EXISTS ai_usage_counters`);
    await q.query(`DROP TABLE IF EXISTS ai_usage_events`);
  }
}
