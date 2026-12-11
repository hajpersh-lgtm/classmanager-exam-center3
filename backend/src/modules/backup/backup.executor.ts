import fs from 'node:fs';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { config } from '../../config';
import { AuditService } from '../audit/audit.service';
import { BackupRecord } from '../../database/entities';
import { BackupService, sanitizeBackupFailure } from './backup.service';
import { backupFileName, exportSnapshot, verifyArchive } from './backup.snapshot';
import { keyFingerprint, sha256File } from './backup.crypto';

/**
 * Runs one backup or verification to completion.
 *
 * Shared by the queue runner and by the restore pipeline, which must create and
 * verify a safety backup synchronously before it is allowed to replace anything.
 * A backup is never marked `completed` before its written archive has been
 * decrypted and every table checksum and row count has been recomputed.
 */
@Injectable()
export class BackupExecutor {
  private readonly logger = new Logger(BackupExecutor.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly backups: BackupService,
    private readonly audit: AuditService
  ) {}

  private async progress(id: string, progress: number, stage: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE backup_records SET progress = $2, stage = $3, heartbeat_at = now() WHERE id = $1`,
      [id, Math.max(0, Math.min(100, progress)), stage]
    );
  }

  private async fail(id: string, error: unknown): Promise<void> {
    const safe = sanitizeBackupFailure(error);
    this.logger.warn(`Backup ${id} failed with ${safe.code}`);
    await this.dataSource.query(
      `UPDATE backup_records
          SET status = 'failed', stage = 'failed', error_code = $2, error_message = $3,
              completed_at = now(), heartbeat_at = now(), progress = 100
        WHERE id = $1`,
      [id, safe.code, safe.message]
    );
  }

  /** Creates a safety snapshot row that is already running and executes it. */
  async startSafetyBackup(actorUserId: string | null): Promise<BackupRecord> {
    const key = this.backups.requireKey();
    const rows = await this.dataSource.query(
      `INSERT INTO backup_records
         (kind, trigger, status, stage, progress, created_by, app_version,
          format, format_version, encryption, key_id, started_at, heartbeat_at)
       VALUES ('safety', 'pre_restore', 'running', 'snapshot', 1, $1, $2,
               'xdars-backup', 1, 'aes-256-gcm', $3, now(), now())
       RETURNING *`,
      [actorUserId, config.version, keyFingerprint(key)]
    );
    const record = rows[0] as any;
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.created',
      entity: 'backup',
      entityId: record.id,
      metadata: { trigger: 'pre_restore', kind: 'safety' }
    });
    await this.executeBackup(record.id);
    const fresh = await this.backups.getRecord(record.id);
    if (fresh.status !== 'completed' || !fresh.verifiedAt) {
      throw new Error('the safety backup did not complete and verify');
    }
    return fresh;
  }

  async executeBackup(recordId: string): Promise<void> {
    const record = await this.backups.getRecord(recordId);
    let filePath = '';
    try {
      const key = this.backups.requireKey();
      const dir = await this.backups.ensureDir();
      const fileName = backupFileName(record.id);
      filePath = this.backups.resolveArchivePath(fileName);
      await this.progress(record.id, 2, 'snapshot');

      const result = await exportSnapshot(this.dataSource, {
        backupId: record.id,
        appVersion: config.version,
        filePath,
        key,
        onProgress: (progress, stage) => this.progress(record.id, progress, stage)
      });

      const counts: Record<string, number> = {};
      for (const table of result.manifest.tables) counts[table.name] = table.rows;
      await this.dataSource.query(
        `UPDATE backup_records
            SET file_name = $2, file_size = $3, file_checksum = $4, plaintext_checksum = $5,
                schema_version = $6, app_version = $7, engine = $8, engine_version = $9,
                manifest = $10::jsonb, table_counts = $11::jsonb,
                status = 'verifying', stage = 'verifying', progress = 92, heartbeat_at = now()
          WHERE id = $1`,
        [
          record.id,
          fileName,
          result.fileSize,
          result.fileChecksum,
          result.plaintextChecksum,
          result.manifest.schemaVersion,
          result.manifest.appVersion,
          result.manifest.engine,
          result.manifest.engineVersion,
          JSON.stringify(result.manifest),
          JSON.stringify(counts)
        ]
      );

      // Verification of the bytes just written. A failure here means the
      // archive is not a valid restore point and must not be offered as one.
      const verification = await verifyArchive(filePath, key, record.id);
      const fileChecksum = await sha256File(filePath);
      if (fileChecksum !== result.fileChecksum) throw new Error('archive checksum mismatch');
      if (verification.plaintextChecksum !== result.plaintextChecksum) throw new Error('archive checksum mismatch');

      await this.dataSource.query(
        `UPDATE backup_records
            SET status = 'completed', stage = 'completed', progress = 100,
                completed_at = now(), verified_at = now(), heartbeat_at = now(),
                error_code = '', error_message = ''
          WHERE id = $1`,
        [record.id]
      );
      await this.audit.record({
        actorUserId: record.createdBy,
        action: 'admin.backup.completed',
        entity: 'backup',
        entityId: record.id,
        metadata: {
          trigger: record.trigger,
          kind: record.kind,
          sizeBytes: result.fileSize,
          schemaVersion: result.manifest.schemaVersion,
          tables: result.manifest.tables.length,
          rows: result.manifest.totalRows,
          assets: result.manifest.assets.length
        }
      });
      if (record.trigger !== 'pre_restore') await this.backups.prune(record.createdBy).catch(() => undefined);
    } catch (error) {
      if (filePath) await fs.promises.rm(filePath, { force: true }).catch(() => undefined);
      await this.fail(record.id, error);
      await this.audit
        .record({
          actorUserId: record.createdBy,
          action: 'admin.backup.failed',
          entity: 'backup',
          entityId: record.id,
          metadata: { trigger: record.trigger }
        })
        .catch(() => undefined);
    }
  }

  /** Re-verifies an existing archive and moves it between completed/corrupted. */
  async executeVerify(recordId: string): Promise<void> {
    const record = await this.backups.getRecord(recordId);
    try {
      const key = this.backups.requireKey();
      const filePath = this.backups.resolveArchivePath(record.fileName);
      const stat = await fs.promises.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) throw new Error('archive is missing');
      const fileChecksum = await sha256File(filePath);
      if (record.fileChecksum && fileChecksum !== record.fileChecksum) throw new Error('archive checksum mismatch');
      const verification = await verifyArchive(filePath, key, record.id);
      if (record.plaintextChecksum && verification.plaintextChecksum !== record.plaintextChecksum) {
        throw new Error('archive checksum mismatch');
      }
      if (record.schemaVersion && verification.manifest.schemaVersion !== record.schemaVersion) {
        throw new Error('manifest schema does not match');
      }
      await this.dataSource.query(
        `UPDATE backup_records
            SET status = 'completed', stage = 'completed', progress = 100, verified_at = now(),
                heartbeat_at = now(), error_code = '', error_message = ''
          WHERE id = $1`,
        [record.id]
      );
      await this.audit.record({
        actorUserId: null,
        action: 'admin.backup.verified',
        entity: 'backup',
        entityId: record.id,
        metadata: { tables: verification.manifest.tables.length, rows: verification.manifest.totalRows }
      });
    } catch (error) {
      const safe = sanitizeBackupFailure(error);
      this.logger.warn(`Verification of backup ${record.id} failed with ${safe.code}`);
      await this.dataSource.query(
        `UPDATE backup_records
            SET status = 'corrupted', stage = 'verification-failed', progress = 100,
                verified_at = NULL, error_code = $2, error_message = $3, heartbeat_at = now()
          WHERE id = $1`,
        [record.id, safe.code, safe.message]
      );
      await this.audit
        .record({
          actorUserId: null,
          action: 'admin.backup.corrupted',
          entity: 'backup',
          entityId: record.id,
          metadata: { code: safe.code }
        })
        .catch(() => undefined);
    }
  }
}
