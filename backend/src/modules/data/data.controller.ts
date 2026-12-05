import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  ClassRoom,
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  ExamQuestion,
  GradingRecord,
  PublishedResult,
  Question,
  Student,
  WorkspaceGame
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { config } from '../../config';

const EXPORT_VERSION = 1;

function teacher(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

@Controller()
@UseGuards(SessionGuard)
export class DataController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(ExamAnswer) private readonly answers: Repository<ExamAnswer>,
    @InjectRepository(GradingRecord) private readonly grading: Repository<GradingRecord>,
    @InjectRepository(PublishedResult) private readonly results: Repository<PublishedResult>,
    @InjectRepository(WorkspaceGame) private readonly games: Repository<WorkspaceGame>
  ) {}

  /** Full workspace export (teacher backup). Never contains credentials. */
  @Get('workspaces/:workspaceId/export')
  async export(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    const userId = teacher(principal);
    const ctx = await this.access.requireMember(userId, workspaceId);
    const [classes, students, questions, exams, assignments, attempts, games] = await Promise.all([
      this.classes.find({ where: { workspaceId } }),
      this.students.find({ where: { workspaceId } }),
      this.questions.find({ where: { workspaceId } }),
      this.exams.find({ where: { workspaceId } }),
      this.assignments.find({ where: { workspaceId } }),
      this.attempts.find({ where: { workspaceId } }),
      this.games.find({ where: { workspaceId } })
    ]);
    const attemptIds = attempts.map((a) => a.id);
    const [answers, grading, results] = await Promise.all([
      attemptIds.length ? this.answers.createQueryBuilder('a').where('a.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : [],
      attemptIds.length ? this.grading.createQueryBuilder('g').where('g.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : [],
      attemptIds.length ? this.results.createQueryBuilder('r').where('r.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : []
    ]);

    await this.audit.record({ workspaceId, actorUserId: userId, action: 'workspace.exported', entity: 'workspace', entityId: workspaceId });

    return {
      format: 'cmec-server-backup',
      version: EXPORT_VERSION,
      applicationVersion: config.version,
      exportedAt: new Date().toISOString(),
      workspace: {
        id: ctx.workspace.id,
        name: ctx.workspace.name,
        slug: ctx.workspace.slug,
        type: ctx.workspace.type,
        settings: ctx.workspace.settings
      },
      classes,
      students,
      questions,
      exams,
      assignments,
      attempts,
      games,
      answers,
      grading,
      results
    };
  }

  /**
   * Idempotent import: rows are matched by their server UUID, so importing the
   * same export twice never duplicates data. Requires an explicit confirmation.
   */
  @Post('workspaces/:workspaceId/import')
  async import(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const userId = teacher(principal);
    await this.access.requireManager(userId, workspaceId);
    if (body?.confirm !== true) throw errors.validation('برای ورود داده، تأیید صریح لازم است.');
    const payload = body?.backup;
    if (!payload || payload.format !== 'cmec-server-backup' || Number(payload.version) !== EXPORT_VERSION) {
      throw errors.validation('فایل پشتیبان معتبر نیست یا نسخه آن پشتیبانی نمی‌شود.');
    }

    const summary = { classes: 0, students: 0, questions: 0, games: 0, exams: 0, assignments: 0, attempts: 0, grading: 0, results: 0 };

    await this.dataSource.transaction(async (tx) => {
      const rows = (list: any[]) => (Array.isArray(list) ? list : []);

      for (const row of rows(payload.classes)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(ClassRoom)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.classes += result.identifiers.length;
      }
      for (const row of rows(payload.students)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Student)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.students += result.identifiers.length;
      }
      for (const row of rows(payload.questions)) {
        // A backup is untrusted input: it may restore question content, but it
        // can never restore a shared/published state (that is a server decision
        // made through the publish endpoint and its validation).
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Question)
          .values({
            ...row,
            workspaceId,
            visibility: 'private',
            publishStatus: 'private',
            sharedAt: null,
            sharedBy: null,
            reportCount: 0,
            moderationNote: '',
            sourceQuestionId: null
          })
          .orIgnore()
          .execute();
        summary.questions += result.identifiers.length;
      }
      for (const row of rows(payload.games)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(WorkspaceGame)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.games += result.identifiers.length;
      }
      for (const row of rows(payload.exams)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Exam)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.exams += result.identifiers.length;
      }
      for (const row of rows(payload.assignments)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(ExamAssignment)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.assignments += result.identifiers.length;
      }
      for (const row of rows(payload.attempts)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(ExamAttempt)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.attempts += result.identifiers.length;
      }
      for (const row of rows(payload.grading)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(GradingRecord)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.grading += result.identifiers.length;
      }
      for (const row of rows(payload.results)) {
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(PublishedResult)
          .values({ ...row, workspaceId })
          .orIgnore()
          .execute();
        summary.results += result.identifiers.length;
      }
    });

    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'workspace.imported',
      entity: 'workspace',
      entityId: workspaceId,
      metadata: summary
    });
    return { imported: summary };
  }

  @Get('workspaces/:workspaceId/audit')
  async auditLog(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Query('limit') limit?: string) {
    await this.access.requireMember(teacher(principal), workspaceId);
    return this.audit.list(workspaceId, Number(limit) || 100);
  }
}
