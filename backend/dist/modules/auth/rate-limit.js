"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.loginLimiter = exports.RateLimiter = void 0;
const errors_1 = require("../../common/errors");
/**
 * Fixed-window limiter for authentication endpoints. Process-local by design:
 * a single API instance protects itself, and a shared store can replace it when
 * the app runs behind more than one instance.
 */
class RateLimiter {
    limit;
    windowMs;
    buckets = new Map();
    constructor(limit, windowMs) {
        this.limit = limit;
        this.windowMs = windowMs;
    }
    hit(key) {
        const now = Date.now();
        const bucket = this.buckets.get(key);
        if (!bucket || bucket.resetAt <= now) {
            this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
            if (this.buckets.size > 5000)
                this.sweep(now);
            return;
        }
        bucket.count += 1;
        if (bucket.count > this.limit)
            throw errors_1.errors.rateLimited();
    }
    reset(key) {
        this.buckets.delete(key);
    }
    sweep(now) {
        for (const [key, bucket] of this.buckets) {
            if (bucket.resetAt <= now)
                this.buckets.delete(key);
        }
    }
}
exports.RateLimiter = RateLimiter;
exports.loginLimiter = new RateLimiter(10, 15 * 60 * 1000);
