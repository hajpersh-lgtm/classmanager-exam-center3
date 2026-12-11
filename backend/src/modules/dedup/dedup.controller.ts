import { Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { REAUTH_SCOPES, ReauthService } from '../admin/reauth.service';
import { DedupService } from './dedup.service';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/**
 * Administrator review of duplicate findings.
 *
 * Read and dismiss only: a finding never changes the content itself here. The
 * withdrawal of an exact duplicate already happened at publication (or in the
 * scan), and a similar pair is only reported — an administrator decides what to
 * do with it in the normal moderation tools, never by merging rows.
 *
 * A scan is a bulk moderation action: it can withdraw many published rows at
 * once, so it carries the same scoped re-authentication and audit record as
 * every other moderation decision.
 */
@Controller('admin/content-duplicates')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
export class DedupController {
  constructor(
    private readonly dedup: DedupService,
    private readonly reauth: ReauthService,
    private readonly audit: AuditService
  ) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, any>) {
    actor(principal);
    return this.dedup.list(query);
  }

  /** Re-checks content published before duplicate detection existed. */
  @Post('scan')
  async scan(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    const userId = actor(principal);
    await this.reauth.verify(userId, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const result = await this.dedup.scan(userId);
    await this.audit.record({
      actorUserId: userId,
      action: 'admin.content_duplicates.scanned',
      entity: 'content_duplicates',
      metadata: {
        withdrawn: (result && (result.withdrawn as number)) || 0,
        reported: (result && (result.reported as number)) || 0
      },
      ip: ipOf(req)
    });
    return result;
  }

  @Post(':id/dismiss')
  async dismiss(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    const userId = actor(principal);
    await this.reauth.verify(userId, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const result = await this.dedup.dismiss(id, userId);
    await this.audit.record({
      actorUserId: userId,
      action: 'admin.content_duplicates.dismissed',
      entity: 'content_duplicates',
      entityId: id,
      ip: ipOf(req)
    });
    return result;
  }
}
