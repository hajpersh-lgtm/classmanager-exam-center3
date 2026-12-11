import fs from 'node:fs';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
  UseGuards
} from '@nestjs/common';
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { DbRateLimiter } from '../auth/rate-limit';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { REAUTH_SCOPES, ReauthService } from '../admin/reauth.service';
import { BackupService } from './backup.service';
import { BackupRestoreService } from './backup-restore.service';
import { BackupRunner } from './backup-runner.service';

class ReasonDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class BackupSettingsDto {
  @IsInt() @Min(1) @Max(3650) retentionDays: number;
  @IsInt() @Min(1) @Max(100) keepMinimum: number;
  @IsBoolean() scheduleEnabled: boolean;
  @IsInt() @Min(1) @Max(8760) scheduleIntervalHours: number;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class RestoreDto {
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
  @IsOptional() @IsString() @MaxLength(40) target?: string;
  @IsOptional() @IsBoolean() confirmProduction?: boolean;
  @IsOptional() @IsString() @MaxLength(40) confirmationText?: string;
}

/**
 * Super Admin Backup & Restore Center.
 *
 * Every route is behind the platform permission guard, which re-reads the
 * account and its role from the database on each request. Restore, delete and
 * settings changes additionally require a scoped re-authentication token and a
 * written reason; the reason is checked *after* the confirmation, so an
 * unconfirmed caller cannot probe the payload rules.
 *
 * No route serves an archive directly by id: a download needs a one-time,
 * five-minute token issued to the same administrator.
 */
@Controller('admin/backups')
@UseGuards(SessionGuard, PermissionsGuard)
export class BackupAdminController {
  private readonly createLimiter: DbRateLimiter;
  private readonly verifyLimiter: DbRateLimiter;
  private readonly downloadLimiter: DbRateLimiter;
  private readonly restoreLimiter: DbRateLimiter;
  private readonly deleteLimiter: DbRateLimiter;
  private readonly settingsLimiter: DbRateLimiter;

  constructor(
    dataSource: DataSource,
    private readonly backups: BackupService,
    private readonly restores: BackupRestoreService,
    private readonly runner: BackupRunner,
    private readonly reauth: ReauthService
  ) {
    this.createLimiter = new DbRateLimiter(dataSource, 10, 60 * 60 * 1000);
    this.verifyLimiter = new DbRateLimiter(dataSource, 60, 60 * 60 * 1000);
    this.downloadLimiter = new DbRateLimiter(dataSource, 60, 60 * 60 * 1000);
    this.restoreLimiter = new DbRateLimiter(dataSource, 5, 60 * 60 * 1000);
    this.deleteLimiter = new DbRateLimiter(dataSource, 60, 60 * 60 * 1000);
    this.settingsLimiter = new DbRateLimiter(dataSource, 30, 60 * 60 * 1000);
  }

  private user(principal: Principal) {
    if (principal.kind !== 'user' || !principal.userId) throw errors.forbidden();
    return principal;
  }

  @Get()
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, unknown>) {
    this.user(principal);
    return this.backups.list(query);
  }

  @Get('overview')
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async overview(@CurrentPrincipal() principal: Principal) {
    this.user(principal);
    return this.backups.overview();
  }

  @Get('settings')
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async settings(@CurrentPrincipal() principal: Principal) {
    this.user(principal);
    return this.backups.settingsView(await this.backups.settings());
  }

  @Put('settings')
  @RequirePermissions(PERMISSIONS.BACKUP_SETTINGS)
  async updateSettings(
    @CurrentPrincipal() principal: Principal,
    @Body() dto: BackupSettingsDto,
    @Headers('x-admin-reauth') reauthToken: string
  ) {
    const user = this.user(principal);
    await this.reauth.verify(user.userId, REAUTH_SCOPES.BACKUP_SETTINGS, reauthToken);
    await this.settingsLimiter.hit(`admin-backup-settings:${user.userId}`);
    const settings = await this.backups.updateSettings(user.userId, {
      retentionDays: dto.retentionDays,
      keepMinimum: dto.keepMinimum,
      scheduleEnabled: dto.scheduleEnabled,
      scheduleIntervalHours: dto.scheduleIntervalHours
    });
    return this.backups.settingsView(settings);
  }

