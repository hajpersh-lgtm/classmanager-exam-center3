import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { backupKeyProblem, config } from '../../config';
import { errors, ApiError } from '../../common/errors';
import { pageResult, parsePagination, type PageResult } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { BackupRecord, BackupSetting } from '../../database/entities';
import { backupFileName, currentSchemaVersion } from './backup.snapshot';
import { BACKUP_ENCRYPTION, BACKUP_FORMAT, BACKUP_FORMAT_VERSION, keyFingerprint } from './backup.crypto';

export const BACKUP_DOWNLOAD_TTL_SECONDS = 5 * 60;
export const BACKUP_STATUSES = ['queued', 'running', 'completed', 'failed', 'verifying', 'corrupted'] as const;
export const RESTORE_STATUSES = ['queued', 'running', 'validating', 'completed', 'failed', 'rolled_back'] as const;
const ACTIVE_BACKUP_STATUSES = "('queued', 'running')";
const ACTIVE_RESTORE_STATUSES = "('queued', 'running', 'validating')";

export interface BackupSettingsView {
  retentionDays: number;
  keepMinimum: number;
  scheduleEnabled: boolean;
  scheduleIntervalHours: number;
  lastScheduledAt: string | null;
  updatedAt: string | null;
}

export interface BackupPublic {
  id: string;
  kind: string;
  trigger: string;
  status: string;
  stage: string;
  progress: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  verifiedAt: string | null;
  expiresAt: string | null;
  sizeBytes: number;
  schemaVersion: number;
  appVersion: string;
  engine: string;
  engineVersion: string;
  format: string;
  formatVersion: number;
  encryption: { algorithm: string; keyId: string };
  verified: boolean;
  downloadCount: number;
  tableCounts: Record<string, number>;
  manifest: Record<string, unknown>;
  error: { code: string; message: string } | null;
}

/**
 * Maps an internal failure to a stable code and a Persian message that is safe
 * to show and to store. The raw exception can name a path, a key or a database
 * object, so it is never persisted or returned.
 */
export function sanitizeBackupFailure(error: unknown): { code: string; message: string } {
  const message = String((error as any)?.message || '');
  if (/BACKUP_ENCRYPTION_KEY/.test(message)) {
    return { code: 'KEY_UNAVAILABLE', message: 'کلید رمزنگاری پشتیبان در دسترس نیست؛ تا تنظیم آن، پشتیبان‌گیری و بررسی ممکن نیست.' };
  }
  if (/forward migration .* failed|schema replay failed/i.test(message)) {
    return { code: 'MIGRATION_FAILED', message: 'اجرای مهاجرت روی نسخهٔ موقت ناموفق بود؛ بازیابی متوقف شد و پایگاه داده بدون تغییر ماند.' };
  }
  if (/breaks tenant boundaries/i.test(message)) {
    return { code: 'TENANT_MISMATCH', message: 'دادهٔ بازیابی‌شده مرز کارگاه‌ها یا مالکیت را نقض می‌کند؛ بازیابی انجام نشد و پایگاه داده تغییر نکرد.' };
  }
  if (/emptied tables that held data/i.test(message)) {
    return { code: 'VALIDATION_FAILED', message: 'مهاجرت روی دادهٔ بازیابی‌شده جدولی را خالی کرد؛ بازیابی انجام نشد.' };
  }
  if (/checksum mismatch|authentication|auth tag|tag/i.test(message)) {
    return { code: 'CHECKSUM_MISMATCH', message: 'مهر صحت فایل با محتوای آن نمی‌خواند؛ فایل تغییر کرده یا آسیب دیده است.' };
  }
  if (/truncated|incomplete|malformed|oversized|unknown record|no header|format is not supported/i.test(message)) {
    return { code: 'ARCHIVE_CORRUPT', message: 'فایل پشتیبان ناقص یا خراب است و قابل بازیابی نیست.' };
  }
  if (/schema|unknown table|does not contain|different backup|not supported/i.test(message)) {
    return { code: 'INCOMPATIBLE', message: 'این پشتیبان با نسخهٔ فعلی برنامه یا پایگاه داده سازگار نیست.' };
  }
  if (/broken file references|not restored completely|does not match the manifest/i.test(message)) {
    return { code: 'VALIDATION_FAILED', message: 'اعتبارسنجی دادهٔ بازیابی‌شده ناموفق بود؛ تغییرات بازگردانی شد.' };
  }
  if (/ENOSPC|no space/i.test(message)) {
    return { code: 'STORAGE_FULL', message: 'فضای ذخیره‌سازی برای تکمیل عملیات کافی نیست.' };
  }
  if (/EACCES|EPERM|permission/i.test(message)) {
    return { code: 'STORAGE_DENIED', message: 'دسترسی نوشتن در مسیر پشتیبان‌ها ممکن نشد.' };
  }
  if (/ENOTDIR|EROFS|ENOENT|not usable|not a directory/i.test(message)) {
    return { code: 'STORAGE_UNAVAILABLE', message: 'مسیر ذخیره‌سازی پشتیبان‌ها در دسترس نیست؛ مسیر و ولوم ذخیره‌سازی را بررسی کنید.' };
  }
  return { code: 'BACKUP_FAILED', message: 'عملیات پشتیبان‌گیری کامل نشد. جزئیات فنی برای جلوگیری از افشای اطلاعات ثبت نمی‌شود.' };
}

