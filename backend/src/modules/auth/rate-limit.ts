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
   * Charges a bucket without ever refusing the request, and returns the new
   * count. Used for the account-wide failure counter behind the sign-in delay:
   * it is a friction signal, never a lock, so it must not throw.
   */
  async charge(key: string): Promise<number> {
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
    return Number(rows && rows[0] ? rows[0].count : 1);
  }

  /** Reads a bucket's current count without charging it; `0` when empty or expired. */
  async count(key: string): Promise<number> {
    const rows = await this.dataSource.query(
      `SELECT count FROM auth_rate_limits WHERE key = $1 AND reset_at > now()`,
      [String(key).slice(0, 240)]
    );
    return Number(rows && rows[0] ? rows[0].count : 0);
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
 * R10-M2 — the account-wide *lock* is gone.
 *
 * A hard per-account budget of 30 attempts let anyone lock a named victim out
 * of the platform for 15 minutes by burning that budget from their own address:
 * a denial of service against a user, not a defence. What remains is layered:
 *
 *   - a per-(address, identity) hard window (`AUTH_ATTEMPT_LIMIT` above), so
 *     the host that is guessing is the one that gets refused;
 *   - the address-wide failure budget (`FAILED_ATTEMPT_LIMIT` below), so
 *     rotating the identifier does not multiply one host's guesses;
 *   - this account-wide failure counter, which only ever adds a bounded delay.
 *     It is charged on a rejection and read before the credential check, so a
 *     distributed attempt meets growing friction while the victim can always
 *     sign in — at worst a couple of seconds later. It never refuses a request.
 *
 * The counters live in PostgreSQL, so every API instance sees the same values.
 * This deployment has no Redis; the delay is deliberately small enough that the
 * shared table is not a bottleneck, and the documented limitation is that a
 * distributed attack with a fresh address per attempt is slowed, not stopped.
 */
export const ACCOUNT_SOFT_LIMIT = 30;
export const ACCOUNT_FAILURE_PREFIX = 'acctfail:';

/** The account-wide failure key: the same HMAC identity the limiter uses. */
export function accountFailureRateLimitKey(identity: string): string {
  return `${ACCOUNT_FAILURE_PREFIX}${identity}`;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export interface LoginDelayPolicy {
  /** Failures on one address+account before any delay is applied. */
  after: number;
  /** Growth per failure beyond `after`. */
  stepMs: number;
  /** Hard ceiling, so a victim never waits longer than this. */
  maxMs: number;
  /** Account-wide failures (all addresses) that add one extra step. */
  accountSoftLimit: number;
}

/**
 * Delay policy for sign-in. Every value is configurable, clamped to a safe
 * range and read at request time, so an operator can tune it without a build:
 * `AUTH_DELAY_AFTER`, `AUTH_DELAY_STEP_MS`, `AUTH_DELAY_MAX_MS`,
 * `AUTH_ACCOUNT_SOFT_LIMIT`.
 */
export function loginDelayPolicy(): LoginDelayPolicy {
  return {
    after: envInt('AUTH_DELAY_AFTER', 4, 1, 100),
    stepMs: envInt('AUTH_DELAY_STEP_MS', 250, 0, 5000),
    maxMs: envInt('AUTH_DELAY_MAX_MS', 2000, 0, 10000),
    accountSoftLimit: envInt('AUTH_ACCOUNT_SOFT_LIMIT', ACCOUNT_SOFT_LIMIT, 1, 100000)
  };
}

/**
 * The bounded delay for one sign-in, from the two counters. Pure, so the policy
 * is testable without a database: nothing below the threshold, one step per
 * failure above it, one extra step once the account-wide counter crosses its
 * (high) limit, and never more than `maxMs`.
 */
export function loginDelayMs(
  sourceFailures: number,
  accountFailures: number,
  policy: LoginDelayPolicy = loginDelayPolicy()
): number {
  if (policy.maxMs <= 0 || policy.stepMs <= 0) return 0;
  const source = Number.isFinite(sourceFailures) ? Math.max(0, Math.trunc(sourceFailures)) : 0;
  const account = Number.isFinite(accountFailures) ? Math.max(0, Math.trunc(accountFailures)) : 0;
  let steps = source >= policy.after ? source - policy.after + 1 : 0;
  if (account >= policy.accountSoftLimit) steps += 1;
  return Math.min(policy.maxMs, steps * policy.stepMs);
}

/** Sleeps without blocking the event loop. */
export function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export function createAccountFailureCounter(dataSource: DataSource): DbRateLimiter {
  // Only `charge`/`count` are ever called on this instance; `hit` is not a
  // refusal path here, so the limit is irrelevant and set out of reach.
  return new DbRateLimiter(dataSource, Number.MAX_SAFE_INTEGER, AUTH_WINDOW_MS);
}

/**
 * Address-wide budget for *failed* sign-ins.
 *
 * The windows above are keyed on the identifier the request claims
 * (`ip:email`, `ip:national-code`), so an attacker who changes the email or the
 * national code on every attempt never fills one and a single host can make
 * unlimited guesses. This bucket is keyed on the address alone, which no
 * request body can influence, and it is charged only after a credential check
 * failed — so it caps the volume from one host without throttling a classroom
 * that signs in successfully behind one NAT address.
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
