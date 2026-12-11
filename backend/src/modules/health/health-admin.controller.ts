import { Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { DbRateLimiter } from '../auth/rate-limit';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { HealthService } from './health.service';

/** A super admin may force a fresh probe this many times per minute. */
const REFRESH_LIMIT = 10;
const REFRESH_WINDOW_MS = 60_000;

/**
 * The Super Admin health centre.
 *
 * Everything here is detailed internal diagnostics, so the whole controller is
 * behind the platform permission `admin.health.view`: the caller must be a
 * signed-in, active platform administrator whose bootstrap password has been
 * replaced, and the role is resolved from the database on every request by
 * `PermissionsGuard`.
 *
 * The report itself is cached by the service, and the explicit refresh is rate
 * limited in PostgreSQL, so neither a stuck dashboard nor a script can turn
 * health checking into a self-inflicted load spike.
 */
@Controller('admin/health')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.HEALTH_VIEW)
export class HealthAdminController {
  private readonly refreshLimiter: DbRateLimiter;

  constructor(
    dataSource: DataSource,
    private readonly health: HealthService
  ) {
    this.refreshLimiter = new DbRateLimiter(dataSource, REFRESH_LIMIT, REFRESH_WINDOW_MS);
  }

  /** The full report: per-component status, latency, uptime, recent errors. */
  @Get()
  async report(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.health.report(false);
  }

  /** Forces every component to be probed again, ignoring the cache. */
  @Post('refresh')
  async refresh(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.refreshLimiter.hit(`admin-health-refresh:${principal.userId}`);
    return this.health.report(true);
  }

  /** Operational incident history: filter by component and open/resolved. */
  @Get('incidents')
  async incidents(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, unknown>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.health.incidents(query);
  }
}
