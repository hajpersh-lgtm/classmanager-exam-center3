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
  Student,
  TeacherProfile,
  User,
  Workspace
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

/**
 * A full ISO-8601 instant (`2026-01-01T14:30:00.000Z`), never a bare date and
 * never a time without its hour and minute.
 *
 * The sheet's start and end controls are an hour and a minute, so the server
 * holds the same rule: the hour is 00–23 and the minute 00–59, and a value
 * outside that range is refused instead of being normalized into a different
 * moment. The instant keeps its own zone suffix, so the stored time is exactly
 * the instant the teacher picked, in the system's existing time zone handling.
 */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseTimestamp(value: unknown, message: string): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  const match = ISO_INSTANT.exec(text);
  if (!match) throw errors.validation(message);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] == null ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) {
    throw errors.validation('ساعت باید بین ۰ و ۲۳ و دقیقه بین ۰ و ۵۹ باشد.');
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) throw errors.validation(message);
  return parsed;
}

/**
 * The per-assignment control overrides. Only the two navigation rules a teacher
 * can set on an assignment are kept; every other key is ignored rather than
 * stored, so the row can never carry a rule the API does not enforce.
 */
function assignmentSettings(value: unknown): Record<string, boolean> {
  const source: any = value && typeof value === 'object' ? value : {};
  const out: Record<string, boolean> = {};
  if (source.shuffleQuestions !== undefined) out.shuffleQuestions = source.shuffleQuestions === true;
  if (source.allowPreviousQuestion !== undefined) out.allowPreviousQuestion = source.allowPreviousQuestion !== false;
  // This assignment's own answer-key rule, off unless the teacher turned it on.
  // Only a real `true` enables it, so an assignment saved before the control
  // existed keeps the behaviour it had.
  if (source.showAnswerAfterEachQuestion !== undefined) {
    out.showAnswerAfterEachQuestion = source.showAnswerAfterEachQuestion === true;
  }
  return out;
}

/** The students of a batch assignment, or an empty list for a single target. */
function parseStudentIds(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw errors.validation('فهرست دانش‌آموزان انتخاب‌شده معتبر نیست.');
  const ids = Array.from(new Set(value.map((row) => String(row == null ? '' : row).trim()).filter(Boolean)));
  if (ids.length > 200) throw errors.validation('در هر تخصیص گروهی حداکثر ۲۰۰ دانش‌آموز قابل انتخاب است.');
  return ids;
}

/** A duration in whole minutes, or null for "use the exam's own duration". */
function parseDuration(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0) throw errors.validation('مدت آزمون واردشده معتبر نیست.');
  return Math.floor(minutes);
}

