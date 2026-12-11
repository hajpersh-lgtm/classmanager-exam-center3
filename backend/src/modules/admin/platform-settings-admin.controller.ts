import { Body, Controller, Get, Headers, Param, Put, Req, UseGuards } from '@nestjs/common';
import { IsDefined, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { AuditService } from '../audit/audit.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { PlatformAdminService } from './admin.service';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';

class UpdateSettingDto {
  /** Declared with `@IsDefined` so any JSON scalar reaches the typed validator. */
  @IsDefined() value: unknown;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

function requiredReason(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

/**
 * Platform-wide settings for the super admin panel.
 *
 * A sensitive setting (registration policy, maintenance mode, AI availability)
 * requires a scoped re-authentication and a written reason before anything is
 * stored. Every successful change is audited with its previous and new value.
 */
@Controller('admin/platform-settings')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
export class AdminPlatformSettingsController {
  constructor(
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService,
    private readonly settings: PlatformSettingsService,
    private readonly audit: AuditService
  ) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return { items: await this.settings.list() };
  }

  @Put(':key')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('key') key: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: UpdateSettingDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    const sensitive = this.settings.isSensitive(key);
    let note = '';
    if (sensitive) {
      await this.reauth.verify(principal.userId, REAUTH_SCOPES.PLATFORM_SETTINGS, reauthToken);
      note = requiredReason(dto.reason);
    } else if (dto.reason != null) {
      note = String(dto.reason).trim().slice(0, 500);
    }

    const result = await this.settings.update(key, dto.value, principal.userId);
    await this.audit.record({
      actorUserId: principal.userId,
      action: 'admin.settings.updated',
      entity: 'platform_setting',
      entityId: key,
      metadata: {
        key,
        previous: result.previous,
        value: result.value,
        sensitive,
        ...(note ? { reason: note } : {})
      },
      ip: ipOf(req)
    });
    return result.view;
  }
}
