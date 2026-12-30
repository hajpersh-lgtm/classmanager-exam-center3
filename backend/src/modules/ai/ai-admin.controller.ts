import { Body, Controller, Delete, Get, Headers, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { PlatformAdminService } from '../admin/admin.service';
import { REAUTH_SCOPES, ReauthService } from '../admin/reauth.service';
import { AiAdminService } from './ai-admin.service';
import { AiStatusService } from './ai-status.service';
import { AiTaskRouterService } from './ai-task-router.service';
import { AiProviderCredentialsService } from './ai-provider-credentials.service';
import { AiTaskSpendBudgetService } from './ai-task-spend-budget.service';
import { AiObservabilityService } from './ai-observability.service';

/**
 * The reason is optional on the DTO so a sensitive route answers
 * REAUTH_REQUIRED before it validates the payload. The service enforces the
 * required reason after the scoped confirmation has been verified.
 */
class QuotaReasonDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class SetLimitDto extends QuotaReasonDto {
  /** `null` (or omitted) removes the override and restores the server default. */
  @IsOptional() @IsInt() @Min(0) @Max(100_000) dailyLimit?: number | null;
}

class AdjustQuotaDto extends QuotaReasonDto {
  /** Signed change to today's used counter; a negative value grants quota. */
  @IsInt() @Min(-100_000) @Max(100_000) delta: number;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/**
 * Central AI operations for the super admin panel.
 *
 * Reads: usage analytics and quota overview. Writes: limit changes, controlled
 * adjustments and refunds. Every write requires a scoped re-authentication, a
 * written reason, the settings permission and an audit row — all enforced here
 * and in the service, never by the browser.
 */
@Controller('admin/ai')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
export class AiAdminController {
  constructor(
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService,
    private readonly aiAdmin: AiAdminService,
    private readonly aiStatus: AiStatusService,
    private readonly taskRouter: AiTaskRouterService,
    private readonly providerCredentials: AiProviderCredentialsService,
    private readonly spendBudget: AiTaskSpendBudgetService,
    private readonly observability: AiObservabilityService
  ) {}

  @Get('usage')
  async usage(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.aiAdmin.list(query);
  }

  @Get('usage/summary')
  async summary(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.aiAdmin.summary(query);
  }

  @Get('usage/facets')
  async facets(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.aiAdmin.facets();
  }

  /**
   * Read-only provider status. It makes no provider call and returns only
   * configuration, the two server-side gates and aggregate ledger timestamps —
   * never a key, a header, a payload or a teacher/student identity.
   */
  @Get('status')
  async status(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.aiStatus.status();
  }

  @Get('routing')
  async routing(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.taskRouter.adminView();
  }

  @Put('routing/:taskKey')
  async updateRouting(
    @CurrentPrincipal() principal: Principal,
    @Param('taskKey') taskKey: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_ROUTING, reauthToken);
    return this.taskRouter.save(principal.userId, taskKey, dto, ipOf(req));
  }

  /** Read-only, identity-free operational telemetry; never contacts providers. */
  @Get('observability')
  async observabilityDashboard(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.observability.dashboard();
  }

  @Get('cost-controls')
  async costControls(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.spendBudget.adminView();
  }

  @Put('cost-controls/prices')
  async updatePriceCard(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_ROUTING, reauthToken);
    return this.spendBudget.setPrice(principal.userId, dto, ipOf(req));
  }

  @Put('cost-controls/budgets/:taskKey')
  async updateTaskBudget(
    @CurrentPrincipal() principal: Principal,
    @Param('taskKey') taskKey: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_ROUTING, reauthToken);
    return this.spendBudget.setBudget(principal.userId, taskKey, dto, ipOf(req));
  }

  @Post('providers/cloudflare/setup')
  async setupCloudflareWorkersAi(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.setupCloudflareWorkersAi(principal.userId, dto, ipOf(req));
  }

  @Post('providers')
  async createProvider(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.createCustomProvider(principal.userId, dto, ipOf(req));
  }

  @Put('providers/:provider/cost-consent')
  async providerCostConsent(
    @CurrentPrincipal() principal: Principal,
    @Param('provider') provider: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.setCostConsent(principal.userId, provider, dto?.consented, dto?.reason, ipOf(req));
  }

  @Get('providers/credentials')
  async providerCredentialsList(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.providerCredentials.list();
  }

  @Post('providers/credentials')
  async providerCredentialCreate(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.create(principal.userId, dto, ipOf(req));
  }

  @Post('providers/credentials/:id/test')
  async providerCredentialTest(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.test(principal.userId, id, ipOf(req), dto?.reason);
  }

  @Post('providers/credentials/:id/activate')
  async providerCredentialActivate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.activate(principal.userId, id, ipOf(req), dto?.reason);
  }

  @Delete('providers/credentials/:id')
  async providerCredentialRemove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: any,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_CREDENTIALS, reauthToken);
    return this.providerCredentials.remove(principal.userId, id, ipOf(req), dto?.reason);
  }

  @Get('quotas')
  async quotas(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.aiAdmin.listQuotas(query);
  }

  @Get('quotas/:userId')
  async quotaDetail(@CurrentPrincipal() principal: Principal, @Param('userId') userId: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return this.aiAdmin.quotaDetail(userId);
  }

  @Put('quotas/:userId/limit')
  async setLimit(
    @CurrentPrincipal() principal: Principal,
    @Param('userId') userId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: SetLimitDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_QUOTA, reauthToken);
    const dailyLimit = dto.dailyLimit === undefined || dto.dailyLimit === null ? null : dto.dailyLimit;
    return this.aiAdmin.setLimit(principal.userId, userId, dailyLimit, dto.reason, ipOf(req));
  }

  @Post('quotas/:userId/adjust')
  async adjust(
    @CurrentPrincipal() principal: Principal,
    @Param('userId') userId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: AdjustQuotaDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_QUOTA, reauthToken);
    return this.aiAdmin.adjust(principal.userId, userId, dto.delta, dto.reason, ipOf(req));
  }

  @Post('usage/:eventId/refund')
  async refund(
    @CurrentPrincipal() principal: Principal,
    @Param('eventId') eventId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: QuotaReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.AI_QUOTA, reauthToken);
    return this.aiAdmin.refund(principal.userId, eventId, dto.reason, ipOf(req));
  }
}