/** The window is checked before it is stored: a start after the end is refused. */
function assertWindow(startsAt: Date | null, dueAt: Date | null): void {
  if (startsAt && dueAt && startsAt.getTime() >= dueAt.getTime()) {
    throw errors.validation('زمان شروع باید پیش از زمان پایان باشد.');
  }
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
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  /**
   * `GET /workspaces/:workspaceId/exam-poster?classId=…` — the data behind the
   * class exam poster.
   *
   * Read-only, and only for one class the caller is a member of: the class id is
   * resolved inside the caller's own workspace, so a class of another teacher is
   * refused before anything is read. Only the class's *current* published exams
   * are returned — an archived (cancelled) exam, an unpublished draft, an
   * assignment that was switched off and one whose deadline has passed are all
   * left out. No student row is read at all, so no student name, code or grade
   * can travel with the poster.
   */
  @Get('workspaces/:workspaceId/exam-poster')
  async examPoster(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query('classId') classId?: string
  ) {
    await this.access.requireMember(actor(principal), workspaceId);
    const wantedClassId = String(classId || '').trim();
    if (!wantedClassId) throw errors.validation('کلاس موردنظر برای پوستر را انتخاب کنید.');
    const classroom = await this.classes.findOne({ where: { id: wantedClassId, workspaceId } });
    if (!classroom) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');

    const workspace = await this.workspaces.findOne({ where: { id: workspaceId } });
    const ownerId = workspace?.ownerUserId || null;
    const [owner, profile] = await Promise.all([
      ownerId ? this.users.findOne({ where: { id: ownerId } }) : Promise.resolve(null),
      ownerId ? this.profiles.findOne({ where: { userId: ownerId } }) : Promise.resolve(null)
    ]);

    const rows = await this.assignments.find({ where: { workspaceId, classId: wantedClassId, active: true } });
    const examIds = Array.from(new Set(rows.map((row) => row.examId)));
    const exams = examIds.length ? await this.exams.find({ where: { id: In(examIds) } }) : [];
    const examById = new Map(exams.map((exam) => [exam.id, exam]));
    const now = Date.now();

    // One row per exam: a class that holds the same exam twice is one exam on
    // the poster, at its earliest opening.
    const byExam = new Map<string, { exam: Exam; startsAt: Date | null; dueAt: Date | null; durationMinutes: number }>();
    for (const row of rows) {
      const exam = examById.get(row.examId);
      // Only this workspace's own published exam is current; an archived exam is
      // the cancelled one, and a draft was never handed to the class.
      if (!exam || exam.workspaceId !== workspaceId || exam.status !== 'published') continue;
      // The deadline decides validity: no deadline means the window is open, a
      // past deadline means the exam has expired.
      if (row.dueAt && row.dueAt.getTime() <= now) continue;
      const durationMinutes = row.durationMinutes ?? exam.durationMinutes ?? 0;
      const current = byExam.get(exam.id);
      const startsAt = row.startsAt || null;
      if (!current) {
        byExam.set(exam.id, { exam, startsAt, dueAt: row.dueAt || null, durationMinutes });
        continue;
      }
      const earlier =
        startsAt && (!current.startsAt || startsAt.getTime() < current.startsAt.getTime());
      if (earlier) byExam.set(exam.id, { exam, startsAt, dueAt: row.dueAt || null, durationMinutes });
    }

    const items = Array.from(byExam.values())
      .sort((left, right) => {
        const a = left.startsAt ? left.startsAt.getTime() : Number.POSITIVE_INFINITY;
        const b = right.startsAt ? right.startsAt.getTime() : Number.POSITIVE_INFINITY;
        if (a !== b) return a - b;
        return left.exam.title.localeCompare(right.exam.title, 'fa');
      })
      .map((entry) => {
        // The end time is computed from the opening and the duration; when that
        // cannot be computed the assignment's own deadline is the only real end.
        const computedEnd =
          entry.startsAt && entry.durationMinutes > 0
            ? new Date(entry.startsAt.getTime() + entry.durationMinutes * 60000)
            : null;
        return {
          id: entry.exam.id,
          title: entry.exam.title,
          startsAt: entry.startsAt,
          dueAt: entry.dueAt,
          durationMinutes: entry.durationMinutes,
          endsAt: computedEnd || entry.dueAt || null
        };
      });

    const teacherName =
      String(profile?.displayName || '').trim() ||
      [profile?.firstName, profile?.lastName].filter((part) => String(part || '').trim()).join(' ').trim() ||
      String(owner?.name || '').trim();

    return {
      teacherName,
      schoolName: String(profile?.schoolName || '').trim(),
      className: classroom.name,
      classGrade: String(classroom.grade || '').trim(),
      classSubject: String(classroom.subject || '').trim(),
      generatedAt: new Date(),
      exams: items
    };
  }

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
    const studentIds = parseStudentIds(body?.studentIds);
    // A batch target and a single target are two ways of saying the same thing,
    // so a body that carries both (or a class beside students) is refused
    // instead of silently picking one.
    if (classId && (studentId || studentIds.length)) {
      throw errors.validation('هر تخصیص یا به یک کلاس است یا به دانش‌آموزان؛ هر دو را با هم انتخاب نکنید.');
    }
    if (studentId && studentIds.length) {
      throw errors.validation('یک دانش‌آموز یا فهرست دانش‌آموزان را انتخاب کنید، نه هر دو.');
    }
    if (!classId && !studentId && !studentIds.length) throw errors.validation('کلاس یا دانش‌آموز مقصد را انتخاب کنید.');

    if (classId) {
      const classroom = await this.classes.findOne({ where: { id: classId, workspaceId } });
      if (!classroom) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
    }
    if (studentId || studentIds.length) {
      // A student may belong through an enrollment rather than the legacy
      // single-workspace column, so membership is resolved from both. Every
      // selected student is checked here, before anything is stored: a batch
      // never creates assignments for a student this workspace does not hold.
      const members = await workspaceStudentIds(this.assignments.manager.connection, workspaceId);
      const unknown = (studentIds.length ? studentIds : [studentId as string]).filter((id) => !members.has(id));
      if (unknown.length) {
        throw errors.validation(
          unknown.length > 1
            ? 'برخی از دانش‌آموزان انتخاب‌شده متعلق به این فضای کاری نیستند.'
            : 'دانش‌آموز انتخاب‌شده متعلق به این فضای کاری نیست.',
          { ids: unknown }
        );
      }
    }

    const startsAt = parseTimestamp(body?.startsAt, 'زمان شروع واردشده معتبر نیست.');
    const dueAt = parseTimestamp(body?.dueAt, 'مهلت واردشده معتبر نیست.');
    assertWindow(startsAt, dueAt);
    // The editable duration starts from the exam's own duration; NULL keeps
    // following the exam, which is what every older assignment does.
    const durationMinutes =
      body?.durationMinutes === undefined ? (exam.durationMinutes || null) : parseDuration(body.durationMinutes);
    const settings = assignmentSettings(body?.settings);

    // One exam to several students: one assignment per student, in one
    // transaction. A student who already holds an active assignment of this exam
    // is reported back instead of being assigned twice, so a repeated click or a
    // mixed selection can never produce duplicate rows.
    if (studentIds.length) {
      const saved = await this.assignments.manager.transaction(async (manager) => {
        const repo = manager.getRepository(ExamAssignment);
        const existing = await repo.find({
          where: { workspaceId, examId: exam.id, studentId: In(studentIds), active: true }
        });
        const taken = new Set(existing.map((row) => row.studentId));
        const created: ExamAssignment[] = [];
        const skipped: { studentId: string; message: string }[] = [];
        for (const id of studentIds) {
          if (taken.has(id)) {
            skipped.push({ studentId: id, message: 'این آزمون از قبل به این دانش‌آموز تخصیص یافته است.' });
            continue;
          }
          created.push(
            await repo.save({
              workspaceId,
              examId: exam.id,
              classId: null,
              studentId: id,
              type: exam.type,
              startsAt,
              dueAt,
              durationMinutes,
              settings,
              active: true,
              createdBy: userId
            })
          );
        }
        if (created.length) {
          await this.audit.record(
            {
              workspaceId,
              actorUserId: userId,
              action: 'assignment.created',
              entity: 'assignment',
              entityId: created[0].id,
              metadata: { examId: exam.id, studentIds: created.map((row) => row.studentId), count: created.length }
            },
            manager
          );
        }
        return { created, skipped };
      });
      return {
        ok: saved.created.length > 0,
        created: await this.views(saved.created, viewerOf(principal)),
        skipped: saved.skipped
      };
    }

    const row = await this.assignments.save({
      workspaceId,
      examId: exam.id,
      classId,
      studentId,
      type: exam.type,
      startsAt,
      dueAt,
      durationMinutes,
      settings: assignmentSettings(body?.settings),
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
    if (body?.startsAt !== undefined) {
      patch.startsAt = parseTimestamp(body.startsAt, 'زمان شروع واردشده معتبر نیست.');
    }
    if (body?.dueAt !== undefined) {
      patch.dueAt = parseTimestamp(body.dueAt, 'مهلت واردشده معتبر نیست.');
    }
    assertWindow(
      patch.startsAt !== undefined ? patch.startsAt : row.startsAt,
      patch.dueAt !== undefined ? patch.dueAt : row.dueAt
    );
    if (body?.durationMinutes !== undefined) patch.durationMinutes = parseDuration(body.durationMinutes);
    if (body?.settings !== undefined) patch.settings = assignmentSettings(body.settings);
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
        startsAt: row.startsAt,
        dueAt: row.dueAt,
        // The effective duration: the assignment's own value, or the exam's.
        durationMinutes: row.durationMinutes ?? exam?.durationMinutes ?? 0,
        durationMinutesOverride: row.durationMinutes,
        settings: row.settings || {},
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
      startsAt: row.startsAt,
      dueAt: row.dueAt,
      durationMinutes: row.durationMinutes ?? exam?.durationMinutes ?? 0,
      durationMinutesOverride: row.durationMinutes,
      settings: row.settings || {},
      active: row.active,
      attemptCount,
      canPurge: mayPurge(row, viewer),
      createdAt: row.createdAt
    };
  }
}
