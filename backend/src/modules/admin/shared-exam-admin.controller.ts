import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { SharedExamAdminService } from './shared-exam-admin.service';

/**
 * `action` and `reason` are optional on the DTO so the scoped re-authentication
 * is answered before the payload rules: an unconfirmed request can never probe
 * what the endpoint would accept. The service validates both afterwards.
 */
class ModerateSharedExamDto {
  @IsOptional() @IsString() @MaxLength(40) action?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/** Super-admin administration of the shared exam bank. */
@Controller('admin/shared-exams')
@UseGuards(SessionGuard, PermissionsGuard)
export class AdminSharedExamsController {
  constructor(
    private readonly exams: SharedExamAdminService,
    private readonly reauth: ReauthService
  ) {}

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get()
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.exams.directory(principal.userId, query);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get(':id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.exams.detail(principal.userId, id);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Post(':id/moderate')
  async moderate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ModerateSharedExamDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.EXAM_MODERATE, reauthToken);
    return this.exams.moderate(principal.userId, id, dto.action || '', dto.reason, { ip: ipOf(req) });
  }
}
