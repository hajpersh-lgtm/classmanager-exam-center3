import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Exam, ExamAttempt, ExamQuestion, Question } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { buildSnapshot, toStudentSnapshot } from './snapshot';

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
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>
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
    const exam = await this.exams.save({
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
    await this.replaceQuestions(workspaceId, exam.id, body?.questions);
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

    await this.exams.update(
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
    if (body?.questions != null) await this.replaceQuestions(exam.workspaceId, id, body.questions);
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

  /** Teacher preview: the full snapshot, keys included (teacher-only route). */
  @Get('exams/:id/preview')
  async preview(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireMember(actor(principal), exam.workspaceId);
    if (!exam.publishedSnapshot) throw errors.conflict('آزمون هنوز منتشر نشده است.');
    const snapshot: any = exam.publishedSnapshot;
    return { exam: toStudentSnapshot(snapshot), keys: snapshot.questions };
  }

  private async replaceQuestions(workspaceId: string, examId: string, rows: any) {
    const list: any[] = Array.isArray(rows) ? rows : [];
    for (const row of list) {
      // A non-uuid id can never match a question, and letting it through only
      // makes Postgres log a failed query.
      if (!isUuid(row?.questionId)) throw errors.validation('سؤال انتخاب‌شده معتبر نیست.');
    }
    const bank = list.length ? await this.questions.findByIds(list.map((r) => r.questionId)) : [];
    for (const row of list) {
      const question = bank.find((q) => q.id === row.questionId);
      if (!question || question.workspaceId !== workspaceId) {
        throw errors.validation('سؤال انتخاب‌شده متعلق به این فضای کاری نیست.');
      }
      const points = Number(row.points);
      if (!Number.isFinite(points) || points < 0) throw errors.validation('بارم سؤال باید عددی نامنفی باشد.');
    }
    await this.dataSource.transaction(async (tx) => {
      await tx.delete(ExamQuestion, { examId });
      for (let index = 0; index < list.length; index += 1) {
        await tx.insert(ExamQuestion, {
          examId,
          questionId: list[index].questionId,
          position: index,
          points: String(shared.util.roundTo(Number(list[index].points) || 0, 2))
        });
      }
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
