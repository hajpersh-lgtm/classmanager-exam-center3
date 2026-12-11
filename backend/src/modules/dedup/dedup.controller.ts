import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { PlatformAdminService } from '../admin/admin.service';
import { DedupService } from './dedup.service';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

/**
 * Administrator review of duplicate findings.
 *
 * Read and dismiss only: a finding never changes the content itself here. The
 * withdrawal of an exact duplicate already happened at publication (or in the
 * scan), and a similar pair is only reported — an administrator decides what to
 * do with it in the normal moderation tools, never by merging rows.
 */
@Controller('admin/content-duplicates')
@UseGuards(SessionGuard)
export class DedupController {
  constructor(
    private readonly dedup: DedupService,
    private readonly admin: PlatformAdminService
  ) {}

  private async requireSuperAdmin(principal: Principal): Promise<string> {
    const userId = actor(principal);
    const superAdmin = await this.admin.superAdminOrNull(userId);
    if (!superAdmin) throw errors.forbidden('این بخش فقط برای مدیر پلتفرم است.');
    return userId;
  }

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, any>) {
    await this.requireSuperAdmin(principal);
    return this.dedup.list(query);
  }

  /** Re-checks content published before duplicate detection existed. */
  @Post('scan')
  async scan(@CurrentPrincipal() principal: Principal) {
    const userId = await this.requireSuperAdmin(principal);
    return this.dedup.scan(userId);
  }

  @Post(':id/dismiss')
  async dismiss(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = await this.requireSuperAdmin(principal);
    return this.dedup.dismiss(id, userId);
  }
}
