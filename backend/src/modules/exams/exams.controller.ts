import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Exam, ExamAttempt, ExamQuestion, Question } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { examContentHash } from '../../common/content-hash';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { buildSnapshot, toStudentSnapshot } from './snapshot';
import { DuplicatesService } from '../duplicates/duplicates.service';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

@Controller()
@UseGuards(SessionGuard)
export class ExamsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamQuestion) private readonly links: Repository<ExamQuestion>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    private readonly duplicates: DuplicatesService
  ) {}

  @Get('workspaces/:workspaceId/exams')
  async list(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireMember(actor(principal), workspaceId);
    const rows = await this.exams.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
    return Promise.all(rows.map((row) => this.view(row)));
  }

  @Post('workspaces/:workspaceId/exams')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const userId = actor(principal);
    await this.access.requireManager(userId, workspaceId);
    const title = String(body?.title || '').trim();
    if (!title) throw errors.validation('عنوان آزمون الزامی است.');
    // Questions are validated first and written in the same transaction as the
    // exam, so a rejected question never leaves an empty draft behind.
    const list = await this.validateQuestionRows(workspaceId, body?.questions);
    const exam = await this.dataSource.transaction(async (tx) => {
      const saved = await tx.save(Exam, {
        workspaceId,
        title: title.slice(0, 200),
        description: String(body?.description || '').slice(0, 4000),
        grade: String(body?.grade || '').trim().slice(0, 60),
        subject: String(body?.subject || '').trim().slice(0, 120),
        durationMinutes: Math.max(0, Math.floor(Number(body?.durationMinutes) || 0)),
        type: body?.type === 'practice' ? 'practice' : 'graded',
        settings: this.cleanSettings(body?.settings),
        status: 'draft',
        createdBy: userId
      });
      await this.writeQuestions(tx, saved.id, list);
      return saved;
    });
    await this.refreshContentHash(exam.id);
    await this.audit.record({ workspaceId, actorUserId: userId, action: 'exam.created', entity: 'exam', entityId: exam.id });
    return this.view(exam);
  }

  /** Copies an exam as a new draft, keeping its questions, points and settings. */
  @Post('exams/:id/duplicate')
  async duplicate(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);

    const links = await this.links.find({ where: { examId: id }, order: { position: 'ASC' } });
    const copy = await this.exams.save({
      workspaceId: exam.workspaceId,
      title: (exam.title + ' (کپی)').slice(0, 200),
      description: exam.description,
      grade: exam.grade,
      subject: exam.subject,
      durationMinutes: exam.durationMinutes,
      type: exam.type,
      settings: exam.settings,
      status: 'draft',
      createdBy: userId
    });
    if (links.length) {
      await this.replaceQuestions(
        exam.workspaceId,
        copy.id,
        links.map((link) => ({ questionId: link.questionId, points: Number(link.points) }))
      );
    }
    await this.audit.record({
      workspaceId: exam.workspaceId,
      actorUserId: userId,
      action: 'exam.duplicated',
      entity: 'exam',
      entityId: copy.id,
      metadata: { sourceId: exam.id }
    });
    return this.view(copy);
  }

  @Get('exams/:id')
  async get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireMember(actor(principal), exam.workspaceId);
    return this.view(exam, true);
  }

  @Patch('exams/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);
    if (exam.status !== 'draft') throw errors.conflict('آزمون منتشرشده قابل ویرایش نیست. ابتدا نسخه جدید بسازید.');

    const list = body?.questions != null ? await this.validateQuestionRows(exam.workspaceId, body.questions) : null;
    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        Exam,
        { id },
        {
          title: body?.title != null ? String(body.title).trim().slice(0, 200) : exam.title,
          description: body?.description != null ? String(body.description).slice(0, 4000) : exam.description,
          grade: body?.grade != null ? String(body.grade).trim().slice(0, 60) : exam.grade,
          subject: body?.subject != null ? String(body.subject).trim().slice(0, 120) : exam.subject,
          durationMinutes:
            body?.durationMinutes != null ? Math.max(0, Math.floor(Number(body.durationMinutes) || 0)) : exam.durationMinutes,
          type: body?.type === 'practice' || body?.type === 'graded' ? body.type : exam.type,
          settings: body?.settings != null ? this.cleanSettings(body.settings) : exam.settings,
          updatedAt: new Date()
        }
      );
      if (list) await this.writeQuestions(tx, id, list);
    });
    await this.refreshContentHash(id);
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.updated', entity: 'exam', entityId: id });
    return this.view(await this.exams.findOneOrFail({ where: { id } }));
  }

  @Post('exams/:id/publish')
  async publish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    const ctx = await this.access.requireManager(userId, exam.workspaceId);

    const links = await this.links.find({ where: { examId: id } });
    if (!links.length) throw errors.validation('آزمون بدون سؤال قابل انتشار نیست.');
    const bank = await this.questions.findByIds(links.map((l) => l.questionId));
    if (bank.length !== links.length) throw errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');
    if (exam.status === 'published' && exam.publishedSnapshot) {
      const attempts = await this.attempts.count({ where: { examId: id } });
      if (attempts > 0) throw errors.conflict('این آزمون شرکت‌کننده دارد؛ نسخه منتشرشده تغییر نمی‌کند.');
    }

    // Auto-grading rules are a workspace setting in the offline app; an exam
    // that carries its own rules keeps them, otherwise the workspace wins.
    const workspaceGrading = (ctx.workspace.settings as any)?.grading || null;
    const snapshot = buildSnapshot(exam, links, bank, workspaceGrading);
    if (!(Number(snapshot.totalScore) > 0)) throw errors.validation('مجموع بارم آزمون باید بیشتر از صفر باشد.');
    await this.exams.update({ id }, { status: 'published', publishedSnapshot: snapshot as any, publishedAt: new Date(), updatedAt: new Date() });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.published', entity: 'exam', entityId: id });
    return this.view(await this.exams.findOneOrFail({ where: { id } }), true);
  }

  @Post('exams/:id/archive')
  async archive(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);
    await this.exams.update({ id }, { status: 'archived', updatedAt: new Date() });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.archived', entity: 'exam', entityId: id });
    return { ok: true };
  }

  @Delete('exams/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);
    const attempts = await this.attempts.count({ where: { examId: id } });
    if (attempts > 0) throw errors.conflict('آزمون دارای شرکت‌کننده قابل حذف نیست؛ آن را بایگانی کنید.');
    await this.dataSource.transaction(async (tx) => {
      await tx.delete(ExamQuestion, { examId: id });
      await tx.delete(Exam, { id });
    });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.deleted', entity: 'exam', entityId: id });
    return { ok: true };
  }

  /**
   * Teacher preview: the full snapshot, keys included (teacher-only route).
   * A draft is previewed from its current questions without publishing them —
   * the teacher checks the wording, options and score table before finalizing.
   */
  @Get('exams/:id/preview')
  async preview(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const ctx = await this.access.requireMember(actor(principal), exam.workspaceId);
    if (exam.publishedSnapshot) {
      const snapshot: any = exam.publishedSnapshot;
      return { exam: toStudentSnapshot(snapshot), keys: snapshot.questions, draft: false };
    }
    if (exam.status !== 'draft') throw errors.conflict('آزمون هنوز منتشر نشده است.');
    const links = await this.links.find({ where: { examId: id }, order: { position: 'ASC' } });
    if (!links.length) throw errors.validation('آزمون بدون سؤال پیش‌نمایش ندارد.');
    const bank = await this.questions.findByIds(links.map((link) => link.questionId));
    if (bank.length !== links.length) throw errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');
    const workspaceGrading = (ctx.workspace.settings as any)?.grading || null;
    const snapshot: any = buildSnapshot(exam, links, bank, workspaceGrading);
    return { exam: toStudentSnapshot(snapshot), keys: snapshot.questions, draft: true };
  }

  /**
   * Validates the question rows before anything is written, so a rejected
   * question never leaves a half-created (or half-updated) exam behind.
   */
  private async validateQuestionRows(workspaceId: string, rows: any): Promise<Array<{ questionId: string; points: number }>> {
    const list: any[] = Array.isArray(rows) ? rows : [];
    for (const row of list) {
      // A non-uuid id can never match a question, and letting it through only
      // makes Postgres log a failed query.
      if (!isUuid(row?.questionId)) throw errors.validation('سؤال انتخاب‌شده معتبر نیست.');
    }
    const bank = list.length ? await this.questions.findByIds(list.map((r) => r.questionId)) : [];
    return list.map((row) => {
      const question = bank.find((q) => q.id === row.questionId);
      if (!question || question.workspaceId !== workspaceId) {
        throw errors.validation('سؤال انتخاب‌شده متعلق به این فضای کاری نیست.');
      }
      const points = Number(row.points);
      // A zero-point question is never intentional: it silently removes the
      // question from the exam total. The question bank enforces the same rule.
      if (!Number.isFinite(points) || points <= 0) throw errors.validation('بارم هر سؤال باید بیشتر از صفر باشد.');
      if (points > 100) throw errors.validation('بارم هر سؤال حداکثر ۱۰۰ است.');
      // The score is stored exactly as entered: a value stated by the source
      // document must not be rounded on its way into the exam.
      return { questionId: row.questionId, points: points };
    });
  }

  private async writeQuestions(tx: any, examId: string, list: Array<{ questionId: string; points: number }>) {
    await tx.delete(ExamQuestion, { examId });
    for (let index = 0; index < list.length; index += 1) {
      await tx.insert(ExamQuestion, {
        examId,
        questionId: list[index].questionId,
        position: index,
        points: String(list[index].points)
      });
    }
  }

  private async replaceQuestions(workspaceId: string, examId: string, rows: any) {
    const list = await this.validateQuestionRows(workspaceId, rows);
    await this.dataSource.transaction(async (tx) => {
      await this.writeQuestions(tx, examId, list);
    });
  }

  private cleanSettings(input: any) {
    const settings = input && typeof input === 'object' ? input : {};
    return {
      releaseAnswers: settings.releaseAnswers !== false,
      releaseExplanation: settings.releaseExplanation !== false,
      showScoreBeforeRelease: settings.showScoreBeforeRelease === true,
      // null means «use the workspace auto-grading rules» at publish time.
      grading: settings.grading && typeof settings.grading === 'object' ? settings.grading : null
    };
  }

  /**
   * Recomputes the exam's normalized content hash from its title and the
   * questions it currently holds, so duplicate detection has real data.
   */
  private async refreshContentHash(examId: string): Promise<void> {
    const exam = await this.exams.findOne({ where: { id: examId } });
    if (!exam) return;
    const links = await this.links.find({ where: { examId } });
    const rows = links.length ? await this.questions.findByIds(links.map((link) => link.questionId)) : [];
    const payloads = links
      .map((link) => rows.find((row) => row.id === link.questionId))
      .filter(Boolean)
      .map((question) => Object.assign({ type: (question as Question).type }, (question as Question).payload || {}));
    const contentHash = examContentHash(exam, payloads);
    await this.exams.update({ id: exam.id }, { contentHash });
    // An exam identical to another one in the same workspace is reported for
    // review. It is never removed: an exam carries assignments, snapshots and
    // scores, so only the administrator decides what to do with it.
    const sameContent = await this.exams
      .createQueryBuilder('e')
      .where('e.workspace_id = :workspaceId', { workspaceId: exam.workspaceId })
      .andWhere("e.status != 'archived'")
      .andWhere('e.content_hash = :contentHash', { contentHash })
      .andWhere('e.id != :id', { id: exam.id })
      .getOne();
    if (sameContent) {
      await this.duplicates.record({
        kind: 'exam',
        contentHash,
        canonicalId: sameContent.id,
        duplicateId: exam.id,
        workspaceId: exam.workspaceId,
        status: 'reported',
        reason: 'exact',
        metadata: { title: exam.title, surface: 'workspace' }
      });
    }
  }

  private async view(exam: Exam, withQuestions = false) {
    const links = await this.links.find({ where: { examId: exam.id }, order: { position: 'ASC' } });
    const attempts = await this.attempts.count({ where: { examId: exam.id } });
    const out: any = {
      id: exam.id,
      workspaceId: exam.workspaceId,
      title: exam.title,
      description: exam.description,
      grade: exam.grade || '',
      subject: exam.subject || '',
      duration: exam.durationMinutes,
      durationMinutes: exam.durationMinutes,
      type: exam.type,
      settings: exam.settings,
      status: exam.status,
      publishedAt: exam.publishedAt,
      createdAt: exam.createdAt,
      updatedAt: exam.updatedAt,
      attemptCount: attempts,
      questions: links.map((link) => ({ questionId: link.questionId, points: Number(link.points), position: link.position }))
    };
    if (withQuestions && exam.publishedSnapshot) out.snapshot = exam.publishedSnapshot;
    return out;
  }
}
