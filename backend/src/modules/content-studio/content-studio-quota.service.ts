import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { cleanText, studioErrors } from './content-studio.constants';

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
 * Separate quota and usage ledger for the Content Studio.
 *
 * It deliberately reads and writes only the `ai_content_*` tables: the teacher
 * AI quota (`ai_usage_counters`, `ai_teacher_limits`) is never touched, so the
 * studio can never starve or be starved by the existing teacher tool.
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

  /**
   * Atomically reserves one generation request.
   *
   * An advisory transaction lock serializes the checks and the insert, so two
   * concurrent calls can never both consume the last slot, exceed the
   * concurrency window or overrun the monthly question budget.
   */
  async reserve(actor: string, provider: string, model: string, requestedQuestions: number): Promise<string> {
    return this.dataSource.transaction((tx) => this.reserveIn(tx, actor, provider, model, requestedQuestions));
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
    requestedQuestions: number
  ): Promise<string> {
    {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [0x43535455]);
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
             WHERE status = 'reserved' AND created_at > now() - interval '10 minutes'
           ), 0)::int AS reserved
         FROM ai_content_usage
         WHERE created_at >= date_trunc('month', now())`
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
          WHERE status = 'reserved' AND created_at > now() - interval '10 minutes'`
      );
      const activeCount = Number(active[0]?.n || 0);
      if (activeCount >= settings.maxConcurrentRequests) throw studioErrors.busy();

      const inserted: any[] = rowsOf(
        await tx.query(
          `INSERT INTO ai_content_usage (actor_user_id, provider, model, status, reserved_questions)
           VALUES ($1, $2, $3, 'reserved', $4)
           RETURNING id`,
          [actor, provider, model, Math.max(0, Math.trunc(requestedQuestions))]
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
              reserved_questions = 0,
              prompt_tokens = $5, completion_tokens = $6, total_tokens = $7,
              estimated_cost = $8, currency = $9, latency_ms = $10, error_code = $11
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
        input.errorCode ?? null
      ]
    );
  }

  async summary(): Promise<QuotaSummary> {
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
           WHERE status = 'reserved' AND created_at > now() - interval '10 minutes'
         ), 0)::int AS reserved
       FROM ai_content_usage
       WHERE created_at >= date_trunc('month', now())`
    );
    const activeRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM ai_content_usage
        WHERE status = 'reserved' AND created_at > now() - interval '10 minutes'`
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
