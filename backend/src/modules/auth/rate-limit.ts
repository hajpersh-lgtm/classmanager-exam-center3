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

  /**
   * Reads a bucket without charging it. Used for the address-wide failure
   * budget, which must be charged only after a credential check failed: a
   * pre-charged bucket would also count successful sign-ins, and a school
   * behind one NAT address would be throttled on a normal morning.
   */
  async exceeded(key: string): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT count FROM auth_rate_limits WHERE key = $1 AND reset_at > now()`,
      [String(key).slice(0, 240)]
    );
    return Number(rows && rows[0] ? rows[0].count : 0) >= this.limit;
  }
}

export const AUTH_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_ATTEMPT_LIMIT = 10;

export function createAuthLimiter(dataSource: DataSource): DbRateLimiter {
  return new DbRateLimiter(dataSource, AUTH_ATTEMPT_LIMIT, AUTH_WINDOW_MS);
}

/**
 * Refresh is called by every open tab, so its window is generous. It exists to
 * stop an unauthenticated client from using the token endpoint as a database
 * hammer, not to limit a real user.
 */
export const REFRESH_ATTEMPT_LIMIT = 60;

export function createRefreshLimiter(dataSource: DataSource): DbRateLimiter {
  return new DbRateLimiter(dataSource, REFRESH_ATTEMPT_LIMIT, AUTH_WINDOW_MS);
}

/**
 * Per-identity sign-in budget, independent of the client address. The IP+account
 * window above stops one host; this one stops a distributed attempt against a
 * single account, which is the shape of credential stuffing.
 */
export const ACCOUNT_ATTEMPT_LIMIT = 30;

export function createAccountLimiter(dataSource: DataSource): DbRateLimiter {
  return new DbRateLimiter(dataSource, ACCOUNT_ATTEMPT_LIMIT, AUTH_WINDOW_MS);
}

/**
 * Address-wide budget for *failed* sign-ins.
 *
 * The two windows above are keyed on the identifier the request claims
 * (`ip:email`, `ip:national-code`, `acct:email`), so an attacker who changes
 * the email or the national code on every attempt never fills either one and a
 * single host can make unlimited guesses. This bucket is keyed on the address
 * alone, which no request body can influence, and it is charged only after a
 * credential check failed — so it caps the volume from one host without
 * throttling a classroom that signs in successfully behind one NAT address.
 */
export const FAILED_ATTEMPT_LIMIT = 100;

export function createFailureLimiter(dataSource: DataSource): DbRateLimiter {
  return new DbRateLimiter(dataSource, FAILED_ATTEMPT_LIMIT, AUTH_WINDOW_MS);
}

/** The address-wide failure key. Carries no identity, only the address. */
export function failedLoginRateLimitKey(ip: string): string {
  return `failed:${ip || 'unknown'}`;
}

/** Per-teacher AI request burst guard, in addition to the daily quota. */
export const aiLimiter = new RateLimiter(30, 60 * 1000);
