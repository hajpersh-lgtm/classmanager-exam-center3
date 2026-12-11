import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { AuthEventsService } from '../auth/auth-events.service';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { PlatformAdminService } from './admin.service';

/**
 * The platform-wide authentication log, for the super-admin panel.
 *
 * Read-only by design: an authentication event is evidence, so nothing in this
 * controller (or the table behind it) lets an administrator edit or delete a
 * row. The only writer is the authentication pipeline itself, and the only
 * remover is the bounded retention job.
 *
 * The guard proves the super-admin role on every request and the service
 * re-checks the explicit permission, so a role change takes effect immediately
 * rather than at the next sign-in.
 */
@Controller('admin/auth-events')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.AUTH_EVENTS_VIEW)
export class AdminAuthEventsController {
  constructor(
    private readonly events: AuthEventsService,
    private readonly admin: PlatformAdminService
  ) {}

  /** Filtered, paginated event list: type, outcome, account, search, date range. */
  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.AUTH_EVENTS_VIEW);
    return this.events.adminList(query);
  }

  /** The last 24 hours: totals, failure reasons and addresses worth a look. */
  @Get('summary')
  async summary(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.AUTH_EVENTS_VIEW);
    return this.events.summary();
  }
}
