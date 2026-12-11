import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsIn } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { ClassAdminService } from './class-admin.service';

class ClassStatusDto {
  @IsIn(['active', 'archived']) status: 'active' | 'archived';
}

/**
 * Super-admin class directory. Reading is covered by USERS_VIEW (the same
 * permission that opens a teacher's account), while changing a class status is
 * a workspace operation and requires WORKSPACES_MANAGE plus a fresh scoped
 * re-authentication.
 */
@Controller('admin')
export class AdminClassesController {
  constructor(
    private readonly classes: ClassAdminService,
    private readonly reauth: ReauthService
  ) {}

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('classes')
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.classes.directory(principal.userId, query);
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('classes/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.classes.detail(principal.userId, id);
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.WORKSPACES_MANAGE)
  @Post('classes/:id/status')
  async setStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ClassStatusDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.CLASS_STATUS, reauthToken);
    return this.classes.setStatus(principal.userId, id, dto.status, { ip: ipOf(req) });
  }
}

function ipOf(req: any): string {
  return req.ip || req.socket?.remoteAddress || '';
}
