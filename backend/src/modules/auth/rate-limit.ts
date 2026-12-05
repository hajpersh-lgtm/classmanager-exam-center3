import { errors } from '../../common/errors';

type Bucket = { count: number; resetAt: number };

/**
 * Fixed-window limiter for authentication endpoints. Process-local by design:
 * a single API instance protects itself, and a shared store can replace it when
 * the app runs behind more than one instance.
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

export const loginLimiter = new RateLimiter(10, 15 * 60 * 1000);

/** The one-time super-admin bootstrap is a high-value target; keep it tight. */
export const bootstrapLimiter = new RateLimiter(10, 15 * 60 * 1000);

/** Per-teacher AI request burst guard, in addition to the daily quota. */
export const aiLimiter = new RateLimiter(30, 60 * 1000);
