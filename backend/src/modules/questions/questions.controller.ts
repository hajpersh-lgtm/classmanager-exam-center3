import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ContentDuplicate, Question, QuestionReport, User, Workspace } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { questionContentHash } from '../../common/content-hash';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { PlatformAdminService } from '../admin/admin.service';
import { PERMISSIONS } from '../admin/permissions';
import { DuplicatesService } from '../duplicates/duplicates.service';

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
    private readonly taxonomy: TaxonomyService,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(QuestionReport) private readonly reports: Repository<QuestionReport>,
    @InjectRepository(ContentDuplicate) private readonly duplicates: Repository<ContentDuplicate>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly duplicatesService: DuplicatesService,
    private readonly admin: PlatformAdminService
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
    // A paged request gets an envelope; the plain call keeps returning an array
    // so every existing screen (and old client) keeps working unchanged.
    if (this.isPaged(query)) return this.pagedResult(qb, query, (row) => this.view(row, false));
    this.applySort(qb, query);
    const rows = await qb.getMany();
    // Inline images are heavy; a list row carries only their count.
    return rows.map((row) => this.view(row, false));
  }

  @Post('workspaces/:workspaceId/questions')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const { draft: payload, warnings, searchText } = await this.validate(body, actor);
    const contentHash = questionContentHash(payload);
    const row = await this.questions.save({
      workspaceId,
      type: payload.type,
      payload,
      searchText,
      contentHash,
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      bankVersion: 1,
      createdBy: actor
    });
    const duplicate = await this.findDuplicate(workspaceId, contentHash, row.id);
    if (duplicate) await this.recordDuplicate(contentHash, duplicate, row, workspaceId);
    else await this.recordNearDuplicate(row);
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'question.created', entity: 'question', entityId: row.id });
    return { ...this.view(row), warnings, duplicateOf: this.duplicateView(duplicate) };
  }

  @Patch('questions/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    const admin = await this.admin.superAdminOrNull(actor);
    if (!admin) await this.access.requireManager(actor, row.workspaceId);
    const { draft: payload, warnings, searchText } = await this.validate(Object.assign({}, row.payload, body), actor);
    // A rejected question stays out of the shared bank until the teacher
    // explicitly publishes it again; a published question keeps its status.
    const rejected = row.publishStatus === 'rejected';
    const contentHash = questionContentHash(payload);
    await this.questions.update(
      { id },
      {
        payload,
        searchText,
        contentHash,
        type: payload.type,
        visibility: rejected ? 'private' : row.visibility,
        publishStatus: rejected ? 'private' : row.publishStatus,
        moderationNote: rejected ? '' : row.moderationNote,
        bankVersion: (row.bankVersion || 1) + 1,
        updatedAt: new Date()
      }
    );
    const duplicate = await this.findDuplicate(row.workspaceId, contentHash, id);
    if (duplicate) await this.recordDuplicate(contentHash, duplicate, { id }, row.workspaceId);
    else await this.recordNearDuplicate(await this.questions.findOneOrFail({ where: { id } }));
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: admin ? 'question.updated_by_admin' : 'question.updated',
      entity: 'question',
      entityId: id
    });
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), warnings, duplicateOf: this.duplicateView(duplicate) };
  }

  /** Copies a bank question with every option, media and answer key intact. */
  @Post('questions/:id/duplicate')
  async duplicate(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    const admin = await this.admin.superAdminOrNull(actor);
    if (!admin) await this.access.requireManager(actor, row.workspaceId);
    const payload: any = JSON.parse(JSON.stringify(row.payload || {}));
    delete payload.clientId;
    Object.assign(payload, shared.taxonomy.classification(payload));
    const copy = await this.questions.save({
      workspaceId: row.workspaceId,
      type: row.type,
      payload,
      searchText: shared.taxonomy.searchText(payload),
      contentHash: questionContentHash(payload),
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
    const admin = await this.admin.superAdminOrNull(actor);
    if (!admin) await this.access.requireManager(actor, row.workspaceId);
    // Archiving also withdraws the question from the shared bank. Published
    // exam snapshots are independent rows, so they are never affected.
    await this.questions.update(
      { id },
      { status: 'archived', visibility: 'private', publishStatus: 'private', sharedAt: null, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: admin ? 'question.archived_by_admin' : 'question.archived',
      entity: 'question',
      entityId: id
    });
    return { ok: true };
  }

  /** Batch lookup for an exam's chosen questions (never the whole bank). */
  @Post('workspaces/:workspaceId/questions/lookup')
  async lookup(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    await this.access.requireMember(userId(principal), workspaceId);
    const ids: string[] = Array.isArray(body?.ids)
      ? body.ids.filter(isUuid).slice(0, 300)
      : [];
    if (!ids.length) return [];
    const rows = await this.questions.find({ where: { workspaceId, id: In(ids), status: 'active' } });
    return rows.map((row) => this.view(row, false));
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
      const { draft: payload, warnings: rowWarnings, searchText } = await this.validate(row, actor);
      rowWarnings.forEach((warning) => warnings.push(warning));
      const created = await this.questions.save({
        workspaceId,
        type: payload.type,
        payload,
        searchText,
        contentHash: questionContentHash(payload),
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
    const imported = await this.importedSourceIds(query?.workspaceId, userId(principal));
    // List payloads stay light: inline images are only returned by the detail
    // route, so a page of shared questions never carries megabytes of base64.
    if (this.isPaged(query)) {
      const { page, pageSize } = this.paging(query);
      const total = await qb.getCount();
      this.applySharedSort(qb, query);
      const rows = await qb.skip((page - 1) * pageSize).take(pageSize).getMany();
      const designers = await this.designerNames(rows);
      return {
        items: rows.map((row) => this.sharedView(row, imported.has(row.id), false, designers)),
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
      };
    }
    const limit = Math.min(Math.max(Number(query?.limit) || 60, 1), 100);
    this.applySharedSort(qb, query);
    const rows = await qb.take(limit).getMany();
    const designers = await this.designerNames(rows);
    return rows.map((row) => this.sharedView(row, imported.has(row.id), false, designers));
  }

  @Get('questions/shared/:id')
  async getShared(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    userId(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (!row || row.status !== 'active' || row.visibility !== 'shared' || row.publishStatus !== 'published') {
      throw errors.notFound('سؤال اشتراکی پیدا نشد.');
    }
    const imported = await this.importedSourceIds(query?.workspaceId, userId(principal));
    return this.sharedView(row, imported.has(row.id), true, await this.designerNames([row]));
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
    Object.assign(payload, shared.taxonomy.classification(payload));
    const copy = await this.questions.save({
      workspaceId,
      type: source.type,
      payload,
      searchText: shared.taxonomy.searchText(payload),
      contentHash: questionContentHash(payload),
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
    // The public bank never holds the same question twice: an exact repeat of
    // an already published question stays out of it, while the teacher's own
    // row is untouched in their personal bank.
    const hash = row.contentHash || questionContentHash(row.payload);
    const publishedRepeat = await this.duplicatesService.publishedDuplicate(hash, id);
    if (publishedRepeat) {
      await this.duplicatesService.record({
        kind: 'question',
        contentHash: hash,
        canonicalId: publishedRepeat.id,
        duplicateId: id,
        workspaceId: row.workspaceId,
        status: 'auto_removed',
        reason: 'exact',
        metadata: { surface: 'public_bank' }
      });
      throw errors.conflict(
        'این سؤال با سؤال منتشرشده‌ای در بانک اشتراکی یکسان است و به بانک عمومی اضافه نشد. سؤال شما در بانک شخصی حفظ شده است.'
      );
    }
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
    await this.admin.requirePermission(userId(principal), PERMISSIONS.REPORTS_MANAGE);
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

  /**
   * One bank question with its inline images. List rows stay light (count only),
   * so this is the route the card uses when the teacher asks to see the images.
   */
  @Get('questions/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row || row.status !== 'active') throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    if (!(await this.admin.superAdminOrNull(actor))) {
      await this.access.requireMember(actor, row.workspaceId);
    }
    return this.view(row, true);
  }

  @Post('questions/:id/moderate')
  async moderate(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const actor = admin.id;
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

  // ------------------------------------------------- super-admin question bank

  /** Every teacher's questions, with the owning workspace and teacher. */
  @Get('admin/questions')
  async adminList(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const qb = this.questions.createQueryBuilder('q');
    const status = String(query?.status || 'active');
    if (status !== 'all') qb.andWhere('q.status = :status', { status });
    const workspaceId = String(query?.workspaceId || '').trim();
    if (workspaceId) qb.andWhere('q.workspace_id = :workspaceId', { workspaceId });
    const visibility = String(query?.visibility || '').trim();
    if (['private', 'shared'].includes(visibility)) qb.andWhere('q.visibility = :visibility', { visibility });
    const text = shared.taxonomy.normalizeTopic(query?.q || '');
    if (text) qb.andWhere('q.search_text LIKE :search', { search: `%${text}%` });
    qb.orderBy('q.updated_at', 'DESC').take(200);
    const rows = await qb.getMany();
    const owners = await this.ownerInfo(rows.map((row) => row.workspaceId));
    return rows.map((row) => ({ ...this.view(row, false), owner: owners.get(row.workspaceId) || null }));
  }

  @Get('admin/questions/:id')
  async adminDetail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const owners = await this.ownerInfo([row.workspaceId]);
    return { ...this.view(row, true), owner: owners.get(row.workspaceId) || null };
  }

  /** Edit any teacher's question. Published exam snapshots stay untouched. */
  @Patch('admin/questions/:id')
  async adminUpdate(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const { draft: payload, warnings, searchText } = await this.validate(Object.assign({}, row.payload, body), admin.id);
    await this.questions.update(
      { id },
      { payload, searchText, type: payload.type, bankVersion: (row.bankVersion || 1) + 1, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.updated_by_admin',
      entity: 'question',
      entityId: id
    });
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), warnings };
  }

  /** Archive any teacher's question (soft delete; snapshots are independent). */
  @Delete('admin/questions/:id')
  async adminArchive(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    await this.questions.update(
      { id },
      { status: 'archived', visibility: 'private', publishStatus: 'private', sharedAt: null, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.archived_by_admin',
      entity: 'question',
      entityId: id
    });
    return { ok: true };
  }

  @Post('admin/questions/:id/share')
  async adminShare(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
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
        sharedBy: admin.id,
        moderationNote: '',
        updatedAt: new Date()
      }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.published_by_admin',
      entity: 'question',
      entityId: id
    });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  @Post('admin/questions/:id/unshare')
  async adminUnshare(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    await this.questions.update(
      { id },
      { visibility: 'private', publishStatus: 'private', sharedAt: null, sharedBy: null, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.unpublished_by_admin',
      entity: 'question',
      entityId: id
    });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  /** Move a question to another teacher's bank; always audited. */
  @Post('admin/questions/:id/owner')
  async adminChangeOwner(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const workspaceId = String(body?.workspaceId || '').trim();
    if (!workspaceId) throw errors.validation('فضای کاری مقصد را انتخاب کنید.');
    const workspace = await this.workspaces.findOne({ where: { id: workspaceId } });
    if (!workspace) throw errors.notFound('فضای کاری مقصد پیدا نشد.');
    const previous = row.workspaceId;
    await this.questions.update({ id }, { workspaceId, updatedAt: new Date() });
    await this.audit.record({
      workspaceId,
      actorUserId: admin.id,
      action: 'question.owner_changed_by_admin',
      entity: 'question',
      entityId: id,
      metadata: { from: previous, to: workspaceId }
    });
    const owners = await this.ownerInfo([workspaceId]);
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), owner: owners.get(workspaceId) || null };
  }

  /** Workspace/teacher identity for a set of question owners. */
  private async ownerInfo(workspaceIds: string[]) {
    const ids = Array.from(new Set(workspaceIds.filter(Boolean)));
    if (!ids.length) return new Map<string, any>();
    const workspaces = await this.workspaces.findByIds(ids);
    const ownerIds = workspaces.map((row) => row.ownerUserId).filter((id): id is string => !!id);
    const users = ownerIds.length ? await this.users.findByIds(ownerIds) : [];
    const userById = new Map(users.map((row) => [row.id, row]));
    return new Map(
      workspaces.map((workspace) => [
        workspace.id,
        {
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          workspaceStatus: workspace.status,
          teacherEmail: workspace.ownerUserId ? userById.get(workspace.ownerUserId)?.email || '' : '',
          teacherName: workspace.ownerUserId ? userById.get(workspace.ownerUserId)?.name || '' : ''
        }
      ])
    );
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Shared, combinable filters. Text search and every classification filter run
   * on normalized keys, so "كسرها" matches "کسرها" and extra spaces never hide a
   * question. All work happens in SQL — the browser only receives one page.
   */
  private applyFilters(qb: any, query: Record<string, string>) {
    const text = shared.taxonomy.normalizeTopic(query?.q || query?.search || '');
    if (text) qb.andWhere('q.search_text LIKE :search', { search: `%${text}%` });
    const fields: Array<[string, string]> = [
      ['grade', 'gradeKey'],
      ['subject', 'subjectKey'],
      ['chapter', 'chapterKey'],
      ['topic', 'topicKey'],
      ['difficulty', 'difficultyKey']
    ];
    for (const [param, key] of fields) {
      const value = shared.taxonomy.normalizeTopic(query?.[param] || '');
      if (value) qb.andWhere(`q.payload->>'${key}' = :${param}`, { [param]: value });
    }
    const type = String(query?.type || '').trim();
    if (type) qb.andWhere('q.type = :type', { type });
    const tag = String(query?.tag || '').trim();
    if (tag) qb.andWhere("q.payload->'tags' @> CAST(:tag AS jsonb)", { tag: JSON.stringify([tag]) });
    return qb;
  }

  private isPaged(query: Record<string, string>) {
    return query?.page != null || query?.pageSize != null;
  }

  private paging(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const requested = Math.floor(Number(query?.pageSize) || 20);
    const pageSize = Math.min(Math.max(requested, 1), 100);
    return { page, pageSize };
  }

  private applySort(qb: any, query: Record<string, string>) {
    const sort = String(query?.sort || 'newest');
    if (sort === 'oldest') return qb.orderBy('q.created_at', 'ASC');
    if (sort === 'updated') return qb.orderBy('q.updated_at', 'DESC');
    if (sort === 'text') return qb.orderBy('q.search_text', 'ASC').addOrderBy('q.created_at', 'DESC');
    return qb.orderBy('q.created_at', 'DESC');
  }

  private applySharedSort(qb: any, query: Record<string, string>) {
    const sort = String(query?.sort || 'newest');
    if (sort === 'oldest') return qb.orderBy('q.shared_at', 'ASC', 'NULLS LAST').addOrderBy('q.created_at', 'ASC');
    if (sort === 'updated') return qb.orderBy('q.updated_at', 'DESC');
    return qb.orderBy('q.shared_at', 'DESC', 'NULLS LAST').addOrderBy('q.created_at', 'DESC');
  }

  private async pagedResult(qb: any, query: Record<string, string>, mapper: (row: Question) => any) {
    const { page, pageSize } = this.paging(query);
    const total = await qb.getCount();
    this.applySort(qb, query);
    const rows = await qb.skip((page - 1) * pageSize).take(pageSize).getMany();
    return {
      items: rows.map(mapper),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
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

  private async validate(input: any, actor?: string | null) {
    // Canonicalize against the shared taxonomy first, registering a legacy value
    // so an old question can always be saved again without losing its category.
    const canonical = await this.taxonomy.canonicalizePayload(Object.assign({}, input || {}), actor || null);
    const draft = shared.schema.normalizeQuestionDraft(canonical);
    const problems = shared.schema.validateQuestionDraft(draft);
    if (problems.length) throw errors.validation(problems[0], problems);
    if (input && input.id) draft.clientId = String(input.id).slice(0, 64);
    const media = this.mediaAssets(input);
    if (media.assets.length) draft.assets = media.assets;
    Object.assign(draft, shared.taxonomy.classification(draft));
    return { draft, warnings: media.warnings, searchText: shared.taxonomy.searchText(draft) };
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

  private view(row: Question, includeAssets = true) {
    const payload = (row.payload || {}) as any;
    const assetCount = Array.isArray(payload.assets) ? payload.assets.length : 0;
    // The row owns identity/ownership/workflow; a restored payload may carry
    // stale copies of those keys, so the authoritative values come last.
    const out: any = {
      ...payload,
      assetCount,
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
    if (!includeAssets) delete out.assets;
    return out;
  }

  /**
   * A shared question as another workspace may see it: the academic content,
   * the answer key, and the designer's public identity (name and id) so a
   * colleague can open their profile. The owning workspace id and every
   * moderation note stay private.
   */
  private sharedView(row: Question, imported: boolean, includeAssets = false, designers?: Map<string, string>) {
    const payload = (row.payload || {}) as any;
    return {
      id: row.id,
      designerId: row.createdBy || null,
      designerName: (designers && designers.get(row.createdBy)) || '',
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

  /** Display names for the designers of a page of shared questions. */
  private async designerNames(rows: Question[]): Promise<Map<string, string>> {
    const ids = Array.from(new Set(rows.map((row) => row.createdBy).filter(Boolean)));
    if (!ids.length) return new Map();
    const users = await this.users.find({ where: { id: In(ids) } });
    return new Map(users.map((user) => [user.id, user.name || '']));
  }

  /**
   * An active question with identical canonical content in the same workspace.
   * The same question filed under another chapter is still the same question,
   * which is exactly why the hash ignores classification.
   */
  private async findDuplicate(workspaceId: string, contentHash: string, excludeId: string): Promise<Question | null> {
    if (!contentHash) return null;
    const qb = this.questions
      .createQueryBuilder('q')
      .where('q.workspace_id = :workspaceId', { workspaceId })
      .andWhere("q.status = 'active'")
      .andWhere('q.content_hash = :contentHash', { contentHash })
      .andWhere('q.id != :excludeId', { excludeId });
    return (await qb.getOne()) || null;
  }

  /** The permanent record of a duplicate decision, so it can be reviewed later. */
  private async recordDuplicate(
    contentHash: string,
    canonical: Question,
    duplicate: { id: string },
    workspaceId: string
  ): Promise<void> {
    try {
      await this.duplicates.save({
        kind: 'question',
        contentHash,
        canonicalId: canonical.id,
        duplicateId: duplicate.id,
        workspaceId,
        status: 'reported',
        reason: 'exact',
        metadata: {}
      });
    } catch {
      // Detection is advisory: a logging failure never blocks saving the question.
    }
  }

  /**
   * A near repeat is only a suspicion: it is reported to the administrator and
   * never removed. Semantic comparison is deliberately left to a later phase.
   */
  private async recordNearDuplicate(row: Question): Promise<void> {
    try {
      const near = await this.duplicatesService.similarQuestion(row);
      if (!near) return;
      await this.duplicatesService.record({
        kind: 'question',
        contentHash: questionContentHash(row.payload),
        canonicalId: near.row.id,
        duplicateId: row.id,
        workspaceId: row.workspaceId,
        status: 'reported',
        reason: 'similar',
        similarity: Math.round(near.similarity * 10000) / 10000,
        metadata: { text: (row.payload as any)?.text || '' }
      });
    } catch {
      /* advisory only */
    }
  }

  private duplicateView(row: Question | null) {
    if (!row) return null;
    const payload = (row.payload || {}) as any;
    return { id: row.id, text: payload.text || '' };
  }
}
