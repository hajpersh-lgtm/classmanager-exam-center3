import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { ReportsAdminService } from './reports-admin.service';

/**
 * Every field is optional on the DTO so the scoped re-authentication is
 * answered before the payload rules: an unconfirmed request can never probe
 * what the endpoint would accept. The service enforces the real requirements.
 */
class ReportActionDto {
  @IsOptional() @IsString() @MaxLength(40) action?: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
  @IsOptional() @IsString() @MaxLength(64) assigneeId?: string;
  @IsOptional() @IsString() @MaxLength(40) moderationAction?: string;
  @IsOptional() @IsString() @MaxLength(1000) moderationReason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/** Super-admin reports & moderation centre (questions, shared exams, games). */
@Controller('admin/reports')
@UseGuards(SessionGuard, PermissionsGuard)
export class AdminReportsController {
  constructor(
    private readonly reports: ReportsAdminService,
    private readonly reauth: ReauthService
  ) {}

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Get()
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.reports.directory(principal.userId, query);
  }

  /** Administrators a report may be assigned to. */
  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Get('assignees')
  async assignees(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.reports.assignees(principal.userId);
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Get(':id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.reports.detail(principal.userId, id);
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Get(':id/timeline')
  async timeline(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query() query: Record<string, string>
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.reports.timeline(principal.userId, id, query);
  }

  /** Assign or reassign a report. Recorded with a reason, not destructive. */
  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/assign')
  async assign(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.reports.assign(principal.userId, id, dto.assigneeId, dto.reason, { ip: ipOf(req) });
  }

  /** Move an open report into review. Not destructive, no re-authentication. */
  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/review')
  async review(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.reports.transition(principal.userId, id, 'start_review', dto.reason, { ip: ipOf(req) });
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/accept')
  async accept(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.REPORT_MANAGE, reauthToken);
    const moderation = dto.moderationAction
      ? { action: dto.moderationAction, reason: dto.moderationReason || dto.reason || '' }
      : undefined;
    return this.reports.transition(principal.userId, id, 'accept', dto.reason, { ip: ipOf(req) }, moderation);
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/reject')
  async reject(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.REPORT_MANAGE, reauthToken);
    return this.reports.transition(principal.userId, id, 'reject', dto.reason, { ip: ipOf(req) });
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/refer')
  async refer(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.REPORT_MANAGE, reauthToken);
    return this.reports.transition(principal.userId, id, 'refer', dto.reason, { ip: ipOf(req) });
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/resolve')
  async resolve(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.REPORT_MANAGE, reauthToken);
    return this.reports.transition(principal.userId, id, 'resolve', dto.reason, { ip: ipOf(req) });
  }

  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/reopen')
  async reopen(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.REPORT_MANAGE, reauthToken);
    return this.reports.transition(principal.userId, id, 'reopen', dto.reason, { ip: ipOf(req) });
  }

  /**
   * A moderation decision on the reported content itself, applied through the
   * existing question-bank / shared-exam / game services.
   */
  @RequirePermissions(PERMISSIONS.REPORTS_MANAGE)
  @Post(':id/content-action')
  async contentAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReportActionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.REPORT_MANAGE, reauthToken);
    return this.reports.contentAction(principal.userId, id, dto.action || '', dto.reason, { ip: ipOf(req) });
  }
}
