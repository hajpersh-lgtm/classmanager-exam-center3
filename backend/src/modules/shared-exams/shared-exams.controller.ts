import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Exam, ExamQuestion, Question, SharedExam, SharedExamImport, TeacherProfile, User } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { buildSnapshot, toStudentSnapshot } from '../exams/snapshot';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

/** The three difficulty values the question bank already uses. */
const DIFFICULTIES = ['آسان', 'متوسط', 'دشوار'];

/**
 * The shared exam bank («بانک آزمون همکاران»).
 *
 * Publication freezes a full copy of the teacher's exam into `shared_exams`.
 * Every read of the bank — listing, preview, import — uses that frozen copy,
 * never the source exam, so the source can change freely. Importing builds a
 * new exam in the receiving workspace with brand-new question rows: the copy
 * and the original share no mutable state in either direction, and a received
 * copy goes through the normal draft → publish flow for that teacher's own
 * students (whose attempts keep their own immutable snapshots).
 */
@Controller()
@UseGuards(SessionGuard)
export class SharedExamsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    @InjectRepository(SharedExam) private readonly bank: Repository<SharedExam>,
    @InjectRepository(SharedExamImport) private readonly imports: Repository<SharedExamImport>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamQuestion) private readonly links: Repository<ExamQuestion>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  // ------------------------------------------------------------------- browse

  /** The public bank: published entries only, paged, sanitized. */
  @Get('shared-exams')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    const user = actor(principal);
    const qb = this.bank.createQueryBuilder('s').where("s.status = 'published'");
    this.applyFilters(qb, query);
    const total = await qb.getCount();
    const { page, pageSize } = this.paging(query);
    this.applySort(qb, query);
    const rows = await qb.skip((page - 1) * pageSize).take(pageSize).getMany();
    const flags = await this.flags(rows, query?.workspaceId, user);
    const counts = await this.importCounts(rows.map((row) => row.id));
    return {
      items: rows.map((row) => this.bankView(row, flags, counts.get(row.id) || 0)),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      options: await this.filterOptions()
    };
  }

  /** Full preview: student view plus the answer keys (teacher-only route). */
  @Get('shared-exams/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row || row.status === 'removed') throw errors.notFound('آزمون بانک پیدا نشد.');
    // A withdrawn entry is no longer public; only its own workspace may review it.
    if (row.status !== 'published') await this.access.requireManager(user, row.workspaceId);
    const flags = await this.flags([row], query?.workspaceId, user);
    const counts = await this.importCounts([row.id]);
    const snapshot: any = row.snapshot || {};
    return {
      ...this.bankView(row, flags, counts.get(row.id) || 0),
      exam: toStudentSnapshot(snapshot),
      keys: Array.isArray(snapshot.questions) ? snapshot.questions : [],
      settings: snapshot.settings || {}
    };
  }

  // ------------------------------------------------------------------ publish

  /** Publishes one of the workspace's own exams to the bank. */
  @Post('workspaces/:workspaceId/shared-exams')
  async publish(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const user = actor(principal);
    const ctx = await this.access.requireManager(user, workspaceId);
    const examId = String(body?.examId || '');
    if (!isUuid(examId)) throw errors.validation('آزمون انتخاب‌شده معتبر نیست.');
    const exam = await this.exams.findOne({ where: { id: examId } });
    if (!exam || exam.workspaceId !== workspaceId) throw errors.notFound('آزمون پیدا نشد.');
    if (exam.status === 'archived') throw errors.conflict('آزمون بایگانی‌شده قابل انتشار در بانک نیست.');

    const links = await this.links.find({ where: { examId }, order: { position: 'ASC' } });
    if (!links.length) throw errors.validation('آزمون بدون سؤال قابل انتشار در بانک نیست.');
    const bankQuestions = await this.questions.findByIds(links.map((link) => link.questionId));
    if (bankQuestions.length !== links.length) throw errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');

    const workspaceGrading = (ctx.workspace.settings as any)?.grading || null;
    const snapshot = buildSnapshot(exam, links, bankQuestions, workspaceGrading);
    if (!(Number(snapshot.totalScore) > 0)) throw errors.validation('مجموع بارم آزمون باید بیشتر از صفر باشد.');

    const meta = this.metadata(body, exam);
    const designerName = await this.designerName(user);
    const values = Object.assign({}, meta, {
      snapshot: snapshot as any,
      questionCount: snapshot.questions.length,
      // The published copy keeps the exam's own timing; the bank row shows it
      // in the list without loading the snapshot.
      durationMinutes: Math.max(0, Math.floor(Number(snapshot.durationMinutes) || 0)),
      totalScore: String(snapshot.totalScore),
      searchText: this.searchText(meta, designerName),
      filters: this.filtersOf(meta),
      status: 'published',
      publishedAt: new Date(),
      designerUserId: user,
      designerName,
      updatedAt: new Date()
    });
    // Re-publishing the same exam refreshes its single bank entry.
    const existing = await this.bank.findOne({ where: { workspaceId, sourceExamId: examId } });
    const saved = existing
      ? await this.bank.save(Object.assign(existing, values))
      : await this.bank.save(Object.assign({ workspaceId, sourceExamId: examId }, values));
    await this.audit.record({
      workspaceId,
      actorUserId: user,
      action: 'exam.published_to_bank',
      entity: 'shared_exam',
      entityId: saved.id,
      metadata: { examId }
    });
    return this.bankView(saved, { imported: new Set(), mine: new Set([saved.id]) }, 0);
  }

  /** Withdraws a published entry; copies already received stay untouched. */
  @Post('shared-exams/:id/withdraw')
  async withdraw(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row || row.status === 'removed') throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);
    await this.bank.update({ id }, { status: 'withdrawn', updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: user, action: 'exam.bank_withdrawn', entity: 'shared_exam', entityId: id });
    return this.bankView(await this.bank.findOneOrFail({ where: { id } }), { imported: new Set(), mine: new Set([id]) }, 0);
  }

  /** Removes the entry from the bank (soft delete: history and copies remain). */
  @Delete('shared-exams/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row || row.status === 'removed') throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);
    await this.bank.update({ id }, { status: 'removed', updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: user, action: 'exam.bank_removed', entity: 'shared_exam', entityId: id });
    return { ok: true };
  }

  // ------------------------------------------------------------------- import

  /** Receives a bank exam as an independent, editable draft in this workspace. */
  @Post('workspaces/:workspaceId/shared-exams/:id/import')
  async importExam(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    const user = actor(principal);
    await this.access.requireManager(user, workspaceId);
    const source = await this.bank.findOne({ where: { id } });
    if (!source || source.status !== 'published') throw errors.notFound('آزمون بانک پیدا نشد.');
    if (source.workspaceId === workspaceId) throw errors.conflict('این آزمون از فضای کاری شما منتشر شده است.');

    const existing = await this.exams.findOne({ where: { workspaceId, sourceSharedExamId: id } });
    if (existing && existing.status !== 'archived') {
      const count = await this.links.count({ where: { examId: existing.id } });
      return {
        examId: existing.id,
        title: existing.title,
        status: existing.status,
        questionCount: count,
        alreadyImported: true
      };
    }

    const snapshot: any = source.snapshot || {};
    const questions: any[] = Array.isArray(snapshot.questions) ? snapshot.questions : [];
    if (!questions.length) throw errors.validation('این آزمون سؤالی ندارد.');

    const created = await this.dataSource.transaction(async (tx) => {
      const exam = await tx.save(Exam, {
        workspaceId,
        title: String(snapshot.title || source.title || 'آزمون دریافتی').slice(0, 200),
        description: String(snapshot.description || source.description || '').slice(0, 4000),
        grade: String(snapshot.grade || source.grade || '').slice(0, 60),
        subject: String(snapshot.subject || source.subject || '').slice(0, 120),
        durationMinutes: Math.max(0, Math.floor(Number(snapshot.durationMinutes) || source.durationMinutes || 0)),
        type: snapshot.type === 'practice' ? 'practice' : 'graded',
        settings: snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings : {},
        status: 'draft',
        createdBy: user,
        sourceSharedExamId: source.id
      });
      for (let index = 0; index < questions.length; index += 1) {
        const source_question = questions[index] || {};
        const payload = this.questionPayload(source_question);
        const saved = await tx.save(Question, {
          workspaceId,
          type: payload.type,
          payload,
          searchText: shared.taxonomy.searchText(payload),
          status: 'active',
          visibility: 'private',
          publishStatus: 'private',
          bankVersion: 1,
          createdBy: user
        });
        const points = Number(source_question.points);
        await tx.insert(ExamQuestion, {
          examId: exam.id,
          questionId: saved.id,
          position: index,
          points: String(Number.isFinite(points) && points > 0 ? points : 1)
        });
      }
      await tx.save(SharedExamImport, { sharedExamId: source.id, workspaceId, examId: exam.id, importedBy: user });
      return exam;
    });

    await this.audit.record({
      workspaceId,
      actorUserId: user,
      action: 'exam.imported_from_bank',
      entity: 'exam',
      entityId: created.id,
      metadata: { sharedExamId: id }
    });
    return {
      examId: created.id,
      title: created.title,
      status: created.status,
      questionCount: questions.length,
      alreadyImported: false
    };
  }

  /** This workspace's own publications and the copies it received. */
  @Get('workspaces/:workspaceId/shared-exams')
  async mine(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireMember(actor(principal), workspaceId);
    const published = await this.bank.find({ where: { workspaceId }, order: { updatedAt: 'DESC' } });
    const counts = await this.importCounts(published.map((row) => row.id));
    const rows = await this.imports.find({ where: { workspaceId }, order: { createdAt: 'DESC' }, take: 100 });
    const examRows = rows.length ? await this.exams.findByIds(rows.map((row) => row.examId)) : [];
    const examById = new Map(examRows.map((row) => [row.id, row]));
    const sourceIds = rows.map((row) => row.sharedExamId).filter((value): value is string => !!value);
    const sourceRows = sourceIds.length ? await this.bank.findByIds(sourceIds) : [];
    const sourceById = new Map(sourceRows.map((row) => [row.id, row]));
    const imported = rows
      .map((row) => {
        const exam = examById.get(row.examId);
        if (!exam) return null;
        const source = row.sharedExamId ? sourceById.get(row.sharedExamId) : null;
        return {
          id: row.id,
          examId: exam.id,
          examTitle: exam.title,
          examStatus: exam.status,
          sourceSharedExamId: row.sharedExamId,
          sourceTitle: source ? source.title : '',
          sourceStatus: source ? source.status : null,
          designerName: source ? source.designerName : '',
          questionCount: source ? source.questionCount : 0,
          totalScore: source ? Number(source.totalScore) || 0 : 0,
          importedAt: row.createdAt
        };
      })
      .filter(Boolean);
    return {
      published: published.map((row) => this.bankView(row, { imported: new Set(), mine: new Set([row.id]) }, counts.get(row.id) || 0)),
      imports: imported
    };
  }

  // ------------------------------------------------------------------ helpers

  /**
   * The frozen bank entry as another teacher may see it: the academic content
   * and the designer's display name only. The owning workspace id, the
   * designer's user id, email, phone and national code are never part of it.
   */
  private bankView(row: SharedExam, flags: { imported: Set<string>; mine: Set<string> }, importCount: number) {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      grade: row.grade,
      field: row.field,
      subject: row.subject,
      chapter: row.chapter,
      topic: row.topic,
      type: row.examType,
      difficulty: row.difficulty,
      durationMinutes: row.durationMinutes,
      questionCount: row.questionCount,
      totalScore: Number(row.totalScore) || 0,
      status: row.status,
      publishedAt: row.publishedAt,
      designer: { name: row.designerName || '' },
      imported: flags.imported.has(row.id),
      mine: flags.mine.has(row.id),
      importCount
    };
  }

  private async flags(rows: SharedExam[], workspaceId: string | undefined, user: string) {
    const mine = new Set<string>();
    const imported = new Set<string>();
    if (!workspaceId || !isUuid(workspaceId)) return { imported, mine };
    try {
      await this.access.requireMember(user, workspaceId);
    } catch (error) {
      return { imported, mine };
    }
    rows.forEach((row) => {
      if (row.workspaceId === workspaceId) mine.add(row.id);
    });
    if (!rows.length) return { imported, mine };
    const found = await this.imports
      .createQueryBuilder('i')
      .select('i.shared_exam_id', 'id')
      .where('i.workspace_id = :workspaceId', { workspaceId })
      .andWhere('i.shared_exam_id IN (:...ids)', { ids: rows.map((row) => row.id) })
      .getRawMany();
    found.forEach((row) => imported.add(row.id));
    return { imported, mine };
  }

  private async importCounts(ids: string[]) {
    if (!ids.length) return new Map<string, number>();
    const rows = await this.imports
      .createQueryBuilder('i')
      .select('i.shared_exam_id', 'id')
      .addSelect('count(*)::int', 'count')
      .where('i.shared_exam_id IN (:...ids)', { ids })
      .groupBy('i.shared_exam_id')
      .getRawMany();
    return new Map<string, number>(rows.map((row) => [row.id, Number(row.count) || 0]));
  }

  /** Bank metadata: client values win, the exam's own values fill the gaps. */
  private metadata(body: any, exam: Exam) {
    const text = (value: any, max: number, fallback = '') => {
      const raw = value == null ? fallback : value;
      return String(raw == null ? '' : raw).trim().slice(0, max);
    };
    const difficulty = text(body?.difficulty, 20);
    if (difficulty && DIFFICULTIES.indexOf(difficulty) < 0) {
      throw errors.validation('سطح دشواری باید آسان، متوسط یا دشوار باشد.');
    }
    return {
      title: text(body?.title, 200, exam.title) || exam.title,
      description: String(body?.description == null ? exam.description || '' : body.description).slice(0, 4000),
      grade: text(body?.grade, 60, exam.grade),
      field: text(body?.field, 120),
      subject: text(body?.subject, 120, exam.subject),
      chapter: text(body?.chapter, 160),
      topic: text(body?.topic, 160),
      examType: body?.type === 'practice' || exam.type === 'practice' ? 'practice' : 'graded',
      difficulty
    };
  }

  private searchText(meta: any, designerName: string) {
    return shared.taxonomy.normalizeTopic(
      [meta.title, meta.description, meta.grade, meta.field, meta.subject, meta.chapter, meta.topic, meta.difficulty, designerName]
        .filter((value) => value != null && String(value).trim() !== '')
        .join(' ')
    );
  }

  private filtersOf(meta: any) {
    const classification = shared.taxonomy.classification({
      grade: meta.grade,
      subject: meta.subject,
      chapter: meta.chapter,
      topic: meta.topic,
      difficulty: meta.difficulty
    });
    return Object.assign({}, classification, { fieldKey: shared.taxonomy.normalizeTopic(meta.field || '') });
  }

  /**
   * A received question becomes a normal question in the receiving workspace:
   * the same payload shape the question bank and the exam builder already use.
   */
  private questionPayload(source: any) {
    const draft: any = shared.schema.normalizeQuestionDraft(Object.assign({}, source));
    if (Array.isArray(source.assets) && source.assets.length) draft.assets = source.assets;
    Object.assign(draft, shared.taxonomy.classification(draft));
    return draft;
  }

  private async designerName(userId: string) {
    const profile = await this.profiles.findOne({ where: { userId } });
    const name = profile ? [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim() : '';
    if (name) return name.slice(0, 160);
    const user = await this.users.findOne({ where: { id: userId } });
    return String((user && user.name) || 'معلم').slice(0, 160);
  }

  /** The filter choices the bank actually contains, so no empty option is offered. */
  private async filterOptions() {
    const rows = await this.bank.find({
      where: { status: 'published' },
      select: ['grade', 'field', 'subject', 'chapter', 'difficulty']
    });
    const unique = (values: string[]) => Array.from(new Set(values.filter(Boolean))).sort();
    return {
      grades: unique(rows.map((row) => row.grade)),
      fields: unique(rows.map((row) => row.field)),
      subjects: unique(rows.map((row) => row.subject)),
      chapters: unique(rows.map((row) => row.chapter)),
      difficulties: DIFFICULTIES.slice()
    };
  }

  private applyFilters(qb: any, query: Record<string, string>) {
    const text = shared.taxonomy.normalizeTopic(query?.q || query?.search || '');
    if (text) qb.andWhere('s.search_text LIKE :search', { search: `%${text}%` });
    const fields: Array<[string, string]> = [
      ['grade', 'gradeKey'],
      ['field', 'fieldKey'],
      ['subject', 'subjectKey'],
      ['chapter', 'chapterKey'],
      ['topic', 'topicKey'],
      ['difficulty', 'difficultyKey']
    ];
    for (const [param, key] of fields) {
      const value = shared.taxonomy.normalizeTopic(query?.[param] || '');
      if (value) qb.andWhere(`s.filters->>'${key}' = :${param}`, { [param]: value });
    }
    const type = String(query?.type || '').trim();
    if (type === 'graded' || type === 'practice') qb.andWhere('s.exam_type = :type', { type });
    return qb;
  }

  private paging(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const requested = Math.floor(Number(query?.pageSize) || 12);
    return { page, pageSize: Math.min(Math.max(requested, 1), 48) };
  }

  private applySort(qb: any, query: Record<string, string>) {
    const sort = String(query?.sort || 'newest');
    if (sort === 'oldest') return qb.orderBy('s.published_at', 'ASC', 'NULLS LAST').addOrderBy('s.created_at', 'ASC');
    if (sort === 'score') return qb.orderBy('s.total_score', 'DESC').addOrderBy('s.published_at', 'DESC');
    if (sort === 'questions') return qb.orderBy('s.question_count', 'DESC').addOrderBy('s.published_at', 'DESC');
    return qb.orderBy('s.published_at', 'DESC', 'NULLS LAST').addOrderBy('s.created_at', 'DESC');
  }
}
