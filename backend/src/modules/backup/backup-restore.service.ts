import fs from 'node:fs';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource, QueryRunner } from 'typeorm';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { BackupRecord } from '../../database/entities';
import { BackupExecutor } from './backup.executor';
import { BackupService, sanitizeBackupFailure } from './backup.service';
import { applyArchive, currentSchemaVersion, verifyArchive } from './backup.snapshot';
import {
  dropStagingSchema,
  executeForwardRestore,
  planForwardRestore,
  stagingSchemaName
} from './backup-restore-forward';
import { sha256File } from './backup.crypto';

const RESTORE_ACTIVE = "('queued', 'running', 'validating')";
const MIN_REASON_LENGTH = 10;

export interface RestoreInput {
  reason: string;
  target: string;
  confirmProduction?: boolean;
  confirmationText?: string;
}

/**
 * Safe restore pipeline.
 *
 * There is no separate staging database on cPanel, so the safe equivalent is a
 * single PostgreSQL transaction: the replacement rows are written into the same
 * schema but are invisible to every other session until the commit. Validation
 * runs inside that transaction, and the commit is the atomic cutover. A failed
 * validation, a crash or a lost connection leaves PostgreSQL to roll the whole
 * transaction back, and a verified safety backup of the previous state was
 * taken and checked before the transaction opened.
 *
 * Limitation, documented for operators: writes are blocked while the cutover
 * transaction holds its locks, so a restore belongs in a maintenance window.
 * The cutover is atomic for the one PostgreSQL database; the application has no
 * external object store to keep in step.
 */
@Injectable()
export class BackupRestoreService {
  private readonly logger = new Logger(BackupRestoreService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly backups: BackupService,
    private readonly executor: BackupExecutor,
    private readonly audit: AuditService
  ) {}

  async preflight(id: string) {
    const record = await this.backups.getRecord(id);
    const currentSchema = await currentSchemaVersion(this.dataSource);
    const plan = planForwardRestore(record.schemaVersion, currentSchema);
    const blockers: string[] = [];
    const warnings: string[] = [];

    if (record.status !== 'completed' || !record.verifiedAt) {
      blockers.push('این پشتیبان کامل یا تأییدشده نیست و نقطهٔ بازیابی معتبری محسوب نمی‌شود.');
    }
    if (!plan.supported) blockers.push(plan.message);
    if (record.appVersion !== config.version) {
      warnings.push(`نسخهٔ برنامه هنگام تهیهٔ پشتیبان ${record.appVersion} بوده و نسخهٔ فعلی ${config.version} است.`);
    }
    if (plan.supported && plan.mode === 'forward') {
      warnings.push(
        `این پشتیبان از شِمای ${plan.from} است؛ پیش از تعویض، ${plan.steps.length} مهاجرت روی یک نسخهٔ موقت اجرا و اعتبارسنجی می‌شود. این کار زمان بیشتری از بازیابی هم‌نسخه می‌برد.`
      );
    }
    const filePath = this.backups.resolveArchivePath(record.fileName);
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) blockers.push('فایل رمزنگاری‌شدهٔ این پشتیبان روی سرور موجود نیست.');
    if (!config.backupEncryptionKey) {
      blockers.push('کلید رمزنگاری پشتیبان روی سرور تنظیم نشده است.');
    }
    warnings.push('پس از بازیابی، همهٔ نشست‌های کاربران بسته می‌شود و ورود دوباره لازم است.');
    warnings.push('کلیدهای NATIONAL_CODE_HMAC_KEY و NATIONAL_CODE_ENC_KEY باید همان مقادیر زمان تهیهٔ پشتیبان باشند.');
    warnings.push('در طول تعویض، نوشتن روی پایگاه داده موقتاً قفل می‌شود؛ بازیابی را در بازهٔ کم‌ترافیک اجرا کنید.');