@Injectable()
export class BackupService {
  private readonly logger = new Logger(BackupService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  /** The encryption key or a clear, non-leaking configuration error. */
  requireKey(): Buffer {
    const key = config.backupEncryptionKey;
    if (!key) {
      const problem = backupKeyProblem(process.env.BACKUP_ENCRYPTION_KEY);
      this.logger.warn(`Backup key unavailable: ${problem}`);
      throw new ApiError(
        'BACKUP_KEY_UNAVAILABLE',
        'کلید رمزنگاری پشتیبان روی سرور تنظیم نشده است؛ پشتیبان‌گیری و بررسی تا تنظیم BACKUP_ENCRYPTION_KEY غیرفعال است.',
        503
      );
    }
    return key;
  }

  backupDir(): string {
    return config.backupDir;
  }

  /**
   * Creates the archive directory (mode 0700) and proves it is writable before
   * a snapshot starts. A missing directory is created — that is how a freshly
   * mounted volume or a new host path starts — but a path the process cannot
   * use is reported as a storage failure, so the record fails cleanly instead
   * of leaving a partial archive behind.
   */
  async ensureDir(): Promise<string> {
    const dir = this.backupDir();
    try {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const stat = await fs.promises.stat(dir);
      if (!stat.isDirectory()) throw Object.assign(new Error('backup path is not a directory'), { code: 'ENOTDIR' });
      await fs.promises.access(dir, fs.constants.W_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code || 'EACCES';
      this.logger.warn(`Backup directory ${dir} is not usable (${code})`);
      throw Object.assign(new Error(`backup directory is not usable (${code}): ${dir}`), { code });
    }
    return dir;
  }

  /** Resolves a stored file name and refuses anything outside the backup dir. */
  resolveArchivePath(fileName: string): string {
    const base = path.resolve(this.backupDir());
    const resolved = path.resolve(base, fileName);
    if (path.dirname(resolved) !== base || !/^backup-[0-9a-f-]{36}\.xdars$/.test(path.basename(resolved))) {
      throw errors.notFound('فایل این پشتیبان پیدا نشد.');
    }
    return resolved;
  }

  async getRecord(id: string): Promise<BackupRecord> {
    const rows = await this.dataSource.query(
      `SELECT * FROM backup_records WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [id]
    );
    if (!rows.length) throw errors.notFound('پشتیبان موردنظر پیدا نشد.');
    return this.mapRecord(rows[0]);
  }

  async settings(): Promise<BackupSetting> {
    const rows = await this.dataSource.query(`SELECT * FROM backup_settings WHERE id = 'default' LIMIT 1`);
    if (rows.length) return this.mapSettings(rows[0]);
    const inserted = await this.dataSource.query(
      `INSERT INTO backup_settings (id) VALUES ('default') ON CONFLICT (id) DO UPDATE SET updated_at = backup_settings.updated_at RETURNING *`
    );
    return this.mapSettings(inserted[0]);
  }

  async updateSettings(
    actorUserId: string,
    input: { retentionDays: number; keepMinimum: number; scheduleEnabled: boolean; scheduleIntervalHours: number }
  ): Promise<BackupSetting> {
    const [rows] = await this.dataSource.query(
      `UPDATE backup_settings
          SET retention_days = $2,
              keep_minimum = $3,
              schedule_enabled = $4,
              schedule_interval_hours = $5,
              updated_by = $1,
              updated_at = now()
        WHERE id = 'default'
        RETURNING *`,
      [actorUserId, input.retentionDays, input.keepMinimum, input.scheduleEnabled, input.scheduleIntervalHours]
    );
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.settings.updated',
      entity: 'backup_settings',
      entityId: 'default',
      metadata: {
        retentionDays: input.retentionDays,
        keepMinimum: input.keepMinimum,
        scheduleEnabled: input.scheduleEnabled,
        scheduleIntervalHours: input.scheduleIntervalHours
      }
    });
    return this.mapSettings(rows[0]);
  }

  async overview() {
    const settings = await this.settings();
    const key = config.backupEncryptionKey;
    const [aggregate] = await this.dataSource.query(`
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE status = 'completed' AND verified_at IS NOT NULL)::int AS verified,
        count(*) FILTER (WHERE status = 'failed')::int AS failed,
        count(*) FILTER (WHERE status = 'corrupted')::int AS corrupted,
        COALESCE(sum(file_size), 0)::bigint AS bytes
      FROM backup_records
      WHERE deleted_at IS NULL`);
    const latest = await this.dataSource.query(
      `SELECT * FROM backup_records
        WHERE deleted_at IS NULL AND status = 'completed' AND verified_at IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`
    );
    const active = await this.dataSource.query(
      `SELECT * FROM backup_records WHERE status IN ${ACTIVE_BACKUP_STATUSES} AND deleted_at IS NULL ORDER BY created_at LIMIT 1`
    );
    const activeRestore = await this.dataSource.query(
      `SELECT * FROM backup_restore_jobs WHERE status IN ${ACTIVE_RESTORE_STATUSES} ORDER BY created_at LIMIT 1`
    );
    const nextScheduledAt = settings.scheduleEnabled
      ? new Date((settings.lastScheduledAt ? settings.lastScheduledAt.getTime() : Date.now()) + settings.scheduleIntervalHours * 3600_000).toISOString()
      : null;

    return {
      settings: this.settingsView(settings),
      latest: latest.length ? this.toPublic(this.mapRecord(latest[0])) : null,
      counts: {
        total: Number(aggregate?.total || 0),
        verified: Number(aggregate?.verified || 0),
        failed: Number(aggregate?.failed || 0),
        corrupted: Number(aggregate?.corrupted || 0)
      },
      storageBytes: Number(aggregate?.bytes || 0),
      active: active.length ? this.toPublic(this.mapRecord(active[0])) : null,
      activeRestore: activeRestore.length ? this.publicRestore(activeRestore[0]) : null,
      environment: config.nodeEnv,
      keyConfigured: Boolean(key),
      keyId: key ? keyFingerprint(key) : '',
      schemaVersion: await currentSchemaVersion(this.dataSource),
      appVersion: config.version,
      nextScheduledAt,
      downloadTtlSeconds: BACKUP_DOWNLOAD_TTL_SECONDS
    };
  }

  async list(query: Record<string, unknown>): Promise<PageResult<BackupPublic>> {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'created_at', size: 'file_size', status: 'status' },
      defaultSort: 'createdAt',
      defaultPageSize: 20
    });
    const filters: string[] = ['deleted_at IS NULL'];
    const params: unknown[] = [];
    const status = String(query.status || '');
    if (status && (BACKUP_STATUSES as readonly string[]).includes(status)) {
      params.push(status);
      filters.push(`status = $${params.length}`);
    }
    const kind = String(query.kind || '');
    if (kind === 'full' || kind === 'safety') {
      params.push(kind);
      filters.push(`kind = $${params.length}`);
    }
    const where = filters.join(' AND ');
    const totalRows = await this.dataSource.query(`SELECT count(*)::int AS total FROM backup_records WHERE ${where}`, params);
    const rows = await this.dataSource.query(
      `SELECT * FROM backup_records WHERE ${where} ORDER BY ${parsed.column} ${parsed.order} LIMIT ${parsed.take} OFFSET ${parsed.skip}`,
      params
    );
    return pageResult(
      (rows as any[]).map((row) => this.toPublic(this.mapRecord(row))),
      Number(totalRows?.[0]?.total || 0),
      parsed
    );
  }

  /**
   * Queues a full backup. The partial unique index on active rows turns a
   * duplicate click or a retried request into a conflict instead of a second
   * snapshot, which is the database-level duplicate protection.
   */
  async create(actorUserId: string | null, trigger: 'manual' | 'scheduled' | 'pre_restore' = 'manual'): Promise<BackupPublic> {
    const key = this.requireKey();
    const activeRestore = await this.dataSource.query(
      `SELECT id FROM backup_restore_jobs WHERE status IN ${ACTIVE_RESTORE_STATUSES} LIMIT 1`
    );
    if (activeRestore.length) {
      throw errors.conflict('تا پایان عملیات بازیابی، ایجاد پشتیبان تازه ممکن نیست.');
    }
    try {
      const rows = await this.dataSource.query(
        `INSERT INTO backup_records
           (kind, trigger, status, stage, progress, created_by, file_name, app_version,
            format, format_version, encryption, key_id)
         VALUES ('full', $2, 'queued', 'queued', 0, $1, '', $3, $4, $5, $6, $7)
         RETURNING *`,
        [actorUserId, trigger, config.version, BACKUP_FORMAT, BACKUP_FORMAT_VERSION, BACKUP_ENCRYPTION, keyFingerprint(key)]
      );
      const record = this.mapRecord(rows[0]);
      await this.audit.record({
        actorUserId,
        action: 'admin.backup.created',
        entity: 'backup',
        entityId: record.id,
        metadata: { trigger, format: BACKUP_FORMAT, schemaVersion: await currentSchemaVersion(this.dataSource) }
      });
      return this.toPublic(record);
    } catch (error) {
      if ((error as any)?.code === '23505') {
        throw errors.conflict('یک عملیات پشتیبان‌گیری دیگر در حال اجراست. تا پایان آن صبر کنید.');
      }
      throw error;
    }
  }

  async requestVerify(actorUserId: string, id: string): Promise<BackupPublic> {
    const [rows] = await this.dataSource.query(
      `UPDATE backup_records
          SET verify_requested_at = now()
        WHERE id = $1 AND deleted_at IS NULL
          AND status IN ('completed', 'corrupted')
          AND verify_requested_at IS NULL
        RETURNING *`,
      [id]
    );
    if (!rows.length) {
      const existing = await this.getRecord(id);
      if (existing.status === 'verifying') throw errors.conflict('این پشتیبان همین حالا در حال بررسی است.');
      if (!['completed', 'corrupted'].includes(existing.status)) {
        throw errors.conflict('فقط پشتیبان کامل‌شده یا علامت‌خورده قابل بررسی است.');
      }
      throw errors.conflict('درخواست بررسی این پشتیبان پیش‌تر ثبت شده است.');
    }
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.verification.requested',
      entity: 'backup',
      entityId: id
    });
    return this.toPublic(this.mapRecord(rows[0]));
  }

  /** Issues a one-time, five-minute download grant; only its hash is stored. */
  async createDownloadLink(actorUserId: string, id: string) {
    const record = await this.getRecord(id);
    if (record.status !== 'completed' || !record.verifiedAt) {
      throw errors.conflict('فقط پشتیبان کامل و تأییدشده قابل دریافت است.');
    }
    const filePath = this.resolveArchivePath(record.fileName);
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) throw errors.conflict('فایل این پشتیبان روی سرور موجود نیست.');

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + BACKUP_DOWNLOAD_TTL_SECONDS * 1000);
    await this.dataSource.query(`DELETE FROM backup_download_tokens WHERE expires_at < now() - interval '1 day'`);
    await this.dataSource.query(
      `INSERT INTO backup_download_tokens (backup_id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [id, actorUserId, tokenHash, expiresAt]
    );
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.download.linked',
      entity: 'backup',
      entityId: id,
      metadata: { expiresAt: expiresAt.toISOString(), ttlSeconds: BACKUP_DOWNLOAD_TTL_SECONDS }
    });
    return {
      token,
      expiresAt: expiresAt.toISOString(),
      ttlSeconds: BACKUP_DOWNLOAD_TTL_SECONDS,
      filename: backupFileName(id) + '.enc',
      sizeBytes: Number(record.fileSize)
    };
  }

