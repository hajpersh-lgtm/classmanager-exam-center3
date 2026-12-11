import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { isUuid } from '../../common/uuid';
import { AuditService } from '../audit/audit.service';
import { getAiConfig } from './ai.config';
import { AiQuotaService } from './ai-quota.service';

const STATUSES = ['succeeded', 'failed', 'rejected'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COST_PATTERN = '^[0-9]+([.][0-9]+)?$';

export interface AiUsageQuery {
  teacherId?: string;
  feature?: string;
  provider?: string;
  status?: string;
  from?: string;
  to?: string;
  q?: string;
  page?: string;
  pageSize?: string;
  sort?: string;
  order?: string;
}

function requiredReason(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

/**
 * TypeORM returns `[rows, affected]` for `UPDATE … RETURNING` but the rows
 * themselves for a plain `SELECT`. Normalising here keeps the refunded counter
 * value honest.
 */
function rowsOf(result: any): any[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0];
  return result;
}

function asDate(value: unknown, label: string): string | null {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  if (!DATE.test(text)) throw errors.validation(label + ' باید به قالب YYYY-MM-DD باشد.');
  return text;
}

/**
 * Read-only AI analytics and the controlled quota operations for the super
 * admin panel.
 *
 * Analytics are computed from `ai_usage_events` only. Cost is never estimated
 * here: a group shows a cost total only when at least one stored event carries
 * a provider-reported or adapter-estimated value in `metadata.cost`.
 *
 * Quota writes always go through one transaction that changes the counter and
 * writes the adjustment ledger row together, and every successful write is
 * audited. A refund is keyed by its usage event, so the same failed request can
 * never be credited twice.
 */
@Injectable()
export class AiAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly quota: AiQuotaService,
    private readonly audit: AuditService
  ) {}

  // ---------------------------------------------------------------- filters

  private usageWhere(query: AiUsageQuery, params: unknown[]): string {
    const where: string[] = ['1 = 1'];

    const teacherId = String(query.teacherId || '').trim();
    if (teacherId) {
      if (!isUuid(teacherId)) throw errors.validation('شناسهٔ معلم معتبر نیست.');
      params.push(teacherId);
      where.push(`e.user_id = $${params.length}`);
    }
    const feature = String(query.feature || '').trim().slice(0, 60);
    if (feature) {
      params.push(feature);
      where.push(`e.feature = $${params.length}`);
    }
    const provider = String(query.provider || '').trim().slice(0, 60);
    if (provider) {
      params.push(provider);
      where.push(`e.provider = $${params.length}`);
    }
    const status = String(query.status || '').trim();
    if (status) {
      if (STATUSES.indexOf(status) < 0) throw errors.validation('وضعیت انتخاب‌شده معتبر نیست.');
      params.push(status);
      where.push(`e.status = $${params.length}`);
    }
    const from = asDate(query.from, 'تاریخ شروع');
    if (from) {
      params.push(from);
      where.push(`e.created_at >= $${params.length}::date`);
    }
    const to = asDate(query.to, 'تاریخ پایان');
    if (to) {
      params.push(to);
      where.push(`e.created_at < ($${params.length}::date + interval '1 day')`);
    }
    const search = String(query.q || '').trim().toLowerCase().slice(0, 120);
    if (search) {
      params.push(`%${search}%`);
      where.push(`(lower(u.name) LIKE $${params.length} OR lower(u.email) LIKE $${params.length})`);
    }
    return where.join(' AND ');
  }

  private fromClause(): string {
    return 'FROM ai_usage_events e JOIN users u ON u.id = e.user_id';
  }

  // --------------------------------------------------------------- analytics

  /** Paginated raw ledger with the teacher identity attached. */
  async list(query: AiUsageQuery): Promise<PageResult<any>> {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'e.created_at', latencyMs: 'e.latency_ms', totalTokens: 'e.total_tokens' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 25,
      maxPageSize: 100
    });
    const params: unknown[] = [];
    const where = this.usageWhere(query, params);
    const count = await this.dataSource.query(
      `SELECT count(*)::int AS total ${this.fromClause()} WHERE ${where}`,
      params
    );
    const pageParams = params.concat([parsed.take, parsed.skip]);
    const rows: any[] = await this.dataSource.query(
      `SELECT e.id, e.user_id AS "userId", u.name AS "teacherName", u.email AS "teacherEmail",
              e.feature, e.provider, e.model, e.status, e.error_code AS "errorCode",
              e.prompt_tokens AS "promptTokens", e.completion_tokens AS "completionTokens",
              e.total_tokens AS "totalTokens", e.latency_ms AS "latencyMs",
              e.refunded_at AS "refundedAt", e.metadata, e.created_at AS "createdAt"
         ${this.fromClause()}
        WHERE ${where}
        ORDER BY ${parsed.column} ${parsed.order}, e.id DESC
        LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams
    );
    const items = rows.map((row) => {
      const cost = Number(row.metadata?.cost);
      const hasCost = row.metadata && row.metadata.cost !== undefined && Number.isFinite(cost);
      return {
        ...row,
        metadata: undefined,
        cost: hasCost ? cost : null,
        costCurrency: hasCost ? row.metadata.costCurrency || 'USD' : null,
        costEstimated: hasCost ? row.metadata.costEstimated === true : false
      };
    });
    return pageResult(items, Number(count?.[0]?.total || 0), parsed);
  }

  /** Aggregates for the selected filter, plus the chart series and top teachers. */
  async summary(query: AiUsageQuery) {
    const params: unknown[] = [];
    const where = this.usageWhere(query, params);

    const totals = await this.dataSource.query(
      `SELECT count(*)::int AS requests,
              count(*) FILTER (WHERE e.status = 'succeeded')::int AS succeeded,
              count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
              count(*) FILTER (WHERE e.status = 'rejected')::int AS rejected,
              count(*) FILTER (WHERE e.refunded_at IS NOT NULL)::int AS refunded,
              coalesce(sum(e.total_tokens), 0)::bigint AS tokens,
              coalesce(sum(e.latency_ms), 0)::bigint AS "latencyMs",
              count(*) FILTER (WHERE e.metadata ? 'cost')::int AS "costEvents",
              coalesce(sum(CASE WHEN e.metadata->>'cost' ~ '${COST_PATTERN}'
                                THEN (e.metadata->>'cost')::numeric ELSE 0 END), 0) AS "costTotal"
         ${this.fromClause()}
        WHERE ${where}`,
      params
    );
    const row = totals?.[0] || {};
    const costEvents = Number(row.costEvents || 0);
    const currencies = costEvents
      ? await this.dataSource.query(
          `SELECT DISTINCT e.metadata->>'costCurrency' AS currency
             ${this.fromClause()}
            WHERE ${where} AND e.metadata ? 'cost'`,
          params
        )
      : [];
    const currencyNames = currencies
      .map((item: any) => String(item.currency || '').trim())
      .filter(Boolean);
    const currency = currencyNames.length === 1 ? currencyNames[0] : currencyNames.length > 1 ? 'MIXED' : null;

    const byFeature = await this.dataSource.query(
      `SELECT e.feature,
              count(*)::int AS requests,
              count(*) FILTER (WHERE e.status = 'succeeded')::int AS succeeded,
              count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
              coalesce(sum(e.total_tokens), 0)::bigint AS tokens,
              count(*) FILTER (WHERE e.metadata ? 'cost')::int AS "costEvents",
              coalesce(sum(CASE WHEN e.metadata->>'cost' ~ '${COST_PATTERN}'
                                THEN (e.metadata->>'cost')::numeric ELSE 0 END), 0) AS "costTotal"
         ${this.fromClause()}
        WHERE ${where}
        GROUP BY e.feature
        ORDER BY requests DESC, e.feature ASC
        LIMIT 50`,
      params
    );

    const byProvider = await this.dataSource.query(
      `SELECT e.provider,
              count(*)::int AS requests,
              count(*) FILTER (WHERE e.status = 'succeeded')::int AS succeeded,
              count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
              coalesce(sum(e.total_tokens), 0)::bigint AS tokens,
              count(*) FILTER (WHERE e.metadata ? 'cost')::int AS "costEvents",
              coalesce(sum(CASE WHEN e.metadata->>'cost' ~ '${COST_PATTERN}'
                                THEN (e.metadata->>'cost')::numeric ELSE 0 END), 0) AS "costTotal"
         ${this.fromClause()}
        WHERE ${where}
        GROUP BY e.provider
        ORDER BY requests DESC, e.provider ASC`,
      params
    );

    const byDay = await this.dataSource.query(
      `SELECT to_char(date_trunc('day', e.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS date,
              count(*)::int AS requests,
              count(*) FILTER (WHERE e.status = 'succeeded')::int AS succeeded,
              count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
              coalesce(sum(e.total_tokens), 0)::bigint AS tokens
         ${this.fromClause()}
        WHERE ${where}
        GROUP BY 1
        ORDER BY 1 ASC`,
      params
    );

    const topTeachers = await this.dataSource.query(
      `SELECT e.user_id AS "teacherId", u.name AS "teacherName", u.email AS "teacherEmail",
              count(*)::int AS requests,
              count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
              coalesce(sum(e.total_tokens), 0)::bigint AS tokens
         ${this.fromClause()}
        WHERE ${where}
        GROUP BY e.user_id, u.name, u.email
        ORDER BY requests DESC, tokens DESC
        LIMIT 10`,
      params
    );

    const withCost = (items: any[]) =>
      items.map((item) => {
        const known = Number(item.costEvents || 0);
        return {
          ...item,
          costEvents: known,
          cost: known > 0 ? Number(item.costTotal || 0) : null,
          costCurrency: known > 0 ? currency : null
        };
      });

    return {
      totals: {
        requests: Number(row.requests || 0),
        succeeded: Number(row.succeeded || 0),
        failed: Number(row.failed || 0),
        rejected: Number(row.rejected || 0),
        refunded: Number(row.refunded || 0),
        tokens: Number(row.tokens || 0),
        latencyMs: Number(row.latencyMs || 0)
      },
      cost: {
        available: costEvents > 0,
        total: costEvents > 0 ? Number(row.costTotal || 0) : null,
        currency,
        events: costEvents
      },
      byFeature: withCost(byFeature),
      byProvider: withCost(byProvider),
      byDay,
      topTeachers
    };
  }

  /** Distinct real values for the filter controls. */
  async facets() {
    const [features, providers] = await Promise.all([
      this.dataSource.query(
        `SELECT feature AS value, count(*)::int AS count FROM ai_usage_events GROUP BY feature ORDER BY count DESC, feature ASC`
      ),
      this.dataSource.query(
        `SELECT provider AS value, count(*)::int AS count FROM ai_usage_events GROUP BY provider ORDER BY count DESC, provider ASC`
      )
    ]);
    return { features, providers, statuses: STATUSES };
  }

  // ----------------------------------------------------------------- quotas

  /** Teachers with their effective daily limit and today's consumption. */
  async listQuotas(query: Record<string, string>): Promise<PageResult<any>> {
    const parsed = parsePagination(query, {
      sortable: { usedToday: 'used_today', limit: 'daily_limit', name: 'name', createdAt: 'created_at' },
      defaultSort: 'usedToday',
      defaultOrder: 'DESC',
      defaultPageSize: 25,
      maxPageSize: 100
    });
    const defaultLimit = getAiConfig().dailyRequestLimit;
    const period = new Date().toISOString().slice(0, 10);
    const search = String(query?.q || '').trim().toLowerCase().slice(0, 120);
    const pattern = `%${search}%`;

    // The count query references only the search parameter, so it must receive
    // exactly that many bind values (Postgres rejects extra ones).
    const countParams: unknown[] = [];
    let countWhere = `u.status <> 'deleted'`;
    if (search) {
      countParams.push(pattern);
      countWhere += ` AND (lower(u.name) LIKE $1 OR lower(u.email) LIKE $1)`;
    }
    const count = await this.dataSource.query(
      `SELECT count(*)::int AS total FROM users u WHERE ${countWhere}`,
      countParams
    );

    const params: unknown[] = [defaultLimit, period];
    let baseWhere = `u.status <> 'deleted'`;
    if (search) {
      params.push(pattern);
      baseWhere += ` AND (lower(u.name) LIKE $${params.length} OR lower(u.email) LIKE $${params.length})`;
    }
    const pageParams = params.concat([parsed.take, parsed.skip]);
    const rows: any[] = await this.dataSource.query(
      `SELECT * FROM (
         SELECT u.id, u.name, u.email, u.status, u.created_at,
                coalesce(l.daily_limit, $1)::int AS daily_limit,
                (l.user_id IS NOT NULL) AS has_override,
                coalesce(c.used, 0)::int AS used_today,
                c.updated_at AS counter_updated_at
           FROM users u
           LEFT JOIN ai_teacher_limits l ON l.user_id = u.id
           LEFT JOIN ai_usage_counters c ON c.user_id = u.id AND c.period = $2
          WHERE ${baseWhere}
       ) q
       ORDER BY ${parsed.column} ${parsed.order}, id ASC
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams
    );

    const items = rows.map((row) => ({
      userId: row.id,
      name: row.name,
      email: row.email,
      status: row.status,
      period,
      limit: Number(row.daily_limit),
      hasOverride: row.has_override === true,
      used: Number(row.used_today),
      remaining: Math.max(0, Number(row.daily_limit) - Number(row.used_today)),
      counterUpdatedAt: row.counter_updated_at
    }));
    return pageResult(items, Number(count?.[0]?.total || 0), parsed);
  }

  private async requireUser(userId: string): Promise<any> {
    if (!isUuid(userId)) throw errors.notFound('کاربر موردنظر پیدا نشد.');
    const rows = await this.dataSource.query(`SELECT id, name, email FROM users WHERE id = $1 AND status <> 'deleted'`, [
      userId
    ]);
    if (!rows.length) throw errors.notFound('کاربر موردنظر پیدا نشد.');
    return rows[0];
  }

  /** One teacher's quota, recent ledger and recent controlled adjustments. */
  async quotaDetail(userId: string) {
    const teacher = await this.requireUser(userId);
    const period = new Date().toISOString().slice(0, 10);
    const [limit, used] = await Promise.all([this.quota.limitFor(userId), this.quota.used(userId, period)]);
    const events = await this.dataSource.query(
      `SELECT id, feature, provider, model, status, error_code AS "errorCode",
              total_tokens AS "totalTokens", refunded_at AS "refundedAt", created_at AS "createdAt"
         FROM ai_usage_events
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 50`,
      [userId]
    );
    const adjustments = await this.dataSource.query(
      `SELECT id, period, delta, kind, reason, reference, created_at AS "createdAt"
         FROM ai_quota_adjustments
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 50`,
      [userId]
    );
    return {
      teacher: { userId: teacher.id, name: teacher.name, email: teacher.email },
      period,
      limit,
      used,
      remaining: Math.max(0, limit - used),
      events,
      adjustments
    };
  }

  /** Sets or clears the per-teacher daily limit. Re-auth and reason are enforced by the controller. */
  async setLimit(actorUserId: string, userId: string, dailyLimit: number | null, reason: unknown, ip: string) {
    const note = requiredReason(reason);

    const outcome = await this.dataSource.transaction(async (tx) => {
      // Locking the teacher row serialises concurrent limit changes for one
      // account, so `previousLimit` and the audit row describe the same state.
      const locked: any[] = await tx.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [userId]);
      if (!locked.length) throw errors.notFound('کاربر موردنظر پیدا نشد.');

      const current: any[] = await tx.query(
        `SELECT daily_limit FROM ai_teacher_limits WHERE user_id = $1`,
        [userId]
      );
      const previousLimit = current.length ? Number(current[0].daily_limit) : getAiConfig().dailyRequestLimit;

      if (dailyLimit === null) {
        await tx.query(`DELETE FROM ai_teacher_limits WHERE user_id = $1`, [userId]);
      } else {
        await tx.query(
          `INSERT INTO ai_teacher_limits (user_id, daily_limit)
           VALUES ($1, $2)
           ON CONFLICT (user_id) DO UPDATE SET daily_limit = $2, updated_at = now()`,
          [userId, dailyLimit]
        );
      }
      const newLimit = dailyLimit === null ? getAiConfig().dailyRequestLimit : dailyLimit;

      await this.audit.record(
        {
          actorUserId,
          action: 'admin.ai_quota.updated',
          entity: 'user',
          entityId: userId,
          metadata: {
            teacherId: userId,
            previousLimit,
            newLimit,
            overrideCleared: dailyLimit === null,
            reason: note
          },
          ip
        },
        tx
      );

      return { previousLimit, newLimit };
    });

    return { userId, dailyLimit, previousLimit: outcome.previousLimit, newLimit: outcome.newLimit };
  }

  /**
   * Applies a signed change to today's used counter. A negative delta gives
   * quota back; the counter can never go below zero.
   */
  async adjust(actorUserId: string, userId: string, delta: unknown, reason: unknown, ip: string) {
    const note = requiredReason(reason);
    const amount = Number(delta);
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100_000) {
      throw errors.validation('مقدار تغییر سهمیه باید یک عدد صحیح و ناصفر باشد.');
    }
    await this.requireUser(userId);
    const period = new Date().toISOString().slice(0, 10);

    const result = await this.dataSource.transaction(async (tx) => {
      // Create today's counter row if the teacher has not used AI yet, so the
      // FOR UPDATE below always locks a real row instead of nothing.
      await tx.query(
        `INSERT INTO ai_usage_counters (user_id, period, used)
         VALUES ($1, $2, 0)
         ON CONFLICT (user_id, period) DO NOTHING`,
        [userId, period]
      );
      const locked: any[] = await tx.query(
        `SELECT used FROM ai_usage_counters WHERE user_id = $1 AND period = $2 FOR UPDATE`,
        [userId, period]
      );
      const previousUsed = locked.length ? Number(locked[0].used) : 0;
      const nextUsed = previousUsed + amount;
      if (nextUsed < 0) throw errors.validation('سهمیهٔ مصرف‌شده نمی‌تواند منفی شود.');
      await tx.query(
        `UPDATE ai_usage_counters SET used = $3, updated_at = now()
          WHERE user_id = $1 AND period = $2`,
        [userId, period, nextUsed]
      );
      await tx.query(
        `INSERT INTO ai_quota_adjustments (user_id, period, delta, kind, reason, actor_user_id)
         VALUES ($1, $2, $3, 'adjustment', $4, $5)`,
        [userId, period, amount, note, actorUserId]
      );
      await this.audit.record(
        {
          actorUserId,
          action: 'admin.ai_quota.adjusted',
          entity: 'user',
          entityId: userId,
          metadata: {
            teacherId: userId,
            period,
            delta: amount,
            previousUsed,
            used: nextUsed,
            reason: note
          },
          ip
        },
        tx
      );
      return { previousUsed, used: nextUsed };
    });

    return { userId, period, delta: amount, previousUsed: result.previousUsed, used: result.used };
  }

  /**
   * Reverses one failed usage event. The event row is the idempotency token:
   * the transaction that claims it is the only one allowed to decrement the
   * counter, and the unique index on the adjustment ledger is the second guard.
   */
  async refund(actorUserId: string, eventId: string, reason: unknown, ip: string) {
    const note = requiredReason(reason);
    if (!isUuid(eventId)) throw errors.notFound('درخواست هوش مصنوعی پیدا نشد.');

    let outcome: { userId: string; period: string; used: number };
    try {
      outcome = await this.dataSource.transaction(async (tx) => {
        const rows: any[] = await tx.query(
          `SELECT id, user_id, status, refunded_at,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS period
             FROM ai_usage_events
            WHERE id = $1
            FOR UPDATE`,
          [eventId]
        );
        if (!rows.length) throw errors.notFound('درخواست هوش مصنوعی پیدا نشد.');
        const event = rows[0];
        if (event.status !== 'failed') throw errors.conflict('فقط درخواست‌های ناموفق قابل بازپرداخت‌اند.');
        if (event.refunded_at) throw errors.conflict('این درخواست قبلاً بازپرداخت شده است.');

        await tx.query(`UPDATE ai_usage_events SET refunded_at = now() WHERE id = $1`, [eventId]);
        const counter: any[] = await tx.query(
          `UPDATE ai_usage_counters
              SET used = used - 1, updated_at = now()
            WHERE user_id = $1 AND period = $2 AND used > 0
            RETURNING used`,
          [event.user_id, event.period]
        );
        const updated = rowsOf(counter);
        if (!updated.length) throw errors.conflict('سهمیهٔ این روز قابل بازپرداخت نیست.');

        await tx.query(
          `INSERT INTO ai_quota_adjustments (user_id, period, delta, kind, reason, reference, actor_user_id)
           VALUES ($1, $2, -1, 'refund', $3, $4, $5)`,
          [event.user_id, event.period, note, eventId, actorUserId]
        );
        const result = { userId: event.user_id, period: event.period, used: Number(updated[0].used) };
        await this.audit.record(
          {
            actorUserId,
            action: 'admin.ai_quota.refunded',
            entity: 'ai_usage_event',
            entityId: eventId,
            metadata: {
              teacherId: result.userId,
              eventId,
              period: result.period,
              used: result.used,
              reason: note
            },
            ip
          },
          tx
        );
        return result;
      });
    } catch (error: any) {
      if (error?.code === '23505') throw errors.conflict('این درخواست قبلاً بازپرداخت شده است.');
      throw error;
    }

    return { eventId, ...outcome };
  }
}
