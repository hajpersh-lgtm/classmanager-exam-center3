import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { config } from '../../config';
import { GameContentToken } from '../../database/entities';

export interface TokenCleanupOutcome {
  /** A previous run was still in flight, so this run did nothing. */
  skipped: boolean;
  /** Rows removed by this run. */
  deleted: number;
  /** The database call failed; it is logged, never thrown at the caller. */
  failed: boolean;
}

/**
 * Housekeeping for `game_content_tokens`.
 *
 * Those rows are short-lived capabilities for the sandboxed HTML5 player
 * (30 minutes by default) and nothing used to remove them, so the table grew
 * for the lifetime of a deployment. This job deletes only rows whose
 * `expires_at` is in the past — active tokens, packages and package files are
 * never touched.
 *
 * It runs in-process on a timer (no scheduler dependency): once at startup and
 * then every `GAME_CONTENT_TOKEN_CLEANUP_MINUTES` minutes (default 15, `0`
 * disables it). A run that is still in flight turns the next tick into a no-op,
 * so two cleanups never overlap, and a database error is logged instead of
 * crashing the API.
 */
@Injectable()
export class GameContentTokenCleanup implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(GameContentTokenCleanup.name);
  private readonly intervalMs = config.gameContentTokenCleanupMinutes * 60 * 1000;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(@InjectRepository(GameContentToken) private readonly tokens: Repository<GameContentToken>) {}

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

  /** Deletes tokens whose expiry has passed. Never throws. */
  async runOnce(now: Date = new Date()): Promise<TokenCleanupOutcome> {
    if (this.running) return { skipped: true, deleted: 0, failed: false };
    this.running = true;
    try {
      const result = await this.tokens.delete({ expiresAt: LessThan(now) });
      const deleted = result.affected || 0;
      if (deleted) this.logger.log(`Removed ${deleted} expired game content token(s).`);
      return { skipped: false, deleted, failed: false };
    } catch (error) {
      this.logger.warn(`Expired game content token cleanup failed: ${(error as Error).message}`);
      return { skipped: false, deleted: 0, failed: true };
    } finally {
      this.running = false;
    }
  }
}