  /** Atomically spends a grant; a second request with the same token fails. */
  async consumeDownload(token: string, actorUserId: string): Promise<{ record: BackupRecord; filePath: string }> {
    const tokenHash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
    const [rows] = await this.dataSource.query(
      `UPDATE backup_download_tokens
          SET used_at = now()
        WHERE token_hash = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > now()
        RETURNING backup_id`,
      [tokenHash, actorUserId]
    );
    if (!rows.length) {
      throw errors.forbidden('این پیوند دریافت منقضی شده، پیش‌تر استفاده شده یا برای حساب شما صادر نشده است.');
    }
    const record = await this.getRecord(String(rows[0].backup_id));
    if (record.status !== 'completed' || !record.verifiedAt) {
      throw errors.conflict('این پشتیبان دیگر برای دریافت معتبر نیست.');
    }
    const filePath = this.resolveArchivePath(record.fileName);
    await this.dataSource.query(`UPDATE backup_records SET download_count = download_count + 1 WHERE id = $1`, [record.id]);
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.downloaded',
      entity: 'backup',
      entityId: record.id,
      metadata: { sizeBytes: Number(record.fileSize) }
    });
    return { record, filePath };
  }

  async remove(actorUserId: string, id: string, reason: string): Promise<void> {
    const record = await this.getRecord(id);
    if (['queued', 'running', 'verifying'].includes(record.status)) {
      throw errors.conflict('پشتیبانی که در حال ساخت یا بررسی است حذف نمی‌شود.');
    }
    const activeRestore = await this.dataSource.query(
      `SELECT id FROM backup_restore_jobs WHERE backup_id = $1 AND status IN ${ACTIVE_RESTORE_STATUSES} LIMIT 1`,
      [id]
    );
    if (activeRestore.length) throw errors.conflict('این پشتیبان در یک عملیات بازیابی فعال استفاده می‌شود.');
    if (record.status === 'completed' && record.verifiedAt) {
      const [valid] = await this.dataSource.query(
        `SELECT count(*)::int AS total FROM backup_records
          WHERE deleted_at IS NULL AND status = 'completed' AND verified_at IS NOT NULL`
      );
      if (Number(valid?.total || 0) <= 1) {
        throw errors.conflict('این تنها نسخهٔ معتبر بازیابی است و حذف آن مجاز نیست.');
      }
    }
    await fs.promises.rm(this.resolveArchivePath(record.fileName), { force: true }).catch(() => undefined);
    await this.dataSource.query(`UPDATE backup_records SET deleted_at = now() WHERE id = $1`, [id]);
    await this.audit.record({
      actorUserId,
      action: 'admin.backup.deleted',
      entity: 'backup',
      entityId: id,
      metadata: { automatic: false, reasonLength: String(reason || '').length }
    });
  }

  /**
   * Retention. Keeps the newest `keepMinimum` valid recovery points, never
   * touches a backup that is being built, verified or restored, never deletes a
   * safety snapshot automatically, and never removes the last valid backup.
   */
  async prune(actorUserId: string | null): Promise<{ deleted: number }> {
    const settings = await this.settings();
    const rows = await this.dataSource.query(
      `SELECT * FROM backup_records
        WHERE deleted_at IS NULL AND trigger <> 'pre_restore'
        ORDER BY created_at DESC`
    );
    const records = (rows as any[]).map((row) => this.mapRecord(row));
    const verified = records.filter((record) => record.status === 'completed' && record.verifiedAt);
    const protectedIds = new Set(verified.slice(0, settings.keepMinimum).map((record) => record.id));
    const cutoff = Date.now() - settings.retentionDays * 24 * 3600_000;
    let deleted = 0;

    for (const record of records) {
      if (protectedIds.has(record.id)) continue;
      if (['queued', 'running', 'verifying'].includes(record.status)) continue;
      const expired = new Date(record.createdAt).getTime() < cutoff;
      const failed = record.status === 'failed' || record.status === 'corrupted';
      if (!expired && !failed) continue;
      if (record.status === 'completed' && record.verifiedAt && verified.length - deleted <= settings.keepMinimum) continue;
      const used = await this.dataSource.query(
        `SELECT id FROM backup_restore_jobs WHERE backup_id = $1 AND status IN ${ACTIVE_RESTORE_STATUSES} LIMIT 1`,
        [record.id]
      );
      if (used.length) continue;
      await fs.promises.rm(this.resolveArchivePath(record.fileName), { force: true }).catch(() => undefined);
      await this.dataSource.query(`UPDATE backup_records SET deleted_at = now() WHERE id = $1`, [record.id]);
      deleted += 1;
      await this.audit.record({
        actorUserId,
        action: 'admin.backup.deleted',
        entity: 'backup',
        entityId: record.id,
        metadata: { automatic: true, status: record.status, reason: 'retention' }
      });
    }
    return { deleted };
  }

  toPublic(record: BackupRecord): BackupPublic {
    return {
      id: record.id,
      kind: record.kind,
      trigger: record.trigger,
      status: record.status,
      stage: record.stage,
      progress: record.progress,
      createdAt: this.iso(record.createdAt),
      startedAt: this.iso(record.startedAt),
      completedAt: this.iso(record.completedAt),
      verifiedAt: this.iso(record.verifiedAt),
      expiresAt: this.iso(record.expiresAt),
      sizeBytes: Number(record.fileSize || 0),
      schemaVersion: record.schemaVersion,
      appVersion: record.appVersion,
      engine: record.engine,
      engineVersion: record.engineVersion,
      format: record.format,
      formatVersion: record.formatVersion,
      encryption: { algorithm: record.encryption, keyId: record.keyId },
      verified: Boolean(record.verifiedAt),
      downloadCount: record.downloadCount,
      tableCounts: record.tableCounts || {},
      manifest: record.manifest || {},
      error: record.errorCode ? { code: record.errorCode, message: record.errorMessage } : null
    };
  }

  publicRestore(row: any) {
    return {
      id: row.id,
      backupId: row.backup_id,
      safetyBackupId: row.safety_backup_id || null,
      status: row.status,
      stage: row.stage,
      progress: row.progress,
      reasonLength: String(row.reason || '').length,
      targetEnvironment: row.target_environment,
      validation: row.validation || {},
      createdAt: this.iso(row.created_at),
      startedAt: this.iso(row.started_at),
      completedAt: this.iso(row.completed_at),
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null
    };
  }

  settingsView(settings: BackupSetting): BackupSettingsView {
    return {
      retentionDays: settings.retentionDays,
      keepMinimum: settings.keepMinimum,
      scheduleEnabled: settings.scheduleEnabled,
      scheduleIntervalHours: settings.scheduleIntervalHours,
      lastScheduledAt: this.iso(settings.lastScheduledAt),
      updatedAt: this.iso((settings as any).updatedAt)
    };
  }

  private mapRecord(row: any): BackupRecord {
    const record = new BackupRecord();
    record.id = row.id;
    record.kind = row.kind;
    record.trigger = row.trigger;
    record.status = row.status;
    record.stage = row.stage;
    record.progress = Number(row.progress || 0);
    record.fileName = row.file_name;
    record.fileSize = String(row.file_size ?? '0');
    record.fileChecksum = row.file_checksum;
    record.plaintextChecksum = row.plaintext_checksum;
    record.schemaVersion = Number(row.schema_version || 0);
    record.appVersion = row.app_version;
    record.engine = row.engine;
    record.engineVersion = row.engine_version;
    record.format = row.format;
    record.formatVersion = Number(row.format_version || 0);
    record.encryption = row.encryption;
    record.keyId = row.key_id;
    record.manifest = row.manifest || {};
    record.tableCounts = row.table_counts || {};
    record.errorCode = row.error_code;
    record.errorMessage = row.error_message;
    record.createdBy = row.created_by;
    record.createdAt = row.created_at;
    record.startedAt = row.started_at;
    record.completedAt = row.completed_at;
    record.verifiedAt = row.verified_at;
    record.verifyRequestedAt = row.verify_requested_at;
    record.heartbeatAt = row.heartbeat_at;
    record.expiresAt = row.expires_at;
    record.deletedAt = row.deleted_at;
    record.downloadCount = Number(row.download_count || 0);
    return record;
  }

  private mapSettings(row: any): BackupSetting {
    const settings = new BackupSetting();
    settings.id = row.id;
    settings.retentionDays = Number(row.retention_days);
    settings.keepMinimum = Number(row.keep_minimum);
    settings.scheduleEnabled = row.schedule_enabled === true;
    settings.scheduleIntervalHours = Number(row.schedule_interval_hours);
    settings.lastScheduledAt = row.last_scheduled_at;
    settings.updatedBy = row.updated_by;
    settings.createdAt = row.created_at;
    (settings as any).updatedAt = row.updated_at;
    return settings;
  }

  private iso(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
}
