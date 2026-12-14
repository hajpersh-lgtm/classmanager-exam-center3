import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { config } from '../../config';
import { BackupExecutor } from './backup.executor';
import { BackupRestoreService } from './backup-restore.service';
import { BackupService } from './backup.service';
import { abandonedStagingSchemas, dropStagingSchema } from './backup-restore-forward';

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
    // A restore that committed its cutover replaced the whole database — and
    // with it `audit_events`, so the request and completion events this
    // operation wrote before the cutover are gone. If the process died between
    // the commit and the moment it closed the job, the job is reported
    // completed with no record of what it did. The events are re-written here,
    // in the transaction that closes the job, and only when they are missing:
    // a second reconciliation (a restart, another tick, a crash before commit)
    // adds nothing, and a crash rolls the replay and the status back together.
    const [restores] = await this.dataSource.transaction(async (manager) => {
      const committed: Array<{ id: string; backup_id: string; actor_user_id: string | null }> = await manager.query(
        `SELECT id, backup_id, actor_user_id
           FROM backup_restore_jobs
          WHERE status IN ('running', 'validating')
            AND cutover_committed_at IS NOT NULL
            AND (heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')
          ORDER BY created_at
            FOR UPDATE`
      );
      for (const job of committed) {
        // One savepoint per job: a replay that cannot be written (an old backup
        // whose audit table has another shape, say) must not abort the
        // reconciliation and leave the job stuck as running — that would block
        // every later restore through the one-active-restore index.
        await manager.query('SAVEPOINT restore_audit');
        try {
          await this.replayRestoreAudit(manager, job);
          await manager.query('RELEASE SAVEPOINT restore_audit');
        } catch (error) {
          await manager.query('ROLLBACK TO SAVEPOINT restore_audit');
          this.logger.warn(`Restore ${job.id} audit replay skipped: ${(error as Error).message}`);
        }
      }
      return manager.query(
        `UPDATE backup_restore_jobs
            SET status = CASE WHEN cutover_committed_at IS NOT NULL THEN 'completed' ELSE 'rolled_back' END,
                stage = 'interrupted', progress = 100, completed_at = now(), heartbeat_at = now(),
                error_code = CASE WHEN cutover_committed_at IS NOT NULL THEN '' ELSE 'INTERRUPTED' END,
                error_message = CASE WHEN cutover_committed_at IS NOT NULL THEN '' ELSE 'عملیات بازیابی پیش از تعویض متوقف شد؛ پایگاه داده تغییر نکرد.' END
          WHERE status IN ('running', 'validating')
            AND (heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')
          RETURNING id`
      );
    });
    const total = backups.length + verifications.length + restores.length;
    if (total) this.logger.log(`Reconciled ${total} interrupted backup operation(s).`);
    await this.dropAbandonedStaging();
  }

  /**
   * Removes staging schemas a restore committed but never cleaned up (a crash
   * between the cutover and the drop). Only this module's own
   * `cmec_restore_<hex>` names are considered, and a schema belonging to a
   * restore that is still in flight is never dropped.
   */
  private async dropAbandonedStaging(): Promise<void> {
    try {
      const abandoned = await abandonedStagingSchemas(this.dataSource);
      let dropped = 0;
      for (const schema of abandoned) {
        if (await dropStagingSchema(this.dataSource, schema)) dropped += 1;
      }
      if (dropped) this.logger.log(`Removed ${dropped} abandoned restore staging schema(s).`);
    } catch (error) {
      this.logger.warn(`Restore staging cleanup failed: ${(error as Error).message}`);
    }
  }

  /**
   * Records a restored installation's own restore operation after the fact.
   *
   * The cutover replaced `audit_events`, so nothing this operation wrote before
   * it survives; both events are written again here, with the same actions the
   * normal path uses and a `recovered` marker, and only when the job has no such
   * event yet. That check is what makes a repeated reconciliation idempotent.
   */
  private async replayRestoreAudit(
    manager: EntityManager,
    job: { id: string; backup_id: string; actor_user_id: string | null }
  ): Promise<void> {
    const existing: Array<{ action: string }> = await manager.query(
      `SELECT action FROM audit_events
        WHERE entity_id = $1
          AND action IN ('admin.backup.restore.requested', 'admin.backup.restore.completed')`,
      [job.id]
    );
    const recorded = new Set(existing.map((row) => row.action));
    const missing = [
      { action: 'admin.backup.restore.requested', metadata: { backupId: job.backup_id, replay: true, recovered: true } },
      { action: 'admin.backup.restore.completed', metadata: { backupId: job.backup_id, recovered: true } }
    ].filter((event) => !recorded.has(event.action));
    if (!missing.length) return;
    // The restored database may not contain the operator who started the job.
    let actor = job.actor_user_id || null;
    if (actor) {
      const present = await manager.query(`SELECT 1 FROM users WHERE id = $1 LIMIT 1`, [actor]);
      if (!present.length) actor = null;
    }
    for (const event of missing) {
      await manager.query(
        `INSERT INTO audit_events (actor_user_id, action, entity, entity_id, metadata, ip)
         VALUES ($1, $2, 'backup_restore', $3, $4::jsonb, '')`,
        [actor, event.action, job.id, JSON.stringify(event.metadata)]
      );
    }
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