    return {
      backup: this.backups.toPublic(record),
      environment: config.nodeEnv,
      appVersion: config.version,
      schemaVersion: currentSchema,
      backupSchemaVersion: record.schemaVersion,
      restoreMode: plan.mode,
      forwardMigrations: plan.steps.map((step) => step.name),
      planCode: plan.code,
      compatible: blockers.length === 0,
      blockers,
      warnings,
      requiresProductionConfirmation: config.secureDeployment,
      confirmationText: config.secureDeployment ? 'RESTORE' : '',
      safetyBackupRequired: true,
      cutover: 'transactional',
      exclusions: (record.manifest as any)?.excluded || []
    };
  }

  async start(
    actorUserId: string,
    actorSessionId: string | null,
    id: string,
    input: RestoreInput
  ) {
    const reason = String(input.reason || '').trim();
    if (reason.length < MIN_REASON_LENGTH) {
      throw errors.validation(`دلیل بازیابی را بنویسید (حداقل ${MIN_REASON_LENGTH} نویسه).`);
    }
    const preflight = await this.preflight(id);
    if (!preflight.compatible) throw errors.conflict(preflight.blockers.join(' '));
    const target = String(input.target || '').trim();
    if (target !== config.nodeEnv) {
      throw errors.validation('محیط هدف را دقیقاً همان‌طور که نمایش داده شد تأیید کنید.');
    }
    if (config.secureDeployment) {
      if (input.confirmProduction !== true || String(input.confirmationText || '') !== 'RESTORE') {
        throw errors.validation('برای بازیابی در محیط تولید، تأیید جداگانه و عبارت RESTORE الزامی است.');
      }
    }
    const activeBackup = await this.dataSource.query(
      `SELECT id FROM backup_records WHERE status IN ('queued', 'running') AND deleted_at IS NULL LIMIT 1`
    );
    if (activeBackup.length) throw errors.conflict('تا پایان پشتیبان‌گیری جاری، بازیابی آغاز نمی‌شود.');
    const activeRestore = await this.dataSource.query(
      `SELECT id FROM backup_restore_jobs WHERE status IN ${RESTORE_ACTIVE} LIMIT 1`
    );
    if (activeRestore.length) throw errors.conflict('یک عملیات بازیابی دیگر در حال اجراست.');

    let rows;
    try {
      rows = await this.dataSource.query(
        `INSERT INTO backup_restore_jobs
           (backup_id, status, stage, progress, reason, actor_user_id, actor_session_id, target_environment)
         VALUES ($1, 'queued', 'queued', 0, $2, $3, $4, $5)
         RETURNING *`,
        [id, reason, actorUserId, actorSessionId, target]
      );
    } catch (error) {
      if ((error as any)?.code === '23505') throw errors.conflict('یک عملیات بازیابی دیگر در حال اجراست.');
      throw error;
    }
    const job = rows[0];
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.restore.requested',
      entity: 'backup_restore',
      entityId: job.id,
      metadata: { backupId: id, target, reasonLength: reason.length, safetyBackupRequired: true }
    });
    return this.backups.publicRestore(job);
  }

  async listJobs(query: Record<string, unknown>) {
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));
    const rows = await this.dataSource.query(
      `SELECT * FROM backup_restore_jobs ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return { items: (rows as any[]).map((row) => this.backups.publicRestore(row)) };
  }

  async getJob(id: string) {
    const rows = await this.dataSource.query(`SELECT * FROM backup_restore_jobs WHERE id = $1 LIMIT 1`, [id]);
    if (!rows.length) throw errors.notFound('عملیات بازیابی پیدا نشد.');
    return this.backups.publicRestore(rows[0]);
  }

  private async progress(id: string, progress: number, stage: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE backup_restore_jobs SET progress = $2, stage = $3, heartbeat_at = now() WHERE id = $1`,
      [id, Math.max(0, Math.min(100, progress)), stage]
    );
  }

  /**
   * Executes one queued restore. The caller has already moved the job to
   * `running`. Every failure before the cutover transaction rolls back to
   * `failed`; a failure inside it becomes `rolled_back`, because the database
   * has already restored the previous state.
   */
  async execute(jobId: string): Promise<void> {
    const rows = await this.dataSource.query(`SELECT * FROM backup_restore_jobs WHERE id = $1 LIMIT 1`, [jobId]);
    if (!rows.length) return;
    const job = rows[0];
    if (job.status !== 'running') return;
    const record = await this.backups.getRecord(job.backup_id);
    let queryRunner: QueryRunner | null = null;
    let committed = false;
    let cutoverStarted = false;
    /** Set once a forward restore has created its staging schema. */
    let staging: string | null = null;

    try {
      const key = this.backups.requireKey();

      await this.progress(job.id, 10, 'verifying');
      const filePath = this.backups.resolveArchivePath(record.fileName);
      const fileChecksum = await sha256File(filePath);
      if (fileChecksum !== record.fileChecksum) throw new Error('archive checksum mismatch');
      const verification = await verifyArchive(filePath, key, record.id);
      if (verification.plaintextChecksum !== record.plaintextChecksum) throw new Error('archive checksum mismatch');
      const currentSchema = await currentSchemaVersion(this.dataSource);
      // A backup from an older schema is brought forward by replaying this
      // repository's own migrations in a staging schema; a backup from a newer
      // schema is refused, because there is no downgrade path.
      const plan = planForwardRestore(verification.manifest.schemaVersion, currentSchema);
      if (!plan.supported) throw new Error(`schema version is not supported (${plan.code})`);
      this.logger.log(
        JSON.stringify({
          event: 'restore.validated',
          jobId: job.id,
          backupId: record.id,
          mode: plan.mode,
          fromSchema: plan.from,
          toSchema: plan.to,
          forwardMigrations: plan.steps.length,
          tables: verification.manifest.tables.length
        })
      );
      await this.audit.record({
        actorUserId: job.actor_user_id,
        action: 'admin.backup.restore.validated',
        entity: 'backup_restore',
        entityId: job.id,
        metadata: {
          backupId: record.id,
          schemaVersion: currentSchema,
          backupSchemaVersion: plan.from,
          restoreMode: plan.mode,
          forwardMigrations: plan.steps.length,
          tables: verification.manifest.tables.length
        }
      });

      // A verified recovery point of the current state before anything changes.
      await this.progress(job.id, 20, 'safety_backup');
      const safety = await this.executor.startSafetyBackup(job.actor_user_id);
      await this.dataSource.query(`UPDATE backup_restore_jobs SET safety_backup_id = $2 WHERE id = $1`, [job.id, safety.id]);

      // The initiating administrator's own session is the one thing preserved
      // across the cutover, so the operator can see the result. It is read from
      // the live table, not exported; every other session is discarded.
      const sessionRows = job.actor_session_id
        ? await this.dataSource.query(`SELECT * FROM refresh_sessions WHERE id = $1 LIMIT 1`, [job.actor_session_id])
        : [];

      queryRunner = this.dataSource.createQueryRunner();
      await queryRunner.connect();
      // READ COMMITTED on purpose: the job row is heart-beaten from another
      // connection while this transaction runs, and a REPEATABLE READ snapshot
      // would reject the cutover-marker update with a serialization error. The
      // data being replaced is discarded by TRUNCATE, so the backup archive —
      // already verified — is the consistency source, not this transaction's
      // view of the old rows.
      await queryRunner.startTransaction();
      cutoverStarted = true;
      await queryRunner.query(`SET LOCAL lock_timeout = '15s'`);
      // The forward path rebuilds a schema and replays migrations before it
      // touches the live rows, so it needs more headroom than a same-version
      // restore. Both are bounded; neither waits forever.
      await queryRunner.query(`SET LOCAL statement_timeout = '${plan.mode === 'forward' ? '30min' : '15min'}'`);
      // One restore at a time, even across API instances.
      await queryRunner.query(`SELECT pg_advisory_xact_lock(731198421)`);
      await this.progress(job.id, 35, 'staging');

      let applied;
      if (plan.mode === 'forward') {
        staging = stagingSchemaName(job.id);
        const forward = await executeForwardRestore(queryRunner, {
          schema: staging,
          filePath,
          key,
          backupId: record.id,
          manifest: verification.manifest,
          plan,
          onStage: (stage, progress) => this.progress(job.id, progress, stage)
        });
        applied = { counts: forward.counts, validation: forward.validation };
      } else {
        applied = await applyArchive(queryRunner, {
          filePath,
          key,
          backupId: record.id,
          manifest: verification.manifest,
          onProgress: (progress, stage) => this.progress(job.id, progress, stage)
        });
        applied.validation = { ...applied.validation, restoreMode: 'current' };
      }

      if (sessionRows.length && job.actor_user_id) {
        const stillPresent = await queryRunner.query(`SELECT 1 FROM users WHERE id = $1 LIMIT 1`, [job.actor_user_id]);
        if (stillPresent.length) {
          const columns = Object.keys(sessionRows[0]);
          const list = columns.map((column) => '"' + String(column).replace(/"/g, '""') + '"').join(', ');
          await queryRunner.query(
            `INSERT INTO refresh_sessions (${list})
             SELECT ${list} FROM json_populate_recordset(NULL::public.refresh_sessions, $1::json)`,
            [JSON.stringify(sessionRows)]
          );
        }
      }

      // The cutover marker is written in the same transaction as the data, so
      // its presence after a crash proves the commit really happened.
      await queryRunner.query(
        `UPDATE backup_restore_jobs
            SET stage = 'cutover', progress = 95, validation = $2::jsonb,
                heartbeat_at = now(), cutover_committed_at = now()
          WHERE id = $1`,
        [job.id, JSON.stringify(applied.validation)]
      );
      await queryRunner.commitTransaction();
      committed = true;

      // The staging schema became visible outside the transaction with the
      // commit, so it is removed here — before the job is reported complete —
      // and an operator never sees a finished restore with its workspace still
      // on disk. A failure to remove it is reported, never fatal.
      if (staging) {
        await this.cleanupStaging(job.id, staging, job.actor_user_id);
        staging = null;
      }

      // The cutover replaced audit_events with the backup's own history, so the
      // request event written before the cutover is gone. It is written again
      // after the commit, together with the completion event, so the restored
      // installation still carries the full record of this operation.
      //
      // Both events are written *before* the job is reported as completed: a job
      // an operator (or the API) can already see as completed must carry the
      // record of what it did, so nothing may observe the final status in the
      // window before its audit rows exist.
      await this.recordSafe(job.actor_user_id, {
        action: 'admin.backup.restore.requested',
        entityId: job.id,
        metadata: {
          backupId: record.id,
          target: job.target_environment,
          reasonLength: String(job.reason || '').length,
          replay: true
        }
      });
      await this.recordSafe(job.actor_user_id, {
        action: 'admin.backup.restore.completed',
        entityId: job.id,
        metadata: { backupId: record.id, safetyBackupId: safety.id, ...applied.validation }
      });
      await this.dataSource.query(
        `UPDATE backup_restore_jobs
            SET status = 'completed', stage = 'completed', progress = 100,
                completed_at = now(), heartbeat_at = now(), error_code = '', error_message = ''
          WHERE id = $1`,
        [job.id]
      );
      this.logger.log(
        JSON.stringify({
          event: 'restore.completed',
          jobId: job.id,
          backupId: record.id,
          mode: plan.mode,
          fromSchema: plan.from,
          toSchema: plan.to,
          rows: Number((applied.validation as any)?.rows || 0)
        })
      );
    } catch (error) {
      if (queryRunner && !committed) await queryRunner.rollbackTransaction().catch(() => undefined);
      const safe = sanitizeBackupFailure(error);
      this.logger.warn(
        JSON.stringify({
          event: 'restore.failed',
          jobId: job.id,
          backupId: record.id,
          code: safe.code,
          cutoverStarted
        })
      );
      const status = committed ? 'completed' : cutoverStarted ? 'rolled_back' : 'failed';
      // Same rule as the success path: the outcome is recorded before the job
      // reports it, so a terminal status is never observable without its event.
      await this.recordSafe(job.actor_user_id, {
        action: status === 'rolled_back' ? 'admin.backup.restore.rolled_back' : 'admin.backup.restore.failed',
        entityId: job.id,
        metadata: { backupId: record.id, code: safe.code, cutoverStarted }
      });
      await this.dataSource.query(
        `UPDATE backup_restore_jobs
            SET status = $2, stage = $2, progress = 100, completed_at = now(), heartbeat_at = now(),
                error_code = $3, error_message = $4
          WHERE id = $1`,
        [job.id, status, safe.code, safe.message]
      );
    } finally {
      if (queryRunner) await queryRunner.release().catch(() => undefined);
      // A rolled-back or failed restore never committed its staging schema, but
      // the drop is idempotent and still runs, so no path can leave one behind.
      // A process that dies in between leaves it to the runner's startup sweep,
      // which never touches a live restore's schema.
      if (staging) await this.cleanupStaging(job.id, staging, job.actor_user_id);
    }
  }

  /** Removes a restore's staging schema; a failure is reported, never fatal. */
  private async cleanupStaging(jobId: string, schema: string, actorUserId: string | null): Promise<void> {
    try {
      await dropStagingSchema(this.dataSource, schema);
    } catch (error) {
      this.logger.warn(
        JSON.stringify({ event: 'restore.cleanup_failed', jobId, mode: 'forward', reason: (error as Error).message })
      );
      await this.audit
        .record({
          actorUserId,
          action: 'admin.backup.restore.cleanup_failed',
          entity: 'backup_restore',
          entityId: jobId,
          metadata: { restoreMode: 'forward' }
        })
        .catch(() => undefined);
    }
  }

  /** Audit must not fail a completed restore, and a missing actor cannot be referenced. */
  private async recordSafe(
    actorUserId: string | null,
    input: { action: string; entityId: string; metadata: Record<string, unknown> }
  ): Promise<void> {
    let actor: string | null = actorUserId;
    if (actor) {
      const present = await this.dataSource.query(`SELECT 1 FROM users WHERE id = $1 LIMIT 1`, [actor]).catch(() => []);
      if (!present.length) actor = null;
    }
    await this.audit
      .record({ actorUserId: actor, action: input.action, entity: 'backup_restore', entityId: input.entityId, metadata: input.metadata })
      .catch(() => undefined);
  }
}
