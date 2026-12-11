import { Body, Controller, Get, Headers, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { AuditService } from '../audit/audit.service';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { PlatformAdminService } from '../admin/admin.service';
import { REAUTH_SCOPES, ReauthService } from '../admin/reauth.service';
import { TaxonomyService } from './taxonomy.service';

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

function requiredReason(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

/**
 * Curriculum taxonomy administration for the super admin panel.
 *
 * Every write is audited. Deactivating an entry is a sensitive operation (it
 * removes it from every teacher form) and therefore also requires a scoped
 * re-authentication and a written reason. Entries are never hard-deleted, so
 * existing question-bank and exam references keep resolving.
 */
@Controller('admin/taxonomy')
@UseGuards(SessionGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
export class TaxonomyAdminController {
  constructor(
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService,
    private readonly taxonomy: TaxonomyService,
    private readonly audit: AuditService
  ) {}

  @Get()
  async catalog(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    return { catalog: await this.taxonomy.catalog() };
  }

  // ------------------------------------------------------------------ grades

  @Post('grades')
  async createGrade(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    return this.write(principal, req, 'grade', 'created', body, () => this.taxonomy.createGrade(body));
  }

  @Patch('grades/:id')
  async updateGrade(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    await this.assertDestructive(principal, reauthToken, body);
    return this.write(principal, req, 'grade', 'updated', body, () => this.taxonomy.updateGrade(id, body), id);
  }

  // ---------------------------------------------------------------- subjects

  @Post('subjects')
  async createSubject(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    return this.write(principal, req, 'subject', 'created', body, () => this.taxonomy.createSubject(body));
  }

  @Patch('subjects/:id')
  async updateSubject(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    await this.assertDestructive(principal, reauthToken, body);
    return this.write(principal, req, 'subject', 'updated', body, () => this.taxonomy.updateSubject(id, body), id);
  }

  // ---------------------------------------------------------------- chapters

  @Post('chapters')
  async createChapter(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    return this.write(principal, req, 'chapter', 'created', body, () => this.taxonomy.createChapter(body));
  }

  @Patch('chapters/:id')
  async updateChapter(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    await this.assertDestructive(principal, reauthToken, body);
    return this.write(principal, req, 'chapter', 'updated', body, () => this.taxonomy.updateChapter(id, body), id);
  }

  // ------------------------------------------------------------------ topics

  @Post('topics')
  async createTopic(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    return this.write(principal, req, 'topic', 'created', body, () =>
      this.taxonomy.createTopic({ ...body, createdBy: principal.kind === 'user' ? principal.userId : null })
    );
  }

  @Patch('topics/:id')
  async updateTopic(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    await this.assertDestructive(principal, reauthToken, body);
    return this.write(principal, req, 'topic', 'updated', body, () => this.taxonomy.updateTopic(id, body), id);
  }

  // ------------------------------------------------------------------ fields

  @Post('fields')
  async createField(@CurrentPrincipal() principal: Principal, @Body() body: any, @Req() req: any) {
    return this.write(principal, req, 'field', 'created', body, () => this.taxonomy.createField(body));
  }

  @Patch('fields/:id')
  async updateField(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    await this.assertDestructive(principal, reauthToken, body);
    return this.write(principal, req, 'field', 'updated', body, () => this.taxonomy.updateField(id, body), id);
  }

  /**
   * Deactivation removes an entry from every teacher form, so it needs a fresh
   * confirmation and a written reason. A normal rename or reorder does not.
   */
  private async assertDestructive(principal: Principal, reauthToken: string, body: any): Promise<void> {
    if (body?.active !== false) return;
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TAXONOMY, reauthToken);
    requiredReason(body?.reason);
  }

  private async write(
    principal: Principal,
    req: any,
    entity: string,
    action: 'created' | 'updated',
    body: any,
    run: () => Promise<any>,
    entityId?: string
  ): Promise<any> {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.SETTINGS_MANAGE);
    const result = await run();
    const id = entityId || (result && result.id) || '';
    await this.audit.record({
      actorUserId: principal.userId,
      action: `admin.taxonomy.${entity}_${action}`,
      entity,
      entityId: String(id),
      metadata: {
        name: result && result.name ? String(result.name) : '',
        active: result && result.active != null ? result.active === true : null,
        fields: body && typeof body === 'object' ? Object.keys(body).filter((key) => key !== 'reason') : [],
        ...(body && body.reason ? { reason: String(body.reason).slice(0, 500) } : {})
      },
      ip: ipOf(req)
    });
    return result;
  }
}
