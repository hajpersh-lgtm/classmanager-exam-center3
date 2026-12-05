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
    const { draft: payload, warnings } = this.validate(body);
    const row = await this.questions.save({
      workspaceId,
      type: payload.type,
      payload,
      status: 'active',
      createdBy: actor
    });
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'question.created', entity: 'question', entityId: row.id });
    return { ...this.view(row), warnings };
  }

  @Patch('questions/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    const { draft: payload, warnings } = this.validate(Object.assign({}, row.payload, body));
    await this.questions.update({ id }, { payload, type: payload.type, updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.updated', entity: 'question', entityId: id });
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), warnings };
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
    const warnings: Array<{ code: string; path: string; message: string }> = [];
    for (const row of rows) {
      const { draft: payload, warnings: rowWarnings } = this.validate(row);
      rowWarnings.forEach((warning) => warnings.push(warning));
      const created = await this.questions.save({ workspaceId, type: payload.type, payload, status: 'active', createdBy: actor });
      saved.push(this.view(created));
    }
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'questions.imported', entity: 'question', metadata: { count: saved.length } });
    return { created: saved.length, questions: saved, warnings };
  }

  private validate(input: any) {
    const draft = shared.schema.normalizeQuestionDraft(input);
    const problems = shared.schema.validateQuestionDraft(draft);
    if (problems.length) throw errors.validation(problems[0], problems);
    if (input && input.id) draft.clientId = String(input.id).slice(0, 64);
    const media = this.mediaAssets(input);
    if (media.assets.length) draft.assets = media.assets;
    return { draft, warnings: media.warnings };
  }

  /**
   * Inline question images carried by a CMQ package. The offline app keeps the
   * same bounded set (8 files, 200 KB each, 1.5 MB total) so a package image
   * travels with its question. Anything the server cannot store is reported in
   * `warnings` — an image is never dropped silently — and bytes whose signature
   * contradicts the declared type are rejected outright.
   */
  private mediaAssets(input: any) {
    const all = Array.isArray(input && input.assets) ? input.assets : [];
    const warnings: Array<{ code: string; path: string; message: string }> = [];
    if (all.length > 8) {
      warnings.push({ code: 'ASSET_LIMIT', path: '', message: 'حداکثر ۸ تصویر برای هر سؤال منتقل می‌شود.' });
    }
    const out: Array<{ path: string; mime: string; size: number; dataUrl: string }> = [];
    let total = 0;
    for (const row of all.slice(0, 8)) {
      if (!row || typeof row !== 'object') continue;
      const path = String(row.path || '').slice(0, 180);
      const label = path || 'بدون نام';
      const mime = String(row.mime || '');
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) {
        warnings.push({ code: 'ASSET_UNSUPPORTED', path, message: `تصویر «${label}» فرمت پشتیبانی‌شده‌ای ندارد و منتقل نشد.` });
        continue;
      }
      const dataUrl = typeof row.dataUrl === 'string' ? row.dataUrl : '';
      const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!match) {
        warnings.push({ code: 'ASSET_INVALID', path, message: `داده تصویر «${label}» معتبر نیست و منتقل نشد.` });
        continue;
      }
      if (`image/${match[1]}` !== mime) {
        throw errors.validation(`فرمت اعلام‌شده تصویر «${label}» با محتوای آن هم‌خوان نیست.`);
      }
      if (!this.imageSignatureMatches(mime, match[2])) {
        throw errors.validation(`محتوای فایل تصویر «${label}» با فرمت اعلام‌شده هم‌خوان نیست.`);
      }
      if (dataUrl.length > 280 * 1024 || total + dataUrl.length > 1.6 * 1024 * 1024) {
        warnings.push({ code: 'ASSET_TOO_LARGE', path, message: `تصویر «${label}» از سقف حجم مجاز بزرگ‌تر است و منتقل نشد.` });
        continue;
      }
      total += dataUrl.length;
      out.push({
        path,
        mime,
        size: Number(row.size) || 0,
        dataUrl
      });
    }
    return { assets: out, warnings };
  }

  /** Rejects a data URL whose leading bytes are not a real image of that type. */
  private imageSignatureMatches(mime: string, base64: string): boolean {
    const header = Buffer.from(base64.slice(0, 32), 'base64');
    if (mime === 'image/png') {
      return header.length >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a;
    }
    if (mime === 'image/jpeg') {
      return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    }
    if (mime === 'image/gif') {
      return header.length >= 6 && header.subarray(0, 6).toString('latin1').startsWith('GIF8');
    }
    if (mime === 'image/webp') {
      return header.length >= 12 && header.subarray(0, 4).toString('latin1') === 'RIFF' && header.subarray(8, 12).toString('latin1') === 'WEBP';
    }
    return false;
  }

  private view(row: Question) {
    return { id: row.id, workspaceId: row.workspaceId, status: row.status, createdAt: row.createdAt, ...row.payload };
  }
}
