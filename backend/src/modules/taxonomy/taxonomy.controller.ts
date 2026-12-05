import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PlatformAdminService } from '../admin/admin.service';
import { PERMISSIONS } from '../admin/permissions';
import { TaxonomyService } from './taxonomy.service';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش فقط برای معلمان در دسترس است.');
  return principal.userId;
}

@Controller('taxonomy')
@UseGuards(SessionGuard)
export class TaxonomyController {
  constructor(
    private readonly taxonomy: TaxonomyService,
    private readonly admin: PlatformAdminService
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
  async createGrade(@CurrentPrincipal() principal: Principal, @Body() body: any) {
    await this.assertAdmin(principal);
    return this.taxonomy.createGrade(body);
  }

  @Patch('grades/:id')
  async updateGrade(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    await this.assertAdmin(principal);
    return this.taxonomy.updateGrade(id, body);
  }

  @Post('subjects')
  async createSubject(@CurrentPrincipal() principal: Principal, @Body() body: any) {
    await this.assertAdmin(principal);
    return this.taxonomy.createSubject(body);
  }

  @Patch('subjects/:id')
  async updateSubject(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    await this.assertAdmin(principal);
    return this.taxonomy.updateSubject(id, body);
  }

  @Post('chapters')
  async createChapter(@CurrentPrincipal() principal: Principal, @Body() body: any) {
    await this.assertAdmin(principal);
    return this.taxonomy.createChapter(body);
  }

  @Patch('chapters/:id')
  async updateChapter(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    await this.assertAdmin(principal);
    return this.taxonomy.updateChapter(id, body);
  }

  private async assertAdmin(principal: Principal): Promise<string> {
    const actor = teacherId(principal);
    const user = await this.admin.requirePermission(actor, PERMISSIONS.SETTINGS_MANAGE);
    return user.id;
  }
}
