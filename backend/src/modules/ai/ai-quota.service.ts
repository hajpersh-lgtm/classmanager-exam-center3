import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { getAiConfig } from './ai.config';
import { aiErrors } from './ai.errors';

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
