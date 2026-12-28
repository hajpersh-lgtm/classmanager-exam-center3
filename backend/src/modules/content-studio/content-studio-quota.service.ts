import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService, AuditInput } from '../audit/audit.service';
import { errors } from '../../common/errors';
import {
  cleanText,
  GENERATION_RUN_LEASE_MS,
  QUOTA_RESERVATION_MS,
  studioErrors
} from './content-studio.constants';

export interface ContentStudioSettings {
  dailyRequestLimit: number;
  monthlyQuestionLimit: number;
  maxQuestionsPerRequest: number;
  maxConcurrentRequests: number;
}

export interface UsageFinishInput {
  requestId?: string | null;
  status: 'succeeded' | 'failed';
  questionCount?: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  estimatedCost?: number | null;
  currency?: string;
  latencyMs?: number;
  errorCode?: string | null;
  provider?: string | null;
  model?: string | null;
}

export interface QuotaSummary {
  day: string;
  month: string;
  dailyRequests: { used: number; limit: number; remaining: number };
  monthlyQuestions: { used: number; limit: number; remaining: number; reserved: number };
  concurrent: { active: number; limit: number };
  totals: {
    requests: number;
    succeeded: number;
    failed: number;
    rejected: number;
    questions: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCost: number | null;
    currency: string;
  };
  recent: any[];
}

function rowsOf(result: any): any[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0];
  return result;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

/**
 * Product-level request/question/concurrency limits and usage ledger for the
 * Content Studio. Provider selection, per-teacher AI quota, task spend budgets,
 * routing and circuit breaking are enforced by the shared AI Gateway; this
 * ledger remains responsible only for Content Studio's own product limits.
 */
