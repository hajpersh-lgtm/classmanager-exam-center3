import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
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
  StudentEnrollment,
  WorkspaceGame
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { config } from '../../config';

/**
 * Version 2 adds `enrollments` and drops the national-code secrets from the
 * student rows. Version 1 files still import: they simply carry no memberships.
 */
const EXPORT_VERSION = 2;
const IMPORT_VERSIONS = [1, 2];
const ENROLLMENT_STATUSES = ['active', 'pending', 'rejected', 'removed'];

function teacher(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

/**
 * A workspace backup is not an identity store. The national-code HMAC is an
 * environment-keyed lookup value and the ciphertext is only readable with the
 * same encryption key, so neither is exported: restoring them elsewhere would
 * be misleading, and they are never needed to restore a workspace. Only the
 * masked last four digits travel, so restored lists still render the same.
 */
function exportStudent(student: Student) {
  return {
    id: student.id,
    workspaceId: student.workspaceId,
    classId: student.classId,
    code: student.code,
    username: student.username,
    fullName: student.fullName,
    status: student.status,
    nationalCodeLast4: student.nationalCodeLast4,
    lastLoginAt: student.lastLoginAt,
    createdAt: student.createdAt,
    updatedAt: student.updatedAt
  };
}

/**
 * Rows are rebuilt from a whitelist, never spread from the file: a backup is
 * untrusted input and must not be able to set identity secrets, even when it
 * comes from an old export that still contained them.
 */
function importStudent(row: any, workspaceId: string) {
  return {
    id: row.id,
    workspaceId,
    classId: row.classId ?? null,
    code: row.code ?? null,
    username: row.username ?? null,
    fullName: String(row.fullName ?? '').trim(),
    status: row.status ?? 'active',
    nationalCodeLast4: row.nationalCodeLast4 ?? null,
    lastLoginAt: row.lastLoginAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    nationalCodeHmac: null,
    nationalCodeEnc: null
  };
}

function importEnrollment(row: any, workspaceId: string) {
  const status = String(row?.status ?? 'active');
  if (!ENROLLMENT_STATUSES.includes(status)) {
    throw errors.validation('وضعیت عضویت در فایل پشتیبان معتبر نیست.');
  }
  return {
    id: row.id,
    studentId: row.studentId,
    workspaceId,
    classId: row.classId ?? null,
    localCode: row.localCode ?? null,
    status,
    requestedAt: row.requestedAt ?? null,
    approvedAt: row.approvedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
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
    @InjectRepository(StudentEnrollment) private readonly enrollments: Repository<StudentEnrollment>,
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
    const [classes, legacyStudents, questions, exams, assignments, attempts, games, enrollments] = await Promise.all([
      this.classes.find({ where: { workspaceId } }),
      this.students.find({ where: { workspaceId } }),
      this.questions.find({ where: { workspaceId } }),
      this.exams.find({ where: { workspaceId } }),
      this.assignments.find({ where: { workspaceId } }),
      this.attempts.find({ where: { workspaceId } }),
      this.games.find({ where: { workspaceId } }),
      this.enrollments.find({ where: { workspaceId }, order: { createdAt: 'ASC' } })
    ]);

    // A student may belong to this workspace only through `student_enrollments`
    // (their legacy `workspace_id` still points at the teacher who created
    // them). Both groups are part of the workspace and both must be restorable.
    const byId = new Map(legacyStudents.map((student) => [student.id, student]));
    const enrolledIds = Array.from(new Set(enrollments.map((row) => row.studentId)));
    if (enrolledIds.length) {
      const enrolled = await this.students.find({ where: { id: In(enrolledIds) } });
      for (const student of enrolled) byId.set(student.id, student);
    }
    const students = Array.from(byId.values()).map(exportStudent);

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
      enrollments,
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
    if (!payload || payload.format !== 'cmec-server-backup' || !IMPORT_VERSIONS.includes(Number(payload.version))) {
      throw errors.validation('فایل پشتیبان معتبر نیست یا نسخه آن پشتیبانی نمی‌شود.');
    }

    const summary = { classes: 0, students: 0, enrollments: 0, questions: 0, games: 0, exams: 0, assignments: 0, attempts: 0, grading: 0, results: 0, rejected: 0 };

    await this.dataSource.transaction(async (tx) => {
      const rows = (list: any[]) => (Array.isArray(list) ? list : []);
      // A backup is untrusted input. Rows may only reference an exam/attempt
      // that already belongs to this workspace or that arrives in this same
      // file; otherwise a crafted file could publish a result against another
      // workspace's attempt and show it to that student.
      const idSet = (list: any[]) =>
        new Set(list.map((row) => String(row?.id || '')).filter((id) => !!id));
      const payloadExamIds = idSet(rows(payload.exams));
      const payloadAttemptIds = idSet(rows(payload.attempts));
      const existingExamIds = new Set(
        (await tx.find(Exam, { where: { workspaceId }, select: ['id'] })).map((row) => row.id)
      );
      const existingAttemptIds = new Set(
        (await tx.find(ExamAttempt, { where: { workspaceId }, select: ['id'] })).map((row) => row.id)
      );
      const examAllowed = (id: unknown) => existingExamIds.has(String(id)) || payloadExamIds.has(String(id));
      const attemptAllowed = (id: unknown) => existingAttemptIds.has(String(id)) || payloadAttemptIds.has(String(id));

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
        // An existing id is a global person who is already on this server:
        // nothing about them is overwritten, only the membership below is added.
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Student)
          .values(importStudent(row, workspaceId))
          .orIgnore()
          .execute();
        summary.students += result.identifiers.length;
      }
      const enrollmentRepo = tx.getRepository(StudentEnrollment);
      for (const row of rows(payload.enrollments)) {
        // Memberships are scoped to this workspace by construction, so another
        // workspace's rows are never touched or removed.
        const values = importEnrollment(row, workspaceId);
        const existing = await enrollmentRepo.findOne({ where: { studentId: values.studentId, workspaceId } });
        if (existing) continue; // idempotent: this membership is already in place
        // The exported id may still belong to the source workspace (a restore
        // into another workspace of the same installation). Dropping the row
        // would lose the membership, so let the database mint a new id then.
        const idTaken = values.id ? await enrollmentRepo.findOne({ where: { id: values.id } }) : null;
        await enrollmentRepo.insert({ ...values, id: idTaken ? undefined : values.id });
        summary.enrollments += 1;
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
        if (!examAllowed(row?.examId)) {
          summary.rejected += 1;
          continue;
        }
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
        if (!attemptAllowed(row?.attemptId)) {
          summary.rejected += 1;
          continue;
        }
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
        if (!attemptAllowed(row?.attemptId)) {
          summary.rejected += 1;
          continue;
        }
        // A published result must belong to the same student as its attempt.
        const attempt = await tx.findOne(ExamAttempt, { where: { id: String(row?.attemptId) } });
        if (attempt && row?.studentId && String(row.studentId) !== String(attempt.studentId)) {
          summary.rejected += 1;
          continue;
        }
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
