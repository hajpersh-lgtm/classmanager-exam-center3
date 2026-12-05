import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Question, QuestionReport, User } from '../../database/entities';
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
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(QuestionReport) private readonly reports: Repository<QuestionReport>,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  // ------------------------------------------------------------ personal bank

  @Get('workspaces/:workspaceId/questions')
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, string>
  ) {
    await this.access.requireMember(userId(principal), workspaceId);
    const qb = this.questions
      .createQueryBuilder('q')
      .where('q.workspace_id = :workspaceId', { workspaceId })
      .andWhere("q.status = 'active'");
    this.applyFilters(qb, query);
    const rows = await qb.orderBy('q.created_at', 'DESC').getMany();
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
      visibility: 'private',
      publishStatus: 'private',
      bankVersion: 1,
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
    // A rejected question stays out of the shared bank until the teacher
    // explicitly publishes it again; a published question keeps its status.
    const rejected = row.publishStatus === 'rejected';
    await this.questions.update(
      { id },
      {
        payload,
        type: payload.type,
        visibility: rejected ? 'private' : row.visibility,
        publishStatus: rejected ? 'private' : row.publishStatus,
        moderationNote: rejected ? '' : row.moderationNote,
        bankVersion: (row.bankVersion || 1) + 1,
        updatedAt: new Date()
      }
    );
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
      visibility: 'private',
      publishStatus: 'private',
      sourceQuestionId: row.id,
      bankVersion: 1,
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
    // Archiving also withdraws the question from the shared bank. Published
    // exam snapshots are independent rows, so they are never affected.
    await this.questions.update(
      { id },
      { status: 'archived', visibility: 'private', publishStatus: 'private', sharedAt: null, updatedAt: new Date() }
    );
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
      const created = await this.questions.save({
        workspaceId,
        type: payload.type,
        payload,
        status: 'active',
        visibility: 'private',
        publishStatus: 'private',
        bankVersion: 1,
        createdBy: actor
      });
      saved.push(this.view(created));
    }
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'questions.imported', entity: 'question', metadata: { count: saved.length } });
    return { created: saved.length, questions: saved, warnings };
  }

  // -------------------------------------------------------------- shared bank

  /** The cross-workspace bank: only published, active questions, sanitized. */
  @Get('questions/shared')
  async listShared(
    @CurrentPrincipal() principal: Principal,
    @Query() query: Record<string, string>
  ) {
    userId(principal);
    const qb = this.questions
      .createQueryBuilder('q')
      .where("q.status = 'active'")
      .andWhere("q.visibility = 'shared'")
      .andWhere("q.publish_status = 'published'");
    this.applyFilters(qb, query);
    const limit = Math.min(Math.max(Number(query?.limit) || 60, 1), 100);
    const rows = await qb
      .orderBy('q.shared_at', 'DESC', 'NULLS LAST')
      .addOrderBy('q.created_at', 'DESC')
      .take(limit)
      .getMany();
    const imported = await this.importedSourceIds(query?.workspaceId, userId(principal));
    // List payloads stay light: inline images are only returned by the detail
    // route, so a page of shared questions never carries megabytes of base64.
    return rows.map((row) => this.sharedView(row, imported.has(row.id), false));
  }

  @Get('questions/shared/:id')
  async getShared(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    userId(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (!row || row.status !== 'active' || row.visibility !== 'shared' || row.publishStatus !== 'published') {
      throw errors.notFound('سؤال اشتراکی پیدا نشد.');
    }
    const imported = await this.importedSourceIds(query?.workspaceId, userId(principal));
    return this.sharedView(row, imported.has(row.id), true);
  }

  /** Copies a published shared question into a workspace's personal bank. */
  @Post('workspaces/:workspaceId/questions/from-shared/:id')
  async importShared(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const source = await this.questions.findOne({ where: { id } });
    if (!source || source.status !== 'active' || source.visibility !== 'shared' || source.publishStatus !== 'published') {
      throw errors.notFound('سؤال اشتراکی پیدا نشد.');
    }
    const existing = await this.questions.findOne({ where: { workspaceId, sourceQuestionId: id, status: 'active' } });
    if (existing) return { ...this.view(existing), alreadyImported: true };
    const payload: any = JSON.parse(JSON.stringify(source.payload || {}));
    delete payload.clientId;
    const copy = await this.questions.save({
      workspaceId,
      type: source.type,
      payload,
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      sourceQuestionId: id,
      bankVersion: 1,
      createdBy: actor
    });
    await this.audit.record({
      workspaceId,
      actorUserId: actor,
      action: 'question.imported_shared',
      entity: 'question',
      entityId: copy.id,
      metadata: { sourceId: id }
    });
    return { ...this.view(copy), alreadyImported: false };
  }

  // ------------------------------------------------------------- publication

  @Post('questions/:id/publish')
  async publish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    if (row.status !== 'active') throw errors.conflict('سؤال بایگانی‌شده قابل انتشار نیست.');
    const normalized = shared.schema.normalizeQuestionDraft(row.payload);
    const problems = shared.schema.validateQuestionDraft(normalized);
    if (problems.length) throw errors.validation(problems[0], problems);
    await this.questions.update(
      { id },
      {
        visibility: 'shared',
        publishStatus: 'published',
        sharedAt: new Date(),
        sharedBy: actor,
        moderationNote: '',
        updatedAt: new Date()
      }
    );
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.published', entity: 'question', entityId: id });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  @Post('questions/:id/unpublish')
  async unpublish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    await this.questions.update(
      { id },
      { visibility: 'private', publishStatus: 'private', sharedAt: null, sharedBy: null, updatedAt: new Date() }
    );
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.unpublished', entity: 'question', entityId: id });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  // --------------------------------------------------------- reports/moderation

  @Post('questions/:id/report')
  async report(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const actor = userId(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (!row || row.status !== 'active') throw errors.notFound('سؤال پیدا نشد.');
    if (row.visibility !== 'shared' || row.publishStatus !== 'published') {
      throw errors.validation('فقط سؤال‌های منتشرشده در بانک اشتراکی قابل گزارش هستند.');
    }
    const existing = await this.reports.findOne({ where: { questionId: id, reporterUserId: actor } });
    if (existing) return { ok: true, alreadyReported: true, reportCount: row.reportCount || 0 };
    await this.reports.save({
      questionId: id,
      reporterUserId: actor,
      workspaceId: null,
      reason: String(body?.reason || '').slice(0, 60),
      note: String(body?.note || '').slice(0, 1000),
      status: 'open'
    });
    await this.questions.increment({ id }, 'reportCount', 1);
    await this.audit.record({ actorUserId: actor, action: 'question.reported', entity: 'question', entityId: id });
    const updated = await this.questions.findOneOrFail({ where: { id } });
    return { ok: true, alreadyReported: false, reportCount: updated.reportCount || 0 };
  }

  /** Platform-admin review queue. Teachers never reach this route. */
  @Get('questions/reports')
  async listReports(@CurrentPrincipal() principal: Principal) {
    await this.assertAdmin(principal);
    const reports = await this.reports.find({ where: { status: 'open' }, order: { createdAt: 'DESC' }, take: 100 });
    const ids = Array.from(new Set(reports.map((row) => row.questionId)));
    const rows = ids.length ? await this.questions.findByIds(ids) : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    return reports.map((report) => {
      const question = byId.get(report.questionId);
      return {
        id: report.id,
        questionId: report.questionId,
        reason: report.reason,
        note: report.note,
        createdAt: report.createdAt,
        publishStatus: question ? question.publishStatus : null,
        question: question ? this.sharedView(question, false, true) : null
      };
    });
  }

  @Post('questions/:id/moderate')
  async moderate(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const actor = await this.assertAdmin(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const action = String(body?.action || '');
    if (action !== 'reject' && action !== 'restore') throw errors.validation('عملیات بازبینی معتبر نیست.');
    const note = String(body?.note || '').slice(0, 1000);
    if (action === 'reject') {
      await this.questions.update({ id }, { publishStatus: 'rejected', moderationNote: note, updatedAt: new Date() });
      await this.reports.update(
        { questionId: id, status: 'open' },
        { status: 'resolved', resolvedBy: actor, resolvedAt: new Date() }
      );
    } else {
      await this.questions.update(
        { id },
        { visibility: 'shared', publishStatus: 'published', moderationNote: '', updatedAt: new Date() }
      );
      await this.reports.update(
        { questionId: id, status: 'open' },
        { status: 'dismissed', resolvedBy: actor, resolvedAt: new Date() }
      );
    }
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: action === 'reject' ? 'question.moderated.rejected' : 'question.moderated.restored',
      entity: 'question',
      entityId: id
    });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  // ------------------------------------------------------------------ helpers

  private async assertAdmin(principal: Principal): Promise<string> {
    const actor = userId(principal);
    const user = await this.users.findOne({ where: { id: actor } });
    if (!user || user.isPlatformAdmin !== true) throw errors.forbidden('این بخش فقط برای مدیر پلتفرم در دسترس است.');
    return actor;
  }

  /** Shared, combinable filters over the normalized question payload. */
  private applyFilters(qb: any, query: Record<string, string>) {
    const text = String(query?.q || query?.search || '').trim();
    if (text) qb.andWhere("q.payload->>'text' ILIKE :search", { search: `%${text}%` });
    const fields: Array<[string, string]> = [
      ['subject', 'subject'],
      ['grade', 'grade'],
      ['chapter', 'chapter'],
      ['topic', 'topic'],
      ['difficulty', 'difficulty']
    ];
    for (const [param, field] of fields) {
      const value = String(query?.[param] || '').trim();
      if (value) qb.andWhere(`q.payload->>'${field}' = :${param}`, { [param]: value });
    }
    const type = String(query?.type || '').trim();
    if (type) qb.andWhere('q.type = :type', { type });
    const tag = String(query?.tag || '').trim();
    if (tag) qb.andWhere("q.payload->'tags' @> CAST(:tag AS jsonb)", { tag: JSON.stringify([tag]) });
    return qb;
  }

  private async importedSourceIds(workspaceId: string | undefined, actor: string): Promise<Set<string>> {
    if (!workspaceId) return new Set();
    try {
      await this.access.requireMember(actor, workspaceId);
    } catch (error) {
      return new Set();
    }
    const rows = await this.questions
      .createQueryBuilder('q')
      .select('q.source_question_id', 'source')
      .where('q.workspace_id = :workspaceId', { workspaceId })
      .andWhere("q.status = 'active'")
      .andWhere('q.source_question_id IS NOT NULL')
      .getRawMany();
    return new Set(rows.map((row) => row.source));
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
    const payload = (row.payload || {}) as any;
    // The row owns identity/ownership/workflow; a restored payload may carry
    // stale copies of those keys, so the authoritative values come last.
    return {
      ...payload,
      id: row.id,
      workspaceId: row.workspaceId,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      points: Number(payload.points) > 0 ? Number(payload.points) : 1,
      visibility: row.visibility || 'private',
      publishStatus: row.publishStatus || 'private',
      sharedAt: row.sharedAt,
      reportCount: row.reportCount || 0,
      sourceQuestionId: row.sourceQuestionId,
      bankVersion: row.bankVersion || 1
    };
  }

  /**
   * A shared question as another workspace may see it: the academic content and
   * the answer key, but never the owning workspace id, the author id or any
   * moderation note.
   */
  private sharedView(row: Question, imported: boolean, includeAssets = false) {
    const payload = (row.payload || {}) as any;
    return {
      id: row.id,
      type: row.type,
      text: payload.text || '',
      subject: payload.subject || '',
      grade: payload.grade || '',
      chapter: payload.chapter || '',
      topic: payload.topic || '',
      skill: payload.skill || '',
      difficulty: payload.difficulty || '',
      tags: Array.isArray(payload.tags) ? payload.tags : [],
      points: Number(payload.points) > 0 ? Number(payload.points) : 1,
      options: payload.options || [],
      correct: payload.correct,
      correctIndexes: payload.correctIndexes || [],
      pairs: payload.pairs || [],
      shuffleRight: payload.shuffleRight === true,
      numericAnswer: payload.numericAnswer,
      tolerance: payload.tolerance,
      caseSensitive: payload.caseSensitive,
      accepted: payload.accepted,
      acceptedAnswers: payload.acceptedAnswers || [],
      explanation: payload.explanation || '',
      mediaUrl: payload.mediaUrl || '',
      ...(includeAssets ? { assets: payload.assets || [] } : {}),
      sharedAt: row.sharedAt,
      reportCount: row.reportCount || 0,
      imported
    };
  }
}
