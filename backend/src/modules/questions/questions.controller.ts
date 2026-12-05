import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Question } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';

function userId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

@Controller()
@UseGuards(SessionGuard)
export class QuestionsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(Question) private readonly questions: Repository<Question>
  ) {}

  @Get('workspaces/:workspaceId/questions')
  async list(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireMember(userId(principal), workspaceId);
    const rows = await this.questions.find({ where: { workspaceId, status: 'active' }, order: { createdAt: 'DESC' } });
    return rows.map((row) => this.view(row));
  }

  @Post('workspaces/:workspaceId/questions')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const payload = this.validate(body);
    const row = await this.questions.save({
      workspaceId,
      type: payload.type,
      payload,
      status: 'active',
      createdBy: actor
    });
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'question.created', entity: 'question', entityId: row.id });
    return this.view(row);
  }

  @Patch('questions/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    const payload = this.validate(Object.assign({}, row.payload, body));
    await this.questions.update({ id }, { payload, type: payload.type, updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.updated', entity: 'question', entityId: id });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  /** Copies a bank question with every option, media and answer key intact. */
  @Post('questions/:id/duplicate')
  async duplicate(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    const payload: any = JSON.parse(JSON.stringify(row.payload || {}));
    delete payload.clientId;
    const copy = await this.questions.save({
      workspaceId: row.workspaceId,
      type: row.type,
      payload,
      status: 'active',
      createdBy: actor
    });
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: 'question.duplicated',
      entity: 'question',
      entityId: copy.id,
      metadata: { sourceId: row.id }
    });
    return this.view(copy);
  }

  @Delete('questions/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    await this.questions.update({ id }, { status: 'archived', updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.archived', entity: 'question', entityId: id });
    return { ok: true };
  }

  @Post('workspaces/:workspaceId/questions/import')
  async importMany(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const rows: any[] = Array.isArray(body?.questions) ? body.questions : [];
    if (!rows.length) throw errors.validation('فهرست سؤال‌ها خالی است.');
    if (rows.length > 500) throw errors.validation('حداکثر ۵۰۰ سؤال در هر بار وارد کردن.');
    const saved: any[] = [];
    for (const row of rows) {
      const payload = this.validate(row);
      const created = await this.questions.save({ workspaceId, type: payload.type, payload, status: 'active', createdBy: actor });
      saved.push(this.view(created));
    }
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'questions.imported', entity: 'question', metadata: { count: saved.length } });
    return { created: saved.length, questions: saved };
  }

  private validate(input: any) {
    const draft = shared.schema.normalizeQuestionDraft(input);
    const problems = shared.schema.validateQuestionDraft(draft);
    if (problems.length) throw errors.validation(problems[0], problems);
    if (input && input.id) draft.clientId = String(input.id).slice(0, 64);
    const assets = this.mediaAssets(input);
    if (assets.length) draft.assets = assets;
    return draft;
  }

  /**
   * Inline question images carried by a CMQ package. The offline app keeps the
   * same bounded set (8 files, 200 KB each, 1.5 MB total) so a package image
   * travels with its question instead of being dropped.
   */
  private mediaAssets(input: any) {
    const rows = Array.isArray(input && input.assets) ? input.assets.slice(0, 8) : [];
    const out: Array<{ path: string; mime: string; size: number; dataUrl: string }> = [];
    let total = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const mime = String(row.mime || '');
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) continue;
      const dataUrl = typeof row.dataUrl === 'string' ? row.dataUrl : '';
      if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) continue;
      if (dataUrl.length > 280 * 1024 || total + dataUrl.length > 1.6 * 1024 * 1024) continue;
      total += dataUrl.length;
      out.push({
        path: String(row.path || '').slice(0, 180),
        mime,
        size: Number(row.size) || 0,
        dataUrl
      });
    }
    return out;
  }

  private view(row: Question) {
    return { id: row.id, workspaceId: row.workspaceId, status: row.status, createdAt: row.createdAt, ...row.payload };
  }
}
