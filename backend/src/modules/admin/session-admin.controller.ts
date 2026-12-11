import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { PlatformAdminService } from './admin.service';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { SessionAdminService } from './session-admin.service';

/**
 * The reason is optional on the DTO so a sensitive route answers
 * REAUTH_REQUIRED before it validates the payload: an unconfirmed caller can
 * never probe the reason rules. The service enforces the required reason after
 * the scoped confirmation has been verified.
 */
class SessionReasonDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

function meta(req: any) {
  return { ip: ipOf(req), userAgent: req.headers['user-agent'] || '' };
}

/**
 * Super-admin session management.
 *
 * Both revocation routes require a fresh, scope-bound re-authentication and a
 * written reason, and both act in the database — the guard's per-request
 * session lookup is what makes a revocation immediate.
 */
@Controller('admin')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.SESSIONS_MANAGE)
export class AdminSessionsController {
  constructor(
    private readonly sessions: SessionAdminService,
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService
  ) {}

  /** Live sessions with safe device information and the current one flagged. */
  @Get('sessions')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SESSIONS_MANAGE);
    return this.sessions.list(query, principal.sessionId);
  }

  /** Revoke one session. Re-auth + reason are enforced server-side. */
  @Post('sessions/:id/revoke')
  async revoke(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: SessionReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SESSIONS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.SESSION_REVOKE, reauthToken);
    return this.sessions.revokeOne(principal.userId, id, dto.reason, meta(req));
  }

  /** Revoke every live session of one account. Re-auth + reason enforced. */
  @Post('accounts/:kind/:id/sessions/revoke-all')
  async revokeAll(
    @CurrentPrincipal() principal: Principal,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: SessionReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SESSIONS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.SESSION_REVOKE, reauthToken);
    return this.sessions.revokeAllForAccount(principal.userId, kind, id, dto.reason, meta(req));
  }
}
