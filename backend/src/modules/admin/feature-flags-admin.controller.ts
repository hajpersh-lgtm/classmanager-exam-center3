import { Body, Controller, Get, Headers, Param, Put, Req, UseGuards } from '@nestjs/common';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { AuditService } from '../audit/audit.service';
import { FeatureFlagsService } from '../features/feature-flags.service';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { PlatformAdminService } from './admin.service';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';

class UpdateFlagDto {
  @IsBoolean() enabled: boolean;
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
 * Feature-flag administration.
 *
 * A toggle is a sensitive operation: it changes what the backend accepts, so it
 * requires the settings permission, a scoped re-authentication, a written
 * reason and an audit row. The flag values themselves are enforced by the
 * services that own each protected operation, never by the browser.
 */
@Controller('admin/feature-flags')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
export class AdminFeatureFlagsController {
  constructor(
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService,
    private readonly flags: FeatureFlagsService,
    private readonly audit: AuditService
  ) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return { items: await this.flags.list() };
  }

  @Put(':key')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('key') key: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: UpdateFlagDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.PLATFORM_SETTINGS, reauthToken);
    const note = requiredReason(dto.reason);

    const before = (await this.flags.list()).find((item) => item.key === key);
    const view = await this.flags.setEnabled(key, dto.enabled === true, principal.userId);
    await this.audit.record({
      actorUserId: principal.userId,
      action: 'admin.feature_flag.updated',
      entity: 'feature_flag',
      entityId: key,
      metadata: {
        key,
        previous: before ? before.enabled : null,
        enabled: view.enabled,
        reason: note
      },
      ip: ipOf(req)
    });
    return view;
  }
}