@Injectable()
export class ContentStudioQuotaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  async settings(): Promise<ContentStudioSettings> {
    const rows: any[] = await this.dataSource.query(
      `SELECT daily_request_limit, monthly_question_limit, max_questions_per_request, max_concurrent_requests
         FROM ai_content_settings WHERE id = 1`
    );
    if (!rows.length) {
      return { dailyRequestLimit: 20, monthlyQuestionLimit: 200, maxQuestionsPerRequest: 10, maxConcurrentRequests: 1 };
    }
    const row = rows[0];
    return {
      dailyRequestLimit: Number(row.daily_request_limit),
      monthlyQuestionLimit: Number(row.monthly_question_limit),
      maxQuestionsPerRequest: Number(row.max_questions_per_request),
      maxConcurrentRequests: Number(row.max_concurrent_requests)
    };
  }

  async updateSettings(actor: string, input: Record<string, unknown>, ip = '') {
    const current = await this.settings();
    const next: ContentStudioSettings = {
      dailyRequestLimit: clampInt(input.dailyRequestLimit, 0, 100_000, current.dailyRequestLimit),
      monthlyQuestionLimit: clampInt(input.monthlyQuestionLimit, 0, 1_000_000, current.monthlyQuestionLimit),
      maxQuestionsPerRequest: clampInt(input.maxQuestionsPerRequest, 1, 100, current.maxQuestionsPerRequest),
      maxConcurrentRequests: clampInt(input.maxConcurrentRequests, 1, 20, current.maxConcurrentRequests)
    };
    await this.dataSource.query(
      `INSERT INTO ai_content_settings
         (id, daily_request_limit, monthly_question_limit, max_questions_per_request, max_concurrent_requests, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, now())
       ON CONFLICT (id) DO UPDATE SET
         daily_request_limit = EXCLUDED.daily_request_limit,
         monthly_question_limit = EXCLUDED.monthly_question_limit,
         max_questions_per_request = EXCLUDED.max_questions_per_request,
         max_concurrent_requests = EXCLUDED.max_concurrent_requests,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [next.dailyRequestLimit, next.monthlyQuestionLimit, next.maxQuestionsPerRequest, next.maxConcurrentRequests, actor]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.settings.updated',
      entity: 'ai_content_settings',
      entityId: '1',
      metadata: { ...next },
      ip
    });
    return next;
  }

  private async recordAudit(tx: any, input: AuditInput): Promise<void> {
    if (tx && typeof tx.getRepository === 'function') {
      await this.audit.record(input, tx);
    } else {
      await this.audit.record(input);
    }
  }

  /**
   * Resolves expired reservations explicitly and idempotently.
   *
   * A reservation is NOT released just because ten minutes passed: if it is
   * tied to a request whose run lease (`run_token` + recent `run_started_at`)
   * is still valid, the reservation is preserved and its hold window is
   * extended. Both tokens must be present and exactly equal; a missing token
   * on either side is fail-closed and never keeps a reservation alive.
   * Otherwise it is released to `failed` with the explicit
   * `RESERVATION_EXPIRED` error code, without touching provider token/cost
   * columns, and an audit event is recorded. The advisory transaction lock and
   * conditional UPDATE make concurrent/repeated recovery safe.
   */
  async recoverExpiredReservations(actor: string | null = null): Promise<{ released: number; extended: number }> {
    return this.dataSource.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [0x43535455]);
      return this.recoverExpiredReservationsIn(tx, actor);
    });
  }

  private async recoverExpiredReservationsIn(
    tx: any,
    actor: string | null
  ): Promise<{ released: number; extended: number }> {
    const rows: any[] = await tx.query(
      `SELECT u.id, u.request_id, u.reserved_questions, u.run_token AS usage_run_token,
              (COALESCE(u.reserved_until, u.created_at + ($2::int * interval '1 millisecond')) <= now()) AS expired,
              (r.id IS NOT NULL AND r.status = 'running' AND r.run_started_at IS NOT NULL
               AND r.run_started_at > now() - ($1::int * interval '1 millisecond')
               AND u.run_token IS NOT NULL AND r.run_token IS NOT NULL
               AND r.run_token = u.run_token) AS active_request,
              r.status AS request_status, r.run_token AS request_run_token
         FROM ai_content_usage u
         LEFT JOIN ai_content_requests r ON r.id = u.request_id
        WHERE u.status = 'reserved'
        ORDER BY u.created_at ASC
        FOR UPDATE OF u SKIP LOCKED`,
      [GENERATION_RUN_LEASE_MS, QUOTA_RESERVATION_MS]
    );
    let released = 0;
    let extended = 0;
    for (const row of rows) {
      if (row.active_request === true) {
        if (row.expired !== true) continue;
        const updated: any[] = rowsOf(
          await tx.query(
            `UPDATE ai_content_usage
                SET reserved_until = now() + ($2::int * interval '1 millisecond')
              WHERE id = $1 AND status = 'reserved'
              RETURNING id`,
            [row.id, QUOTA_RESERVATION_MS]
          )
        );
        if (updated.length) {
          extended += 1;
          await this.recordAudit(tx, {
            actorUserId: actor,
            action: 'content_studio.quota.reservation_extended',
            entity: 'ai_content_usage',
            entityId: String(row.id),
            metadata: {
              usageId: row.id,
              requestId: row.request_id,
              reservedQuestions: Number(row.reserved_questions || 0),
              requestRunTokenPresent: !!row.request_run_token,
              usageRunTokenPresent: !!row.usage_run_token,
              recovery: 'extended',
              reason: 'active_request_lease'
            }
          });
        }
      } else {
        // A legacy/manual reservation with no request keeps occupying quota
        // until its own hold window expires; a reservation tied to a request
        // is released immediately when that request is no longer a valid run.
        if (!row.request_id && row.expired !== true) continue;
        const reason = !row.request_id
          ? 'reservation_without_request'
          : row.request_status !== 'running'
            ? 'request_not_running'
            : row.usage_run_token &&
                row.request_run_token &&
                String(row.usage_run_token) !== String(row.request_run_token)
              ? 'run_token_mismatch'
              : !row.usage_run_token
                ? 'usage_run_token_missing'
                : !row.request_run_token
                  ? 'request_run_token_missing'
                  : 'stale_run_lease';
        const updated: any[] = rowsOf(
          await tx.query(
            `UPDATE ai_content_usage
                SET status = 'failed',
                    error_code = COALESCE(NULLIF(error_code, ''), 'RESERVATION_EXPIRED'),
                    reserved_questions = 0,
                    reserved_until = NULL
              WHERE id = $1 AND status = 'reserved'
              RETURNING id`,
            [row.id]
          )
        );
        if (updated.length) {
          released += 1;
          await this.recordAudit(tx, {
            actorUserId: actor,
            action: 'content_studio.quota.reservation_released',
            entity: 'ai_content_usage',
            entityId: String(row.id),
            metadata: {
              usageId: row.id,
              requestId: row.request_id,
              reservedQuestions: Number(row.reserved_questions || 0),
              requestStatus: row.request_status || null,
              requestRunTokenPresent: !!row.request_run_token,
              usageRunTokenPresent: !!row.usage_run_token,
              expired: row.expired === true,
              recovery: 'released',
              reason
            }
          });
        }
      }
    }
    return { released, extended };
  }

  /**
   * Atomically reserves one generation request.
   *
   * An advisory transaction lock serializes the checks and the insert, so two
   * concurrent calls can never both consume the last slot, exceed the
   * concurrency window or overrun the monthly question budget.
   */
  async reserve(
    actor: string,
    provider: string,
    model: string,
    requestedQuestions: number,
    runToken: string | null = null,
    credentialId: string | null = null
  ): Promise<string> {
    return this.dataSource.transaction((tx) =>
      this.reserveIn(tx, actor, provider, model, requestedQuestions, runToken, credentialId)
    );
  }

  /**
   * Same atomic reservation, run inside a caller-owned transaction so a request
   * claim and its quota reservation commit or roll back together.
   */
  async reserveIn(
    tx: { query: (sql: string, params?: any[]) => Promise<any> },
    actor: string,
    provider: string,
    model: string,
    requestedQuestions: number,
    runToken: string | null = null,
    credentialId: string | null = null
  ): Promise<string> {
    {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [0x43535455]);
      await this.recoverExpiredReservationsIn(tx, actor);
      const settingsRows: any[] = await tx.query(
        `SELECT daily_request_limit, monthly_question_limit, max_questions_per_request, max_concurrent_requests
           FROM ai_content_settings WHERE id = 1`
      );
      const settings = settingsRows.length
        ? {
            dailyRequestLimit: Number(settingsRows[0].daily_request_limit),
            monthlyQuestionLimit: Number(settingsRows[0].monthly_question_limit),
            maxQuestionsPerRequest: Number(settingsRows[0].max_questions_per_request),
            maxConcurrentRequests: Number(settingsRows[0].max_concurrent_requests)
          }
        : { dailyRequestLimit: 20, monthlyQuestionLimit: 200, maxQuestionsPerRequest: 10, maxConcurrentRequests: 1 };

      if (requestedQuestions > settings.maxQuestionsPerRequest) {
        throw errors.validation(
          `حداکثر تعداد سؤال در هر درخواست ${settings.maxQuestionsPerRequest} است.`
        );
      }
      const daily: any[] = await tx.query(
        `SELECT count(*)::int AS n FROM ai_content_usage
          WHERE created_at >= date_trunc('day', now()) AND status <> 'rejected'`
      );
      const dailyUsed = Number(daily[0]?.n || 0);
      if (dailyUsed >= settings.dailyRequestLimit) {
        throw studioErrors.quotaExhausted('سقف درخواست‌های روزانهٔ استودیوی محتوا تمام شده است.', {
          period: 'day',
          used: dailyUsed,
          limit: settings.dailyRequestLimit
        });
      }
      const monthly: any[] = await tx.query(
        `SELECT
           COALESCE(sum(question_count) FILTER (WHERE status = 'succeeded'), 0)::int AS succeeded,
           COALESCE(sum(reserved_questions) FILTER (
             WHERE status = 'reserved'
               AND COALESCE(reserved_until, created_at + ($1::int * interval '1 millisecond')) > now()
           ), 0)::int AS reserved
         FROM ai_content_usage
         WHERE created_at >= date_trunc('month', now())`,
        [QUOTA_RESERVATION_MS]
      );
      const monthlyUsed = Number(monthly[0]?.succeeded || 0) + Number(monthly[0]?.reserved || 0);
      if (monthlyUsed + requestedQuestions > settings.monthlyQuestionLimit) {
        throw studioErrors.quotaExhausted('سقف تعداد سؤال‌های ماهانهٔ استودیوی محتوا کافی نیست.', {
          period: 'month',
          used: monthlyUsed,
          limit: settings.monthlyQuestionLimit,
          requested: requestedQuestions
        });
      }
      const active: any[] = await tx.query(
        `SELECT count(*)::int AS n FROM ai_content_usage
          WHERE status = 'reserved'
            AND COALESCE(reserved_until, created_at + ($1::int * interval '1 millisecond')) > now()`,
        [QUOTA_RESERVATION_MS]
      );
      const activeCount = Number(active[0]?.n || 0);
      if (activeCount >= settings.maxConcurrentRequests) throw studioErrors.busy();

      const inserted: any[] = rowsOf(
        await tx.query(
          `INSERT INTO ai_content_usage
             (actor_user_id, provider, model, status, reserved_questions, reserved_until, run_token, credential_id)
           VALUES ($1, $2, $3, 'reserved', $4,
                   now() + ($5::int * interval '1 millisecond'), $6, $7)
           RETURNING id`,
          [
            actor,
            provider,
            model,
            Math.max(0, Math.trunc(requestedQuestions)),
            QUOTA_RESERVATION_MS,
            runToken,
            credentialId
          ]
        )
      );
      return String(inserted[0].id);
    }
  }

  async finish(
    usageId: string,
    input: UsageFinishInput
  ): Promise<void> {
    await this.finishIn({ query: (sql, params) => this.dataSource.query(sql, params) }, usageId, input);
  }

  /**
   * Records the real outcome of a generation in the usage ledger. Can run
   * inside the caller's transaction so a persisted result and its usage row
   * commit or roll back together; provider cost/tokens are still recorded
   * separately when a run loses ownership or its persistence transaction fails.
   */
  async finishIn(
    tx: { query: (sql: string, params?: any[]) => Promise<any> },
    usageId: string,
    input: UsageFinishInput
  ): Promise<void> {
    await tx.query(
      `UPDATE ai_content_usage
          SET request_id = COALESCE($2, request_id), status = $3, question_count = $4,
              reserved_questions = 0, reserved_until = NULL,
              prompt_tokens = $5, completion_tokens = $6, total_tokens = $7,
              estimated_cost = $8, currency = $9, latency_ms = $10, error_code = $11,
              provider = COALESCE($12, provider), model = COALESCE($13, model)
        WHERE id = $1`,
      [
        usageId,
        input.requestId ?? null,
        input.status,
        input.questionCount ?? 0,
        input.promptTokens ?? null,
        input.completionTokens ?? null,
        input.totalTokens ?? null,
        input.estimatedCost ?? null,
        cleanText(input.currency, 10),
        Math.max(0, Math.round(input.latencyMs ?? 0)),
        input.errorCode ?? null,
        input.provider ?? null,
        input.model ?? null
      ]
    );
  }

  async summary(): Promise<QuotaSummary> {
    // Reconcile expired reservations first so the dashboard, monthly cap and
    // concurrency window all read the true reservation state.
    await this.recoverExpiredReservations(null);
    const settings = await this.settings();
    const dailyRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM ai_content_usage
        WHERE created_at >= date_trunc('day', now()) AND status <> 'rejected'`
    );
    const monthlyRows: any[] = await this.dataSource.query(
      `SELECT
         to_char(date_trunc('day', now()), 'YYYY-MM-DD') AS day,
         to_char(date_trunc('month', now()), 'YYYY-MM') AS month,
         COALESCE(sum(question_count) FILTER (WHERE status = 'succeeded'), 0)::int AS succeeded,
         COALESCE(sum(reserved_questions) FILTER (
           WHERE status = 'reserved'
             AND COALESCE(reserved_until, created_at + ($1::int * interval '1 millisecond')) > now()
         ), 0)::int AS reserved
       FROM ai_content_usage
       WHERE created_at >= date_trunc('month', now())`,
      [QUOTA_RESERVATION_MS]
    );
    const activeRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM ai_content_usage
        WHERE status = 'reserved'
          AND COALESCE(reserved_until, created_at + ($1::int * interval '1 millisecond')) > now()`,
      [QUOTA_RESERVATION_MS]
    );
    const totalsRows: any[] = await this.dataSource.query(
      `SELECT
         count(*)::int AS requests,
         count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
         COALESCE(sum(question_count), 0)::int AS questions,
         COALESCE(sum(prompt_tokens), 0)::int AS prompt_tokens,
         COALESCE(sum(completion_tokens), 0)::int AS completion_tokens,
         COALESCE(sum(total_tokens), 0)::int AS total_tokens,
         sum(estimated_cost) AS estimated_cost,
         COALESCE(max(currency), '') AS currency
       FROM ai_content_usage`
    );
    const recent: any[] = await this.dataSource.query(
      `SELECT id, request_id, provider, model, status, question_count, prompt_tokens, completion_tokens,
              total_tokens, estimated_cost, currency, latency_ms, error_code, created_at
         FROM ai_content_usage ORDER BY created_at DESC LIMIT 50`
    );
    const dailyUsed = Number(dailyRows[0]?.n || 0);
    const monthlySucceeded = Number(monthlyRows[0]?.succeeded || 0);
    const monthlyReserved = Number(monthlyRows[0]?.reserved || 0);
    const monthlyUsed = monthlySucceeded + monthlyReserved;
    const active = Number(activeRows[0]?.n || 0);
    const totals = totalsRows[0] || {};
    return {
      day: String(monthlyRows[0]?.day || new Date().toISOString().slice(0, 10)),
      month: String(monthlyRows[0]?.month || new Date().toISOString().slice(0, 7)),
      dailyRequests: {
        used: dailyUsed,
        limit: settings.dailyRequestLimit,
        remaining: Math.max(0, settings.dailyRequestLimit - dailyUsed)
      },
      monthlyQuestions: {
        used: monthlyUsed,
        limit: settings.monthlyQuestionLimit,
        remaining: Math.max(0, settings.monthlyQuestionLimit - monthlyUsed),
        reserved: monthlyReserved
      },
      concurrent: { active, limit: settings.maxConcurrentRequests },
      totals: {
        requests: Number(totals.requests || 0),
        succeeded: Number(totals.succeeded || 0),
        failed: Number(totals.failed || 0),
        rejected: Number(totals.rejected || 0),
        questions: Number(totals.questions || 0),
        promptTokens: Number(totals.prompt_tokens || 0),
        completionTokens: Number(totals.completion_tokens || 0),
        totalTokens: Number(totals.total_tokens || 0),
        estimatedCost: totals.estimated_cost == null ? null : Number(totals.estimated_cost),
        currency: String(totals.currency || '')
      },
      recent
    };
  }
}
