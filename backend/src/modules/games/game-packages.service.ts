import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Game, GameContentToken, GamePackage, GamePackageFile } from '../../database/entities';
import { errors } from '../../common/errors';
import { randomToken } from '../auth/password';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { FeatureFlagsService } from '../features/feature-flags.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { shared } from '../../shared/engine';

const H = shared.html5Package;

const PREVIEW_TOKEN_MINUTES = 30;

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * Uploaded HTML5 game packages.
 *
 * Validation runs through the shared `src/core/html5-package.js` module, so the
 * browser and the API agree on what a valid package is. Files are stored in the
 * database (bytea), never on a shared filesystem, and are only ever served
 * through a short-lived capability token scoped to one package.
 */
@Injectable()
export class GamePackagesService {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(GamePackage) private readonly packages: Repository<GamePackage>,
    @InjectRepository(GamePackageFile) private readonly files: Repository<GamePackageFile>,
    @InjectRepository(GameContentToken) private readonly tokens: Repository<GameContentToken>,
    @InjectRepository(Game) private readonly games: Repository<Game>,
    private readonly flags: FeatureFlagsService,
    private readonly settings: PlatformSettingsService
  ) {}

  /**
   * Detects the real package type from the filename extension AND the bytes.
   * Neither the MIME type nor the client is trusted.
   */
  private detectKind(fileName: string, buffer: Buffer): 'zip' | 'html' {
    const name = text(fileName, 255).toLowerCase();
    const zipMagic = buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05);
    if (/\.zip$/.test(name)) {
      if (!zipMagic) throw errors.validation('پسوند فایل ZIP است اما محتوای آن ZIP نیست.');
      return 'zip';
    }
    if (/\.html?$/.test(name)) {
      const head = buffer.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
      if (!head.startsWith('<')) throw errors.validation('پسوند فایل HTML است اما محتوای آن HTML نیست.');
      return 'html';
    }
    throw errors.validation('فقط فایل ZIP یا HTML پذیرفته می‌شود.');
  }

  async upload(userId: string, workspaceId: string, buffer: Buffer, fileName: string, resultMode: string) {
    await this.access.requireManager(userId, workspaceId);
    // The feature flag and the platform upload limit are enforced here, in the
    // service, so a client that ignores the panel is refused the same way.
    if (!(await this.flags.isEnabled('games.html5_upload'))) {
      throw errors.forbidden('بارگذاری بستهٔ بازی در حال حاضر غیرفعال است.');
    }
    if (!buffer || !buffer.length) throw errors.validation('فایل انتخاب‌شده خالی است.');
    const configuredMax = await this.settings.get<number>('uploads.maxBytes');
    const maxBytes = Math.min(configuredMax, H.LIMITS.maxPackageBytes);
    if (buffer.length > maxBytes) {
      throw errors.validation('حجم بسته بیش از حد مجاز (' + Math.round(maxBytes / 1048576) + ' مگابایت) است.');
    }
    const kind = this.detectKind(fileName, buffer);
    const mode = resultMode === 'self_reported' ? 'self_reported' : 'none';
    const report = await H.inspect(buffer, { kind, resultMode: mode });
    if (!report.ok) {
      throw errors.validation('بسته از اعتبارسنجی عبور نکرد؛ گزارش اعتبارسنجی را بررسی کنید.', { report });
    }

    // A standalone HTML upload is one file whose size is the buffer itself; the
    // ZIP reader reports each entry's size, so both paths must carry `size`
    // (it is stored in a bigint column and "undefined" would fail the insert).
    const parsed = kind === 'zip' ? await H.readFiles(buffer) : { error: null, files: [{ path: 'index.html', size: buffer.length, data: buffer }] };
    if (parsed.error) throw errors.validation(parsed.error);
    const extractable = H.extractable(report, parsed.files);
    if (!extractable.length) throw errors.validation('هیچ فایل قابل ذخیره‌ای در بسته پیدا نشد.');

    const totalBytes = extractable.reduce((sum: number, file: any) => sum + (file.size || 0), 0);
    if (totalBytes > H.LIMITS.maxTotalUncompressed) throw errors.validation('حجم بازشده بسته بیش از حد مجاز است.');

    const saved = await this.packages.save({
      workspaceId,
      ownerUserId: userId,
      gameId: null,
      version: 1,
      originalName: text(fileName, 255),
      kind,
      entryPath: report.entryPath,
      sizeBytes: String(totalBytes),
      fileCount: extractable.length,
      manifest: extractable.map((file: any) => ({ path: file.path, size: file.size, contentType: file.contentType })),
      validation: report,
      status: 'validated'
    });
    await this.files.insert(
      extractable.map((file: any) => ({
        packageId: saved.id,
        path: file.path,
        contentType: file.contentType,
        sizeBytes: String(file.size),
        content: Buffer.from(file.data)
      }))
    );
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'game.package.uploaded',
      entity: 'game_package',
      entityId: saved.id,
      metadata: { kind, fileCount: extractable.length, bytes: totalBytes, status: report.status }
    });
    return this.view(saved);
  }

  async get(userId: string, id: string) {
    const row = await this.packages.findOne({ where: { id } });
    if (!row) throw errors.notFound('بستهٔ بازی پیدا نشد.');
    await this.access.requireMember(userId, row.workspaceId);
    return this.view(row);
  }

  async remove(userId: string, id: string) {
    const row = await this.packages.findOne({ where: { id } });
    if (!row) throw errors.notFound('بستهٔ بازی پیدا نشد.');
    await this.access.requireManager(userId, row.workspaceId);
    if (row.ownerUserId !== userId) throw errors.forbidden('فقط سازندهٔ بسته می‌تواند آن را حذف کند.');
    const used = await this.games.findOne({ where: { packageId: id } });
    if (used) throw errors.conflict('این بسته به یک بازی متصل است؛ ابتدا بازی را بایگانی کنید.');
    await this.packages.delete({ id });
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: 'game.package.deleted',
      entity: 'game_package',
      entityId: id
    });
    return { ok: true };
  }

  /** A short-lived token that lets the sandboxed iframe read this package. */
  async issueToken(options: {
    packageId: string;
    userId?: string | null;
    studentId?: string | null;
    attemptId?: string | null;
    minutes?: number;
  }) {
    const token = randomToken(24);
    const expiresAt = new Date(Date.now() + (options.minutes || PREVIEW_TOKEN_MINUTES) * 60 * 1000);
    await this.tokens.save({
      token,
      packageId: options.packageId,
      userId: options.userId || null,
      studentId: options.studentId || null,
      attemptId: options.attemptId || null,
      expiresAt
    });
    return { token, expiresAt };
  }

  /** Teacher preview: ownership/access is checked before a token is issued. */
  async previewToken(userId: string, gameId: string) {
    const game = await this.games.findOne({ where: { id: gameId } });
    if (!game) throw errors.notFound('بازی پیدا نشد.');
    await this.access.requireMember(userId, game.workspaceId);
    if (game.format !== 'html5' || !game.packageId) throw errors.validation('این بازی بستهٔ HTML5 ندارد.');
    const pkg = await this.packages.findOne({ where: { id: game.packageId } });
    if (!pkg) throw errors.notFound('بستهٔ بازی پیدا نشد.');
    const issued = await this.issueToken({ packageId: pkg.id, userId });
    return {
      token: issued.token,
      // The preview uses the same token as the bridge nonce, so a preview can
      // exercise the exact protocol a student attempt uses.
      nonce: issued.token,
      expiresAt: issued.expiresAt.toISOString(),
      packageId: pkg.id,
      entryPath: pkg.entryPath,
      resultMode: game.resultMode,
      contentUrl: this.contentUrl(issued.token, pkg.entryPath)
    };
  }

  contentUrl(token: string, entryPath: string) {
    return '/api/v1/game-content/' + encodeURIComponent(token) + '/' + String(entryPath || 'index.html').split('/').map(encodeURIComponent).join('/');
  }

  /** Resolves a capability token to one file inside its package. */
  async content(token: string, filePath: string) {
    const row = await this.tokens.findOne({ where: { token: String(token || '') } });
    if (!row || row.expiresAt.getTime() <= Date.now()) throw errors.notFound('این نشانی بازی منقضی شده است.');
    const clean = H.normalizePath(filePath || '');
    if (!clean || H.pathProblem(clean)) throw errors.notFound('فایل درخواستی پیدا نشد.');
    const file = await this.files.findOne({ where: { packageId: row.packageId, path: clean } });
    if (!file) throw errors.notFound('فایل درخواستی پیدا نشد.');
    return file;
  }

  private view(row: GamePackage) {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      gameId: row.gameId,
      version: row.version,
      originalName: row.originalName,
      kind: row.kind,
      entryPath: row.entryPath,
      sizeBytes: Number(row.sizeBytes) || 0,
      fileCount: row.fileCount,
      manifest: row.manifest || [],
      validation: row.validation || {},
      status: row.status,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null
    };
  }
}
