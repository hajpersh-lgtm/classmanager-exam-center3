import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { PlatformAdminService } from './admin.service';
import { AuditAdminService } from './audit-admin.service';

/**
 * The platform-wide audit trail, for the super-admin panel.
 *
 * Read-only by design: the table itself refuses UPDATE, DELETE and TRUNCATE
 * (see migration 1700000002900), and this controller exposes no write route.
 * Every value it returns has passed the service's redaction pass, so a stray
 * token or national code in an old metadata row never reaches the browser.
 *
 * The guard proves the super-admin role on every request and the service
 * re-checks the explicit permission, so a role change takes effect immediately
 * rather than at the next sign-in.
 */
@Controller('admin/audit-events')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.AUDIT_VIEW)
export class AdminAuditController {
  constructor(
    private readonly audit: AuditAdminService,
    private readonly admin: PlatformAdminService
  ) {}

  /** Filtered, paginated events: category, action, target, actor, search, dates. */
  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.AUDIT_VIEW);
    return this.audit.list(query);
  }

  /** The actions and entity types that really occur, with live counts. */
  @Get('facets')
  async facets(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.AUDIT_VIEW);
    return this.audit.facets();
  }

  /** One event, with its safe (redacted) metadata. */
  @Get(':id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.AUDIT_VIEW);
    return this.audit.detail(id);
  }
}
