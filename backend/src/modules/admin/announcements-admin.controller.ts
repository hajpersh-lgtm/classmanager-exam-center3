import { Body, Controller, Get, Headers, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { ANNOUNCEMENT_AUDIENCES, AnnouncementsAdminService } from './announcements-admin.service';

/**
 * Every field is optional so the scoped re-authentication is answered before
 * the payload rules; the service enforces the real requirements afterwards.
 */
class PublishAnnouncementDto {
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(5000) body?: string;
  @IsOptional() @IsIn([...ANNOUNCEMENT_AUDIENCES]) audience?: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/**
 * Publishing an announcement reaches every active teacher (or every admin), so
 * it needs a fresh password confirmation and a written reason in addition to
 * the permission. Both are re-checked here on the server.
 */
@Controller('admin/announcements')
@UseGuards(SessionGuard, PermissionsGuard)
export class AdminAnnouncementsController {
  constructor(
    private readonly announcements: AnnouncementsAdminService,
    private readonly reauth: ReauthService
  ) {}

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.announcements.list(principal.userId, query);
  }

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post()
  async publish(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: PublishAnnouncementDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.ANNOUNCEMENT_PUBLISH, reauthToken);
    return { item: await this.announcements.publish(principal.userId, dto, { ip: ipOf(req) }) };
  }
}