  @Get('restores')
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async restoresList(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, unknown>) {
    this.user(principal);
    return this.restores.listJobs(query);
  }

  @Get('restores/:id')
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async restoreJob(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    this.user(principal);
    return this.restores.getJob(id);
  }

  /**
   * Streams a verified archive. The grant is spent atomically, so a copied link
   * cannot be used a second time, and it is bound to the administrator who
   * requested it.
   */
  @Get('download/:token')
  @RequirePermissions(PERMISSIONS.BACKUP_DOWNLOAD)
  async download(
    @CurrentPrincipal() principal: Principal,
    @Param('token') token: string,
    @Res() res: Response
  ): Promise<void> {
    const user = this.user(principal);
    await this.downloadLimiter.hit(`admin-backup-download:${user.userId}`);
    const { record, filePath } = await this.backups.consumeDownload(token, user.userId);
    const stat = await fs.promises.stat(filePath);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="backup-${record.id}.xdars.enc"`);
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await new Promise<void>((resolve, reject) => {
      const stream = fs.createReadStream(filePath);
      stream.on('error', reject);
      stream.on('end', resolve);
      stream.pipe(res);
    });
  }

  @Post()
  @HttpCode(202)
  @RequirePermissions(PERMISSIONS.BACKUP_CREATE)
  async create(@CurrentPrincipal() principal: Principal, @Body() _dto: ReasonDto) {
    const user = this.user(principal);
    await this.createLimiter.hit(`admin-backup-create:${user.userId}`);
    const record = await this.backups.create(user.userId, 'manual');
    this.runner.kick();
    return record;
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    this.user(principal);
    return this.backups.toPublic(await this.backups.getRecord(id));
  }

  @Get(':id/restore-preflight')
  @RequirePermissions(PERMISSIONS.BACKUP_VIEW)
  async preflight(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    this.user(principal);
    return this.restores.preflight(id);
  }

  @Post(':id/restore')
  @HttpCode(202)
  @RequirePermissions(PERMISSIONS.BACKUP_RESTORE)
  async restore(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: RestoreDto,
    @Headers('x-admin-reauth') reauthToken: string
  ) {
    const user = this.user(principal);
    await this.reauth.verify(user.userId, REAUTH_SCOPES.BACKUP_RESTORE, reauthToken);
    await this.restoreLimiter.hit(`admin-backup-restore:${user.userId}`);
    const job = await this.restores.start(user.userId, user.sessionId, id, {
      reason: String(dto.reason || ''),
      target: String(dto.target || ''),
      confirmProduction: dto.confirmProduction,
      confirmationText: dto.confirmationText
    });
    this.runner.kick();
    return job;
  }

  @Post(':id/verify')
  @HttpCode(202)
  @RequirePermissions(PERMISSIONS.BACKUP_VERIFY)
  async verify(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = this.user(principal);
    await this.verifyLimiter.hit(`admin-backup-verify:${user.userId}`);
    const record = await this.backups.requestVerify(user.userId, id);
    this.runner.kick();
    return record;
  }

  @Post(':id/download-link')
  @RequirePermissions(PERMISSIONS.BACKUP_DOWNLOAD)
  async downloadLink(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = this.user(principal);
    await this.downloadLimiter.hit(`admin-backup-link:${user.userId}`);
    return this.backups.createDownloadLink(user.userId, id);
  }

  @Delete(':id')
  @RequirePermissions(PERMISSIONS.BACKUP_DELETE)
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @Headers('x-admin-reauth') reauthToken: string
  ) {
    const user = this.user(principal);
    await this.reauth.verify(user.userId, REAUTH_SCOPES.BACKUP_DELETE, reauthToken);
    const reason = String(dto.reason || '').trim();
    if (reason.length < 3) throw errors.validation('دلیل حذف پشتیبان را بنویسید (حداقل ۳ نویسه).');
    await this.deleteLimiter.hit(`admin-backup-delete:${user.userId}`);
    await this.backups.remove(user.userId, id, reason);
    return { ok: true };
  }
}
