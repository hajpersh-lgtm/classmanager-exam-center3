import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { config } from '../../config';
import { AuthEventsService } from './auth-events.service';

export interface RetentionOutcome {
  /** A previous run was still in flight, so this tick did nothing. */
  skipped: boolean;
  deleted: number;
  failed: boolean;
}

/**
 * Periodic retention for `auth_events`.
 *
 * The log is kept for a bounded window (`AUTH_EVENT_RETENTION_DAYS`, 90 days by
 * default) and then pruned. Without a job the table would grow for the lifetime
 * of the deployment; without a bound, "security history" would slowly become a
 * permanent archive nobody asked for.
 *
 * The job runs in-process on a timer (no scheduler dependency): once at
 * startup and then every `AUTH_EVENT_CLEANUP_MINUTES` minutes (default 60, `0`
 * disables it). A run that is still in flight turns the next tick into a
 * no-op, a database error is logged instead of crashing the API, and the purge
 * itself deletes in bounded batches so it never holds a long lock.
 */
@Injectable()
export class AuthEventRetention implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuthEventRetention.name);
  private readonly intervalMs = config.authEventCleanupMinutes * 60 * 1000;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly events: AuthEventsService) {}

  onApplicationBootstrap() {
    void this.runOnce();
    if (!this.intervalMs) return;
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    // Housekeeping must never keep the process (or a test run) alive.
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Prunes rows older than the retention window. Never throws: the callers are
   * timer ticks that discard the promise, and Node's default unhandled-rejection
   * policy would end the process on a single failed purge.
   */
  async runOnce(now: Date = new Date()): Promise<RetentionOutcome> {
    if (this.running) return { skipped: true, deleted: 0, failed: false };
    this.running = true;
    try {
      const outcome = await this.events.purgeExpired(now, config.authEventRetentionDays);
      if (outcome.deleted > 0) {
        this.logger.log(
          `Removed ${outcome.deleted} auth event(s) older than ${config.authEventRetentionDays} day(s).`
        );
      }
      return { skipped: false, ...outcome };
    } catch (error) {
      this.logger.warn(`Auth event retention failed: ${(error as Error).message}`);
      return { skipped: false, deleted: 0, failed: true };
    } finally {
      this.running = false;
    }
  }
}
