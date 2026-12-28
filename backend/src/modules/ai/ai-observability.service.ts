import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { listAiTaskDefinitions } from './ai-task.registry';

/**
 * Read-only operational telemetry for the super-admin AI dashboard.
 * Aggregates contain no teacher/student identity, prompts, responses or keys.
 */
@Injectable()
export class AiObservabilityService {
  constructor(private readonly dataSource: DataSource) {}

  async dashboard() {
    const [activity, circuits, budgets] = await Promise.all([
      this.dataSource.query(`
        SELECT
          metadata->>'taskKey' AS "taskKey",
          provider,
          model,
          count(*)::int AS requests,
          count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
          count(*) FILTER (WHERE status = 'failed')::int AS failed,
          count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
          count(*) FILTER (WHERE metadata->>'fallbackUsed' = 'true')::int AS "fallbackRequests",
          round(avg(latency_ms))::int AS "avgLatencyMs",
          percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)::int AS "p95LatencyMs",
          max(created_at) AS "lastRequestAt",
          coalesce(sum(CASE
            WHEN metadata->>'cost' ~ '^[0-9]+([.][0-9]+)?$'
            AND coalesce(metadata->>'costCurrency', 'USD') = 'USD'
            THEN (metadata->>'cost')::numeric ELSE 0 END), 0)::numeric(20, 8) AS "costUsd"
        FROM ai_usage_events
        WHERE created_at >= now() - interval '24 hours'
          AND metadata ? 'taskKey'
        GROUP BY metadata->>'taskKey', provider, model
        ORDER BY metadata->>'taskKey', provider, model
      `),
      this.dataSource.query(`
        SELECT task_key AS "taskKey", provider, model, state, failures,
               reopen_count AS "reopenCount", opened_until AS "openedUntil",
               probe_lease_until AS "probeLeaseUntil", updated_at AS "updatedAt"
          FROM ai_provider_circuit_breakers
         ORDER BY task_key, provider, model
      `),
      this.dataSource.query(`
        SELECT b.task_key AS "taskKey", b.daily_budget_usd AS "dailyBudgetUsd",
               coalesce(d.spent_usd, 0) AS "spentUsd",
               coalesce(d.reserved_usd, 0) AS "reservedUsd"
          FROM ai_task_spend_budgets b
          LEFT JOIN ai_task_spend_daily d
            ON d.task_key = b.task_key
           AND d.utc_day = (now() AT TIME ZONE 'UTC')::date
         ORDER BY b.task_key
      `)
    ]);

    return {
      generatedAt: new Date().toISOString(),
      windowHours: 24,
      tasks: listAiTaskDefinitions(),
      activity,
      circuits,
      budgets
    };
  }
}
