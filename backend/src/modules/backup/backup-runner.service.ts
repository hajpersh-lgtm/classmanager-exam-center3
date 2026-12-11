import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { config } from '../../config';
import { BackupExecutor } from './backup.executor';
import { BackupRestoreService } from './backup-restore.service';
import { BackupService } from './backup.service';

/** A job whose heartbeat is older than this is treated as interrupted. */
export const STALE_JOB_MS = 2 * 60 * 1000;
const TICK_MS = 60_000;
const HEARTBEAT_MS = 15_000;

/**
 * In-process queue for backup, verification and restore work.
 *
 * Operations are rows, not promises: the API answers immediately, the status
 * survives a restart, and a second request cannot start a second dump because
 * the partial unique indexes reject it. On boot, jobs whose heartbeat stopped
 * are reconciled — a backup becomes `failed`, and a restore becomes `completed`
 * only if its cutover marker committed, otherwise `rolled_back` (PostgreSQL has
 * already rolled its transaction back, so the previous state is intact).
 *
 * One process owns the queue (the shipped cPanel/Passenger and Docker layouts
 * both run a single API instance). The heartbeat threshold is what prevents a
 * second instance from declaring a live job dead.
 */
@Injectable()
export class BackupRunner implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BackupRunner.name);
  private timer: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly backups: BackupService,
    private readonly executor: BackupExecutor,
    private readonly restores: BackupRestoreService
  ) {}

  onApplicationBootstrap() {
    void this.bootstrap();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async bootstrap() {
    try {
      await this.recoverInterrupted();
      await this.backups.prune(null).catch(() => undefined);
    } catch (error) {
      this.logger.warn(`Backup startup reconciliation failed: ${(error as Error).message}`);
    }
    void this.kick();
    if (!config.backupSchedulerEnabled) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
  }

  /** Starts processing queued work; safe to call on every request. */
  kick(): void {
    if (this.processing) return;
    this.processing = true;
    void (async () => {
      try {
        while (await this.processNext()) {
          /* keep draining */
        }
      } catch (error) {
        this.logger.warn(`Backup queue stopped: ${(error as Error).message}`);
      } finally {
        this.processing = false;
      }
    })();
  }

  private async tick() {
    try {
      await this.recoverInterrupted();
      await this.maybeSchedule();
    } catch (error) {
      this.logger.warn(`Backup scheduler tick failed: ${(error as Error).message}`);
    }
  }

  /**
   * Reconciles work whose owner stopped. A restore that reached its cutover
   * marker is completed; one that did not is reported rolled back, because the
   * transaction never committed.
   */
  async recoverInterrupted(): Promise<void> {
    const [backups] = await this.dataSource.query(
      `UPDATE backup_records
          SET status = 'failed', stage = 'interrupted', progress = 100,
              error_code = 'INTERRUPTED',
              error_message = 'عملیات پشتیبان‌گیری پیش از پایان متوقف شد؛ فایل ناقص به‌عنوان نقطهٔ بازیابی ارائه نمی‌شود.',
              completed_at = now(), heartbeat_at = now()
        WHERE status = 'running'
          AND (heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')
        RETURNING id`
    );
    const [verifications] = await this.dataSource.query(
      `UPDATE backup_records
          SET status = CASE WHEN verified_at IS NOT NULL THEN 'completed' ELSE 'corrupted' END,
              stage = 'interrupted', progress = 100, verify_requested_at = NULL, heartbeat_at = now()
        WHERE status = 'verifying'
          AND (heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')
        RETURNING id`
    );
    const [restores] = await this.dataSource.query(
      `UPDATE backup_restore_jobs
          SET status = CASE WHEN cutover_committed_at IS NOT NULL THEN 'completed' ELSE 'rolled_back' END,
              stage = 'interrupted', progress = 100, completed_at = now(), heartbeat_at = now(),
              error_code = CASE WHEN cutover_committed_at IS NOT NULL THEN '' ELSE 'INTERRUPTED' END,
              error_message = CASE WHEN cutover_committed_at IS NOT NULL THEN '' ELSE 'عملیات بازیابی پیش از تعویض متوقف شد؛ پایگاه داده تغییر نکرد.' END
        WHERE status IN ('running', 'validating')
          AND (heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')
        RETURNING id`
    );
    const total = backups.length + verifications.length + restores.length;
    if (total) this.logger.log(`Reconciled ${total} interrupted backup operation(s).`);
  }

  private async processNext(): Promise<boolean> {
    const [restore] = await this.dataSource.query(
      `UPDATE backup_restore_jobs
          SET status = 'running', stage = 'verifying', progress = 5, started_at = now(), heartbeat_at = now()
        WHERE id = (
          SELECT id FROM backup_restore_jobs
           WHERE status = 'queued'
           ORDER BY created_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id`
    );
    if (restore.length) {
      await this.withHeartbeat('backup_restore_jobs', restore[0].id, () => this.restores.execute(restore[0].id));
      return true;
    }

    const [queued] = await this.dataSource.query(
      `UPDATE backup_records
          SET status = 'running', stage = 'snapshot', progress = 1, started_at = now(), heartbeat_at = now()
        WHERE id = (
          SELECT id FROM backup_records
           WHERE status = 'queued' AND deleted_at IS NULL
           ORDER BY created_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id`
    );
    if (queued.length) {
      await this.withHeartbeat('backup_records', queued[0].id, () => this.executor.executeBackup(queued[0].id));
      return true;
    }

    const [verifying] = await this.dataSource.query(
      `UPDATE backup_records
          SET status = 'verifying', stage = 'verifying', progress = 10,
              verify_requested_at = NULL, heartbeat_at = now()
        WHERE id = (
          SELECT id FROM backup_records
           WHERE status IN ('completed', 'corrupted')
             AND verify_requested_at IS NOT NULL
             AND deleted_at IS NULL
           ORDER BY verify_requested_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id`
    );
    if (verifying.length) {
      await this.withHeartbeat('backup_records', verifying[0].id, () => this.executor.executeVerify(verifying[0].id));
      return true;
    }
    return false;
  }

  private async withHeartbeat(table: 'backup_records' | 'backup_restore_jobs', id: string, run: () => Promise<void>) {
    const heartbeat = setInterval(() => {
      void this.dataSource
        .query(`UPDATE ${table} SET heartbeat_at = now() WHERE id = $1`, [id])
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
      await run();
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async maybeSchedule() {
    const settings = await this.backups.settings();
    if (!settings.scheduleEnabled) return;
    const last = settings.lastScheduledAt ? settings.lastScheduledAt.getTime() : 0;
    if (Date.now() - last < settings.scheduleIntervalHours * 3600_000) return;
    const active = await this.dataSource.query(
      `SELECT id FROM backup_records WHERE status IN ('queued', 'running') AND deleted_at IS NULL
       UNION ALL SELECT id FROM backup_restore_jobs WHERE status IN ('queued', 'running', 'validating') LIMIT 1`
    );
    if (active.length) return;
    try {
      await this.backups.create(null, 'scheduled');
      await this.dataSource.query(`UPDATE backup_settings SET last_scheduled_at = now() WHERE id = 'default'`);
      this.kick();
    } catch (error) {
      // A failed scheduled run must not delete an existing recovery point; the
      // failure is visible on the next list load and in the audit log.
      this.logger.warn(`Scheduled backup was not started: ${(error as Error).message}`);
    }
  }
}
