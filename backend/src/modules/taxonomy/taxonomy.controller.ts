import { Body, Controller, Get, Headers, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { AuditService } from '../audit/audit.service';
import { PlatformAdminService } from '../admin/admin.service';
import { PERMISSIONS } from '../admin/permissions';
import { REAUTH_SCOPES, ReauthService } from '../admin/reauth.service';
import { TaxonomyService } from './taxonomy.service';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش فقط برای معلمان در دسترس است.');
  return principal.userId;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

@Controller('taxonomy')
@UseGuards(SessionGuard)
export class TaxonomyController {
  constructor(
    private readonly taxonomy: TaxonomyService,
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService,
    private readonly audit: AuditService
  ) {}

  /** The whole controlled vocabulary, read once per session by every form. */
  @Get()
  async catalog(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.taxonomy.catalog();
  }

  @Get('topics')
  async topics(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.taxonomy.listTopics(query?.subject, query?.q);
  }

  /** Any teacher may add a topic; an equivalent existing topic is reused. */
  @Post('topics')
  async addTopic(@CurrentPrincipal() principal: Principal, @Body() body: any) {
    const actor = teacherId(principal);
    const name = String(body?.name || '').trim();
    if (!name) throw errors.validation('نام مبحث را وارد کنید.');
    if (name.length > 160) throw errors.validation('نام مبحث بیش از حد طولانی است.');
    const subject = body?.subject ? await this.taxonomy.resolveSubject(body.subject) : null;
    const result = await this.taxonomy.ensureTopic(subject, name, actor);
    if (!result) throw errors.validation('نام مبحث معتبر نیست.');
    return { topic: result.topic, created: result.created };
  }

  // ------------------------------------------------------ admin-only catalog

  @Post('grades')
  async createGrade(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.adminWrite(principal, req, reauthToken, body, 'grade', 'created', () => this.taxonomy.createGrade(body));
  }

  @Patch('grades/:id')
  async updateGrade(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.adminWrite(principal, req, reauthToken, body, 'grade', 'updated', () => this.taxonomy.updateGrade(id, body));
  }

  @Post('subjects')
  async createSubject(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.adminWrite(principal, req, reauthToken, body, 'subject', 'created', () => this.taxonomy.createSubject(body));
  }

  @Patch('subjects/:id')
  async updateSubject(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.adminWrite(principal, req, reauthToken, body, 'subject', 'updated', () => this.taxonomy.updateSubject(id, body));
  }

  @Post('chapters')
  async createChapter(
    @CurrentPrincipal() principal: Principal,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.adminWrite(principal, req, reauthToken, body, 'chapter', 'created', () => this.taxonomy.createChapter(body));
  }

  @Patch('chapters/:id')
  async updateChapter(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.adminWrite(principal, req, reauthToken, body, 'chapter', 'updated', () => this.taxonomy.updateChapter(id, body));
  }

  /**
   * The catalog writes are the same sensitive operations the /admin/taxonomy
   * screen performs, so they follow the same policy here: every write is
   * audited, and deactivating an entry — which removes it from every teacher
   * form — additionally needs a scoped re-authentication and a written reason.
   * Keeping this copy of the rule in sync is what stops this legacy path from
   * being a way around the confirmation.
   */
  private async adminWrite(
    principal: Principal,
    req: any,
    reauthToken: string,
    body: any,
    entity: string,
    action: 'created' | 'updated',
    run: () => Promise<any>
  ): Promise<any> {
    const actor = await this.assertAdmin(principal);
    if (body && body.active === false) {
      await this.reauth.verify(actor, REAUTH_SCOPES.TAXONOMY, reauthToken);
      const note = String(body.reason == null ? '' : body.reason).trim();
      if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
    }
    const result = await run();
    await this.audit.record({
      actorUserId: actor,
      action: `admin.taxonomy.${entity}_${action}`,
      entity,
      entityId: String((result && result.id) || ''),
      metadata: {
        name: result && result.name ? String(result.name) : '',
        active: result && result.active != null ? result.active === true : null,
        source: 'legacy_taxonomy_route',
        ...(body && body.reason ? { reason: String(body.reason).slice(0, 500) } : {})
      },
      ip: ipOf(req)
    });
    return result;
  }

  private async assertAdmin(principal: Principal): Promise<string> {
    const actor = teacherId(principal);
    const user = await this.admin.requirePermission(actor, PERMISSIONS.SETTINGS_MANAGE);
    return user.id;
  }
}
