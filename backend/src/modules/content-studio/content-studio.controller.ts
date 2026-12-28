import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { PlatformAdminService } from '../admin/admin.service';
import { ContentStudioDashboardService } from './content-studio-dashboard.service';
import { ContentStudioGenerationService } from './content-studio-generation.service';
import { ContentStudioGatewayService } from './content-studio-gateway.service';
import { ContentStudioCredentialsService } from './content-studio-credentials.service';
import { ContentStudioCurriculumService } from './content-studio-curriculum.service';
import { ContentStudioQuotaService } from './content-studio-quota.service';
import { ContentStudioReviewService } from './content-studio-review.service';
import { ContentStudioSourcesService } from './content-studio-sources.service';

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/**
 * Xdars AI Content Studio — super-admin only.
 *
 * Every route sits behind SessionGuard + PermissionsGuard and re-checks the
 * platform-admin role in the database through PlatformAdminService; the
 * frontend menu is never the access control. Sensitive operations are written
 * to the audit trail by the services.
 */
@Controller('admin/content-studio')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
export class ContentStudioController {
  constructor(
    private readonly admin: PlatformAdminService,
    private readonly dashboard: ContentStudioDashboardService,
    private readonly sources: ContentStudioSourcesService,
    private readonly curriculum: ContentStudioCurriculumService,
    private readonly generation: ContentStudioGenerationService,
    private readonly review: ContentStudioReviewService,
    private readonly quota: ContentStudioQuotaService,
    private readonly gateway: ContentStudioGatewayService,
    private readonly credentials: ContentStudioCredentialsService
  ) {}

  private async actor(principal: Principal): Promise<string> {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return principal.userId;
  }

  // ------------------------------------------------------------- dashboard

  @Get('dashboard')
  async overview(@CurrentPrincipal() principal: Principal) {
    await this.actor(principal);
    return this.dashboard.dashboard();
  }

  @Get('activity')
  async activity(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.dashboard.activity(query);
  }

  // --------------------------------------------------------------- sources

  @Get('sources')
  async listSources(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.sources.list(query);
  }

  @Post('sources')
  async uploadSource(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.sources.upload(actor, body, { ip: ipOf(req) });
  }

  @Get('sources/:id')
  async getSource(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.actor(principal);
    return this.sources.get(id);
  }

  @Patch('sources/:id')
  async updateSource(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.sources.update(actor, id, body, { ip: ipOf(req) });
  }

  @Post('sources/:id/archive')
  async archiveSource(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.sources.archive(actor, id, { ip: ipOf(req) });
  }

  @Post('sources/:id/versions')
  async replaceVersion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.sources.replaceVersion(actor, id, body, { ip: ipOf(req) });
  }

  @Post('sources/:id/reprocess')
  async reprocess(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.sources.reprocess(actor, id, { ip: ipOf(req) });
  }

  @Get('sources/:id/pages')
  async sourcePages(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.sources.pages(id, query);
  }

  @Patch('sources/:id/pages/:pageId')
  async updatePage(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('pageId') pageId: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const actor = await this.actor(principal);
    return this.sources.updatePage(actor, id, pageId, body, { ip: ipOf(req) });
  }

  /** Private file metadata only; the bytes are never exposed through a URL. */
  @Get('sources/:id/file')
  async sourceFile(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.actor(principal);
    return this.sources.sourceFileMeta(id);
  }

  // ------------------------------------------------------------ curriculum

  @Get('curriculum')
  async curriculumList(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.curriculum.list(query);
  }

  @Post('curriculum')
  async curriculumCreate(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.curriculum.create(actor, body, ipOf(req));
  }

  @Patch('curriculum/:id')
  async curriculumUpdate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const actor = await this.actor(principal);
    return this.curriculum.update(actor, id, body, ipOf(req));
  }

  // ------------------------------------------------------------ generation

  @Post('generate')
  async generate(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.generation.create(actor, body, principal, { ip: ipOf(req) });
  }

  @Get('requests')
  async requests(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.generation.listRequests(query);
  }

  @Post('requests/:id/continue')
  async continueRequest(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.generation.continueRequest(actor, id, principal, { ip: ipOf(req) });
  }

  // --------------------------------------------------------------- review

  @Get('questions')
  async questions(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.review.listQuestions(query);
  }

  @Post('questions/batch-approve')
  async batchApprove(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.review.batchApprove(actor, body?.ids, { ip: ipOf(req) });
  }

  @Get('questions/:id')
  async questionDetail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.actor(principal);
    return this.review.detail(id);
  }

  @Patch('questions/:id')
  async editQuestion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.review.updateQuestion(actor, id, body, { ip: ipOf(req) });
  }

  @Post('questions/:id/approve')
  async approveQuestion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.review.approve(actor, id, { ip: ipOf(req) });
  }

  @Post('questions/:id/reject')
  async rejectQuestion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.review.reject(actor, id, body?.reason, { ip: ipOf(req) });
  }

  @Post('questions/:id/transfer')
  async transferQuestion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.review.transfer(actor, id, { ip: ipOf(req) });
  }

  @Get('bank')
  async bank(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.actor(principal);
    return this.review.bank(query);
  }

  // ---------------------------------------------------------- usage/config

  @Get('usage')
  async usage(@CurrentPrincipal() principal: Principal) {
    await this.actor(principal);
    return this.quota.summary();
  }

  @Get('settings')
  async settings(@CurrentPrincipal() principal: Principal) {
    await this.actor(principal);
    return this.quota.settings();
  }

  @Put('settings')
  async updateSettings(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.quota.updateSettings(actor, body || {}, ipOf(req));
  }

  @Get('providers')
  async providers(@CurrentPrincipal() principal: Principal) {
    await this.actor(principal);
    return { items: await this.gateway.providers(), active: await this.gateway.describe() };
  }

  // -------------------------------------------------- provider credentials

  @Get('providers/credentials')
  async listCredentials(@CurrentPrincipal() principal: Principal) {
    await this.actor(principal);
    return this.credentials.list();
  }

  @Post('providers/credentials')
  async createCredential(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.credentials.create(actor, body || {}, { ip: ipOf(req) });
  }

  @Post('providers/credentials/test')
  async testDraftCredential(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.credentials.testDraft(actor, body || {}, { ip: ipOf(req) });
  }

  @Patch('providers/credentials/:id')
  async updateCredential(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const actor = await this.actor(principal);
    return this.credentials.update(actor, id, body || {}, { ip: ipOf(req) });
  }

  @Post('providers/credentials/:id/test')
  async testStoredCredential(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.credentials.testStored(actor, id, { ip: ipOf(req) });
  }

  @Post('providers/credentials/:id/activate')
  async activateCredential(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.credentials.activate(actor, id, { ip: ipOf(req) });
  }

  @Delete('providers/credentials/:id')
  async deleteCredential(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const actor = await this.actor(principal);
    return this.credentials.remove(actor, id, { ip: ipOf(req) });
  }

  @Get('providers/credentials/:id/history')
  async credentialHistory(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.actor(principal);
    return this.credentials.history(id);
  }

  @Patch('providers/:provider')
  async updateProvider(
    @CurrentPrincipal() principal: Principal,
    @Param('provider') provider: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const actor = await this.actor(principal);
    return { items: await this.gateway.updateProvider(actor, provider, body || {}, ipOf(req)) };
  }
}
