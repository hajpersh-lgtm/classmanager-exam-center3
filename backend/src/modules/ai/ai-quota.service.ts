import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { getAiConfig } from './ai.config';
import { aiErrors } from './ai.errors';

/**
 * TypeORM returns `[rows, affected]` for `UPDATE … RETURNING` but the rows
 * themselves for `INSERT … RETURNING` and `SELECT`. An empty UPDATE result is
 * therefore `[[], 0]` — truthy — so callers must read the rows explicitly.
 */
function rowsOf(result: any): any[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0];
  return result;
}

export interface AiQuotaSummary {
  period: string;
  limit: number;
  used: number;
  remaining: number;
}

/**
 * Backend-managed per-teacher quota. The teacher id always comes from the
 * verified session; a value sent by the browser is never read.
 *
 * Reservation is a single conditional upsert, so two concurrent requests can
 * never both take the last remaining slot.
 */
@Injectable()
export class AiQuotaService {
  constructor(private readonly dataSource: DataSource) {}

  period(): string {
    return new Date().toISOString().slice(0, 10);
  }

  async limitFor(userId: string): Promise<number> {
    const rows: any[] = await this.dataSource.query(
      `SELECT daily_limit FROM ai_teacher_limits WHERE user_id = $1`,
      [userId]
    );
    if (rows.length) return Number(rows[0].daily_limit);
    return getAiConfig().dailyRequestLimit;
  }

  async used(userId: string, period = this.period()): Promise<number> {
    const rows: any[] = await this.dataSource.query(
      `SELECT used FROM ai_usage_counters WHERE user_id = $1 AND period = $2`,
      [userId, period]
    );
    return rows.length ? Number(rows[0].used) : 0;
  }

  async summary(userId: string): Promise<AiQuotaSummary> {
    const period = this.period();
    const [limit, used] = await Promise.all([this.limitFor(userId), this.used(userId, period)]);
    return { period, limit, used, remaining: Math.max(0, limit - used) };
  }

  /** Reserves one request for the current UTC day, or throws quota-exhausted. */
  async reserve(userId: string): Promise<AiQuotaSummary> {
    const period = this.period();
    const limit = await this.limitFor(userId);
    if (limit <= 0) throw aiErrors.teacherQuotaExhausted({ period, limit, used: 0, remaining: 0 });

    const rows: any[] = await this.dataSource.query(
      `INSERT INTO ai_usage_counters (user_id, period, used)
       VALUES ($1, $2, 1)
       ON CONFLICT (user_id, period)
       DO UPDATE SET used = ai_usage_counters.used + 1, updated_at = now()
       WHERE ai_usage_counters.used < $3
       RETURNING used`,
      [userId, period, limit]
    );

    if (!rows.length) {
      const used = await this.used(userId, period);
      throw aiErrors.teacherQuotaExhausted({ period, limit, used, remaining: 0 });
    }

    const used = Number(rows[0].used);
    return { period, limit, used, remaining: Math.max(0, limit - used) };
  }

  /**
   * Gives back one reserved request after the provider failed to deliver a
   * usable answer.
   *
   * The usage event row is the refund token: a conditional update marks it
   * refunded, and only the transaction that flipped it decrements the counter.
   * A retry, or two error handlers racing each other, finds the event already
   * refunded and changes nothing, so a teacher is never credited twice.
   *
   * `period` is the period the request was reserved in, never today's date, so
   * a failure that crosses UTC midnight decrements the day it was charged to.
   * The `used > 0` guard keeps a counter from ever going negative.
   */
  async refund(eventId: string, userId: string, period: string): Promise<boolean> {
    return this.dataSource.transaction(async (tx) => {
      const claimed = rowsOf(
        await tx.query(
          `UPDATE ai_usage_events
              SET refunded_at = now()
            WHERE id = $1 AND user_id = $2 AND status = 'failed' AND refunded_at IS NULL
            RETURNING id`,
          [eventId, userId]
        )
      );
      if (!claimed.length) return false;

      const counter = rowsOf(
        await tx.query(
          `UPDATE ai_usage_counters
              SET used = used - 1, updated_at = now()
            WHERE user_id = $1 AND period = $2 AND used > 0
            RETURNING used`,
          [userId, period]
        )
      );
      return counter.length > 0;
    });
  }

  /** `null` clears the per-teacher override and restores the environment default. */
  async setLimit(userId: string, dailyLimit: number | null): Promise<void> {
    const user: any[] = await this.dataSource.query(`SELECT 1 FROM users WHERE id = $1`, [userId]);
    if (!user.length) throw errors.notFound('کاربر موردنظر پیدا نشد.');

    if (dailyLimit === null) {
      await this.dataSource.query(`DELETE FROM ai_teacher_limits WHERE user_id = $1`, [userId]);
      return;
    }
    await this.dataSource.query(
      `INSERT INTO ai_teacher_limits (user_id, daily_limit)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET daily_limit = $2, updated_at = now()`,
      [userId, dailyLimit]
    );
  }
}
