import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';

type Bucket = { count: number; resetAt: number };

/**
 * Fixed-window limiter for authentication endpoints. Process-local: kept for
 * the per-teacher AI burst guard, where a single instance is enough.
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number
  ) {}

  hit(key: string): void {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.buckets.size > 5000) this.sweep(now);
      return;
    }
    bucket.count += 1;
    if (bucket.count > this.limit) throw errors.rateLimited();
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private sweep(now: number) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}

/**
 * Shared fixed-window limiter for sign-in endpoints.
 *
 * The counter lives in PostgreSQL, so two API instances see the same window and
 * an attacker cannot double the allowed attempts by hitting a different
 * process. The conditional upsert is atomic: concurrent requests can never both
 * read the same remaining slot.
 */
export class DbRateLimiter {
  constructor(
    private readonly dataSource: DataSource,
    private readonly limit: number,
    private readonly windowMs: number
  ) {}

  async hit(key: string): Promise<void> {
    const resetAt = new Date(Date.now() + this.windowMs);
    const rows = await this.dataSource.query(
      `INSERT INTO auth_rate_limits (key, count, reset_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN auth_rate_limits.reset_at <= now() THEN 1 ELSE auth_rate_limits.count + 1 END,
         reset_at = CASE WHEN auth_rate_limits.reset_at <= now() THEN $2 ELSE auth_rate_limits.reset_at END
       RETURNING count`,
      [String(key).slice(0, 240), resetAt]
    );
    const count = Number(rows && rows[0] ? rows[0].count : 1);
    // Opportunistic cleanup keeps the table small without a background job.
    if (Math.random() < 0.01) {
      await this.dataSource.query(`DELETE FROM auth_rate_limits WHERE reset_at < now() - interval '1 day'`);
    }
    if (count > this.limit) throw errors.rateLimited();
  }

  async reset(key: string): Promise<void> {
    await this.dataSource.query(`DELETE FROM auth_rate_limits WHERE key = $1`, [String(key).slice(0, 240)]);
  }
}

export const AUTH_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_ATTEMPT_LIMIT = 10;

export function createAuthLimiter(dataSource: DataSource): DbRateLimiter {
  return new DbRateLimiter(dataSource, AUTH_ATTEMPT_LIMIT, AUTH_WINDOW_MS);
}

/** Per-teacher AI request burst guard, in addition to the daily quota. */
export const aiLimiter = new RateLimiter(30, 60 * 1000);
