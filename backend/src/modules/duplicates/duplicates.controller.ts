import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { PlatformAdminService } from '../admin/admin.service';
import { PERMISSIONS } from '../admin/permissions';
import { AuditService } from '../audit/audit.service';
import { DuplicatesService } from './duplicates.service';

function adminId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

/**
 * The administrator's duplicate review queue.
 *
 * Every route is authorised from the stored account, never from the browser.
 */
@Controller('admin')
@UseGuards(SessionGuard)
export class DuplicatesController {
  constructor(
    private readonly duplicates: DuplicatesService,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService
  ) {}

  @Get('content-duplicates')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, any>) {
    await this.admin.requirePermission(adminId(principal), PERMISSIONS.CONTENT_MANAGE);
    return this.duplicates.list(query);
  }

  @Get('content-duplicates/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.admin.requirePermission(adminId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.duplicates.detail(id);
    if (!row) throw errors.notFound('گزارش تکرار پیدا نشد.');
    return row;
  }

  @Post('content-duplicates/:id/resolve')
  async resolve(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const actor = await this.admin.requirePermission(adminId(principal), PERMISSIONS.CONTENT_MANAGE);
    const action = String(body?.action || '');
    const result = await this.duplicates.resolve(id, action, actor.id).catch((error) => {
      if (error && error.message === 'INVALID_ACTION') throw errors.validation('عملیات بازبینی معتبر نیست.');
      throw error;
    });
    if (!result) throw errors.notFound('گزارش تکرار پیدا نشد.');
    await this.audit.record({
      actorUserId: actor.id,
      action: action === 'remove' ? 'duplicate.removed_from_public_bank' : 'duplicate.dismissed',
      entity: 'content_duplicate',
      entityId: id,
      metadata: { kind: result.kind, reason: result.reason }
    });
    return result;
  }
}
