import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { AiRoutedProvider } from './ai-task-router.service';

/**
 * PostgreSQL-backed circuit breaker shared by all application workers.
 * A half-open lease guarantees at most one probe per task/provider/model.
 */
@Injectable()
export class AiProviderCircuitBreakerService {
  private readonly logger = new Logger('AiCircuitBreaker');

  constructor(private readonly dataSource: DataSource) {}

  async filterAvailable(taskKey: string, candidates: AiRoutedProvider[]): Promise<AiRoutedProvider[]> {
    const available: AiRoutedProvider[] = [];
    for (const candidate of candidates) {
      const model = candidate.config.model;
      const rows = await this.dataSource.query(
        `SELECT state, opened_until, probe_lease_until
           FROM ai_provider_circuit_breakers
          WHERE task_key = $1 AND provider = $2 AND model = $3
          LIMIT 1`,
        [taskKey, candidate.provider.id, model]
      );
      const row = rows[0];
      if (!row || row.state === 'closed') {
        available.push(candidate);
        continue;
      }
      if (row.state === 'open' && row.opened_until && new Date(row.opened_until).getTime() > Date.now()) {
        continue;
      }

      // An expired OPEN circuit can become HALF_OPEN only when this worker
      // successfully acquires the single probe lease. Expired leases are safe
      // to recover after a crashed worker.
      const probe = await this.dataSource.query(
        `UPDATE ai_provider_circuit_breakers
            SET state = 'half_open',
                probe_lease_until = now() + interval '60 seconds',
                updated_at = now()
          WHERE task_key = $1 AND provider = $2 AND model = $3
            AND state IN ('open', 'half_open')
            AND (opened_until IS NULL OR opened_until <= now())
            AND (probe_lease_until IS NULL OR probe_lease_until <= now())
          RETURNING task_key`,
        [taskKey, candidate.provider.id, model]
      );
      if (probe.length) available.push(candidate);
    }
    return available;
  }

  async recordSuccess(taskKey: string, provider: string, model: string): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO ai_provider_circuit_breakers
         (task_key, provider, model, state, failures, reopen_count, window_started_at, opened_until, probe_lease_until, updated_at)
       VALUES ($1, $2, $3, 'closed', 0, 0, now(), NULL, NULL, now())
       ON CONFLICT (task_key, provider, model) DO UPDATE
         SET state = 'closed', failures = 0, reopen_count = 0,
             window_started_at = now(), opened_until = NULL,
             probe_lease_until = NULL, updated_at = now()`,
      [taskKey, provider, model]
    );
  }

  async recordRetryableFailure(taskKey: string, provider: string, model: string, code: string): Promise<void> {
    // The caller already classifies the error. Keep this final allowlist so a
    // future caller cannot accidentally trip circuits for auth/validation.
    if (!['AI_TIMEOUT', 'AI_UNAVAILABLE', 'AI_RATE_LIMITED', 'AI_PROVIDER_QUOTA_EXHAUSTED', 'AI_INVALID_RESPONSE'].includes(code)) {
      return;
    }
    const rows = await this.dataSource.query(
      `INSERT INTO ai_provider_circuit_breakers
         (task_key, provider, model, state, failures, reopen_count, window_started_at, opened_until, probe_lease_until, updated_at)
       VALUES ($1, $2, $3, 'closed', 1, 0, now(), NULL, NULL, now())
       ON CONFLICT (task_key, provider, model) DO UPDATE
         SET failures = CASE
               WHEN ai_provider_circuit_breakers.state = 'half_open'
                 OR ai_provider_circuit_breakers.window_started_at < now() - interval '5 minutes'
               THEN 1 ELSE ai_provider_circuit_breakers.failures + 1 END,
             window_started_at = CASE
               WHEN ai_provider_circuit_breakers.state = 'half_open'
                 OR ai_provider_circuit_breakers.window_started_at < now() - interval '5 minutes'
               THEN now() ELSE ai_provider_circuit_breakers.window_started_at END,
             reopen_count = CASE
               WHEN ai_provider_circuit_breakers.state = 'half_open'
                 OR (ai_provider_circuit_breakers.window_started_at >= now() - interval '5 minutes'
                     AND ai_provider_circuit_breakers.failures + 1 >= 5)
               THEN ai_provider_circuit_breakers.reopen_count + 1
               ELSE ai_provider_circuit_breakers.reopen_count END,
             state = CASE
               WHEN ai_provider_circuit_breakers.state = 'half_open'
                 OR (ai_provider_circuit_breakers.window_started_at >= now() - interval '5 minutes'
                     AND ai_provider_circuit_breakers.failures + 1 >= 5)
               THEN 'open' ELSE ai_provider_circuit_breakers.state END,
             opened_until = CASE
               WHEN ai_provider_circuit_breakers.state = 'half_open'
                 OR (ai_provider_circuit_breakers.window_started_at >= now() - interval '5 minutes'
                     AND ai_provider_circuit_breakers.failures + 1 >= 5)
               THEN now() + make_interval(secs => LEAST(900, 60 * power(2, LEAST(ai_provider_circuit_breakers.reopen_count, 4)))::int)
               ELSE ai_provider_circuit_breakers.opened_until END,
             probe_lease_until = NULL,
             updated_at = now()
       RETURNING state, failures, reopen_count, opened_until`,
      [taskKey, provider, model]
    );
    if (rows[0]?.state === 'open') {
      this.logger.warn(`AI circuit opened task=${taskKey} provider=${provider} model=${model}`);
    }
  }
}
