import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  ClassRoom,
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  GradingRecord,
  PublishedResult,
  Student
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { listResponse, parseListWindow, runListWindow } from '../../common/pagination';
import { WorkspaceAccess } from '../workspaces/access.service';
import { workspaceStudentIds } from '../auth/student-identity';
import { AuditService } from '../audit/audit.service';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

interface Viewer {
  userId: string;
  isPlatformAdmin: boolean;
}

function viewerOf(principal: Principal): Viewer {
  return {
    userId: actor(principal),
    isPlatformAdmin: principal.kind === 'user' && principal.isPlatformAdmin === true
  };
}

/**
 * The teacher who created an assignment is the only one who may purge it. The
 * platform administrator keeps the access it already had; a colleague's
 * `teacher` role in the same workspace does not reach another teacher's
 * assignment. A row with no recorded creator stays closed rather than open.
 */
function mayPurge(row: ExamAssignment, viewer: Viewer): boolean {
  return viewer.isPlatformAdmin || (row.createdBy !== null && row.createdBy === viewer.userId);
}

@Controller()
@UseGuards(SessionGuard)
export class AssignmentsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>
  ) {}

  /**
   * The workspace assignment list. `?page`/`?pageSize` opt into the paginated
   * envelope; without them the bare array is returned as before. The order is
   * `created_at DESC, id DESC` so a page boundary can never repeat or skip an
   * assignment that shares a timestamp with its neighbour.
   */
  @Get('workspaces/:workspaceId/assignments')
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query() query?: Record<string, unknown>
  ) {
    await this.access.requireMember(actor(principal), workspaceId);
    const window = parseListWindow(query);
    const qb = this.assignments
      .createQueryBuilder('assignment')
      .where('assignment.workspace_id = :workspaceId', { workspaceId })
      .orderBy('assignment.created_at', 'DESC')
      .addOrderBy('assignment.id', 'DESC');
    const { rows, total } = await runListWindow<ExamAssignment>(qb, window);
    return listResponse(await this.views(rows, viewerOf(principal)), total, window);
  }

  @Post('workspaces/:workspaceId/assignments')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const userId = actor(principal);
    await this.access.requireManager(userId, workspaceId);

    const exam = await this.exams.findOne({ where: { id: String(body?.examId || ''), workspaceId } });
    if (!exam) throw errors.validation('آزمون انتخاب‌شده در این فضای کاری نیست.');
    if (exam.status !== 'published') throw errors.validation('فقط آزمون منتشرشده قابل تخصیص است.');

    const classId = body?.classId ? String(body.classId) : null;
    const studentId = body?.studentId ? String(body.studentId) : null;
    if (!classId && !studentId) throw errors.validation('کلاس یا دانش‌آموز مقصد را انتخاب کنید.');

    if (classId) {
      const classroom = await this.classes.findOne({ where: { id: classId, workspaceId } });
      if (!classroom) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
    }
    if (studentId) {
      // A student may belong through an enrollment rather than the legacy
      // single-workspace column, so membership is resolved from both.
      const members = await workspaceStudentIds(this.assignments.manager.connection, workspaceId);
      if (!members.has(studentId)) throw errors.validation('دانش‌آموز انتخاب‌شده متعلق به این فضای کاری نیست.');
    }

    let dueAt: Date | null = null;
    if (body?.dueAt) {
      const parsed = new Date(body.dueAt);
      if (Number.isNaN(parsed.getTime())) throw errors.validation('مهلت واردشده معتبر نیست.');
      dueAt = parsed;
    }

    const row = await this.assignments.save({
      workspaceId,
      examId: exam.id,
      classId,
      studentId,
      type: exam.type,
      dueAt,
      active: true,
      createdBy: userId
    });
    await this.audit.record({ workspaceId, actorUserId: userId, action: 'assignment.created', entity: 'assignment', entityId: row.id });
    return this.view(row, viewerOf(principal));
  }

  @Patch('assignments/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const row = await this.assignments.findOne({ where: { id } });
    if (!row) throw errors.notFound('تخصیص پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, row.workspaceId);
    const patch: any = { updatedAt: new Date() };
    if (body?.dueAt !== undefined) {
      if (body.dueAt === null || body.dueAt === '') patch.dueAt = null;
      else {
        const parsed = new Date(body.dueAt);
        if (Number.isNaN(parsed.getTime())) throw errors.validation('مهلت واردشده معتبر نیست.');
        patch.dueAt = parsed;
      }
    }
    if (body?.active !== undefined) patch.active = body.active === true;
    await this.assignments.update({ id }, patch);
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: userId, action: 'assignment.updated', entity: 'assignment', entityId: id });
    return this.view(await this.assignments.findOneOrFail({ where: { id } }), viewerOf(principal));
  }

  @Delete('assignments/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.assignments.findOne({ where: { id } });
    if (!row) throw errors.notFound('تخصیص پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, row.workspaceId);
    const used = await this.attempts.count({ where: { assignmentId: id } });
    if (used > 0) {
      await this.assignments.update({ id }, { active: false, updatedAt: new Date() });
      return { ok: true, deactivated: true };
    }
    await this.assignments.delete({ id });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: userId, action: 'assignment.deleted', entity: 'assignment', entityId: id });
    return { ok: true, deleted: true };
  }

  /**
   * Permanent deletion of one assignment together with everything that belongs
   * to that assignment and to nothing else: the students' attempts, their
   * answers, the grading records and the published results.
   *
   * The scope is the assignment id, never the exam id: the exam itself, its
   * questions and every other assignment of the same exam stay untouched.
   *
   * One transaction, one row lock. A concurrent or repeated request waits on the
   * lock and then finds nothing left to delete, so it is refused instead of
   * running twice; a failure anywhere inside the transaction rolls the whole
   * purge back, so a half-deleted assignment can never remain.
   */
  @Delete('assignments/:id/permanent')
  async purge(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = actor(principal);
    const existing = await this.assignments.findOne({ where: { id } });
    if (!existing) throw errors.notFound('این تخصیص پیدا نشد یا پیش‌تر حذف شده است.');
    await this.access.requireManager(userId, existing.workspaceId);
    return this.assignments.manager.transaction(async (manager) => {
      const locked = await manager
        .getRepository(ExamAssignment)
        .createQueryBuilder('assignment')
        .setLock('pessimistic_write')
        .where('assignment.id = :id', { id })
        .getOne();
      // Revalidated under the lock: a request that lost the race (or a retry of
      // one that already committed) gets a controlled refusal, not a second run.
      if (!locked) throw errors.notFound('این تخصیص پیدا نشد یا پیش‌تر حذف شده است.');
      if (locked.workspaceId !== existing.workspaceId) throw errors.forbidden();
      // The manager gate is re-read inside this transaction through the
      // transaction manager's own repositories and row locks, so a membership
      // removed, a role lowered or a profile changed after the first check
      // refuses the purge before any delete.
      const access = await this.access.requireManagerInTransaction(manager, userId, locked.workspaceId);
      // Ownership is read from the locked row, never from the unlocked copy:
      // the manager role alone is not enough, because every `teacher` in the
      // workspace passes it. The platform-admin flag comes from the locked
      // account row as well. Nothing is deleted when this refuses.
      if (!mayPurge(locked, { userId, isPlatformAdmin: access.isPlatformAdmin === true })) {
        throw errors.forbidden('حذف دائمی این تخصیص فقط توسط معلمی که آن را ایجاد کرده امکان‌پذیر است.');
      }

      // Delete children through a subquery over the assignment's attempts, so a
      // large assignment never expands one bind parameter per attempt row.
      const deleteAttemptChildren = (entity: typeof ExamAnswer | typeof GradingRecord | typeof PublishedResult) =>
        manager
          .createQueryBuilder()
          .delete()
          .from(entity)
          .where('"attempt_id" IN (SELECT "id" FROM "exam_attempts" WHERE "assignment_id" = :assignmentId)', {
            assignmentId: id
          })
          .execute();
      const answers = (await deleteAttemptChildren(ExamAnswer)).affected ?? 0;
      const gradings = (await deleteAttemptChildren(GradingRecord)).affected ?? 0;
      const results = (await deleteAttemptChildren(PublishedResult)).affected ?? 0;
      const attempts = (await manager.getRepository(ExamAttempt).delete({ assignmentId: id })).affected ?? 0;
      await manager.getRepository(ExamAssignment).delete({ id });
      await this.audit.record(
        {
          workspaceId: locked.workspaceId,
          actorUserId: userId,
          action: 'assignment.purged',
          entity: 'assignment',
          entityId: id,
          metadata: { classId: locked.classId, attempts }
        },
        manager
      );
      return { ok: true, deleted: true, attempts, answers, gradings, results };
    });
  }

  /**
   * The list shape for many assignments in a fixed number of queries. The old
   * shape called `view()` per row (four queries each), so a teacher with 60
   * assignments waited on ~240 round trips to open the assignments page.
   */
  private async views(rows: ExamAssignment[], viewer: Viewer) {
    if (!rows.length) return [];
    const examIds = Array.from(new Set(rows.map((row) => row.examId)));
    const classIds = Array.from(new Set(rows.map((row) => row.classId).filter(Boolean) as string[]));
    const studentIds = Array.from(new Set(rows.map((row) => row.studentId).filter(Boolean) as string[]));
    const [exams, classes, students, attemptCounts] = await Promise.all([
      this.exams.find({ where: { id: In(examIds) } }),
      classIds.length ? this.classes.find({ where: { id: In(classIds) } }) : Promise.resolve([]),
      studentIds.length ? this.students.find({ where: { id: In(studentIds) } }) : Promise.resolve([]),
      this.attempts
        .createQueryBuilder('attempt')
        .select('attempt.assignment_id', 'id')
        .addSelect('COUNT(*)', 'count')
        .where('attempt.assignment_id IN (:...ids)', { ids: rows.map((row) => row.id) })
        .groupBy('attempt.assignment_id')
        .getRawMany()
    ]);
    const examById = new Map(exams.map((exam) => [exam.id, exam]));
    const classById = new Map(classes.map((classroom) => [classroom.id, classroom]));
    const studentById = new Map(students.map((student) => [student.id, student]));
    const countByAssignment = new Map(attemptCounts.map((row) => [row.id, Number(row.count)]));
    return rows.map((row) => {
      const exam = examById.get(row.examId);
      const classroom = row.classId ? classById.get(row.classId) : null;
      const student = row.studentId ? studentById.get(row.studentId) : null;
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        examId: row.examId,
        examTitle: exam?.title || '',
        examStatus: exam?.status || '',
        duration: exam?.durationMinutes || 0,
        classId: row.classId,
        className: classroom?.name || '',
        studentId: row.studentId,
        studentName: student?.fullName || '',
        type: row.type,
        dueAt: row.dueAt,
        active: row.active,
        attemptCount: countByAssignment.get(row.id) || 0,
        canPurge: mayPurge(row, viewer),
        createdAt: row.createdAt
      };
    });
  }

  private async view(row: ExamAssignment, viewer: Viewer) {
    const [exam, classroom, student, attemptCount] = await Promise.all([
      this.exams.findOne({ where: { id: row.examId } }),
      row.classId ? this.classes.findOne({ where: { id: row.classId } }) : Promise.resolve(null),
      row.studentId ? this.students.findOne({ where: { id: row.studentId } }) : Promise.resolve(null),
      this.attempts.count({ where: { assignmentId: row.id } })
    ]);
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      examId: row.examId,
      examTitle: exam?.title || '',
      examStatus: exam?.status || '',
      duration: exam?.durationMinutes || 0,
      classId: row.classId,
      className: classroom?.name || '',
      studentId: row.studentId,
      studentName: student?.fullName || '',
      type: row.type,
      dueAt: row.dueAt,
      active: row.active,
      attemptCount,
      canPurge: mayPurge(row, viewer),
      createdAt: row.createdAt
    };
  }
}
