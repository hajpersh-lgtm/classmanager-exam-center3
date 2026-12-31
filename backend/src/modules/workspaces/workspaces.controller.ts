import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import {
  ClassRoom,
  Exam,
  ExamAttempt,
  ExamAssignment,
  ExamQuestion,
  GradingRecord,
  Question,
  RefreshSession,
  Student,
  StudentCredential,
  StudentEnrollment,
  StudentPhoto,
  TeacherProfile,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { listResponse, parseListWindow, runListWindow } from '../../common/pagination';
import { persianNameOrder } from '../../common/persian-sort';
import { AuditService } from '../audit/audit.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { WorkspaceAccess } from './access.service';
import { ClassAllowanceService } from './class-allowance.service';
import { hashSecret } from '../auth/password';
import { assertPassword, assertUsername } from '../auth/student-account';
import { clearLegacyWorkspaceLink } from '../auth/student-identity';
import {
  assertNationalCode,
  encryptNationalCode,
  lastFour,
  maskNationalCode,
  nationalCodeHmac
} from '../auth/national-code';
import { shared } from '../../shared/engine';
import { randomUUID } from 'node:crypto';
import { decodePhotoPart, ImageFailure, ImageValidationError } from './student-photo';
import { ImageProcessingError, optimizeStudentPhoto, OptimizedPhoto } from './student-photo-codec';

const GRADING_RULE_KEYS = ['whitespace', 'persian', 'caseInsensitive', 'digits', 'punctuation', 'diacritics'] as const;

function cleanSubjects(input: unknown): Array<{ id: string; name: string }> {
  const list = Array.isArray(input) ? input : [];
  const out: Array<{ id: string; name: string }> = [];
  for (const item of list) {
    const raw = item && typeof item === 'object' ? (item as any).name : item;
    const name = String(raw == null ? '' : raw).trim().slice(0, 60);
    if (!name) continue;
    if (out.some((subject) => subject.name === name)) continue;
    const rawId = item && typeof item === 'object' ? String((item as any).id || '').trim() : '';
    out.push({ id: rawId.slice(0, 64) || 'subj_' + randomUUID().slice(0, 8), name });
    if (out.length >= 40) break;
  }
  return out;
}

function cleanGrading(input: unknown, current: Record<string, unknown>): Record<string, boolean> {
  const base = Object.assign({}, shared.schema.defaultGradingSettings(), current || {}) as Record<string, boolean>;
  const patch = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  GRADING_RULE_KEYS.forEach((key) => {
    if (typeof patch[key] === 'boolean') base[key] = patch[key] as boolean;
  });
  return base;
}

class WorkspaceDto {
  @IsOptional() @IsString() @Length(2, 160) name?: string;
  @IsOptional() @IsString() schoolName?: string;
  @IsOptional() @IsString() teacherName?: string;
  @IsOptional() @IsString() academicYear?: string;
  @IsOptional() subjects?: unknown;
  @IsOptional() grading?: unknown;
}

class ClassDto {
  @IsString() @Length(1, 160, { message: 'نام کلاس باید بین ۱ تا ۱۶۰ نویسه باشد.' }) name: string;
  @IsOptional() @IsString() @MaxLength(120, { message: 'درس کلاس باید حداکثر ۱۲۰ نویسه باشد.' }) subject?: string;
  @IsOptional() @IsString() @MaxLength(40, { message: 'پایهٔ کلاس باید حداکثر ۴۰ نویسه باشد.' }) grade?: string;
}

class StudentDto {
  @IsString() @Length(1, 160, { message: 'نام کامل دانش‌آموز باید بین ۱ تا ۱۶۰ نویسه باشد.' }) fullName: string;
  @IsOptional() @IsString() @MaxLength(40, { message: 'کد دانش‌آموزی باید حداکثر ۴۰ نویسه باشد.' }) code?: string;
  @IsOptional() @IsUUID() classId?: string | null;
  /** The global sign-in identity; when present, no username is needed. */
  @IsOptional() @IsString() nationalCode?: string;
  /** Legacy teacher-chosen sign-in name; required only without a national code. */
  @IsOptional() @IsString() username?: string;
  /** Teacher-chosen initial password; required when the account is created. */
  @IsOptional() @IsString() password?: string;
  @IsOptional() @IsString() status?: string;
}

class InviteDto {
  @IsString() email: string;
  @IsOptional() @IsString() role?: string;
}

function teacherOnly(principal: Principal) {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

/** User-facing wording for each validation failure of one photo part. */
const PHOTO_ERRORS: Record<ImageFailure, string> = {
  missing: 'ارسال نشده است.',
  invalid: 'معتبر نیست.',
  too_large: 'بیشتر از سقف مجاز است.',
  unsupported: 'باید تصویر JPEG، PNG یا WebP باشد.',
  corrupt: 'خراب است یا کامل بارگذاری نشده؛ فایل سالم دیگری انتخاب کنید.',
  dimensions: 'ابعاد آن بیش از حد مجاز است (حداکثر ۱۰۰۰۰ پیکسل در هر ضلع و ۴۰ مگاپیکسل).',
  mime_mismatch: 'نوع اعلام‌شده با محتوای واقعی تصویر هم‌خوان نیست.'
};

/**
 * Decodes one base64 photo part and validates it before anything is stored.
 * The bytes are checked for a real image structure and bounded dimensions, so
 * a file that merely carries an image header is still refused.
 */
function decodePhoto(part: unknown, label: string, maxBytes: number): { mime: string; data: Buffer } {
  try {
    return decodePhotoPart(part, maxBytes);
  } catch (error) {
    if (error instanceof ImageValidationError) throw errors.validation(label + ' ' + PHOTO_ERRORS[error.reason]);
    throw error;
  }
}

@Controller()
@UseGuards(SessionGuard)
export class WorkspacesController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly allowance: ClassAllowanceService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(WorkspaceMembership) private readonly memberships: Repository<WorkspaceMembership>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentCredential) private readonly credentials: Repository<StudentCredential>,
    @InjectRepository(StudentEnrollment) private readonly enrollments: Repository<StudentEnrollment>,
    @InjectRepository(StudentPhoto) private readonly photos: Repository<StudentPhoto>,
    @InjectRepository(RefreshSession) private readonly sessions: Repository<RefreshSession>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(ExamQuestion) private readonly examQuestions: Repository<ExamQuestion>,
    @InjectRepository(GradingRecord) private readonly grading: Repository<GradingRecord>,
    @InjectRepository(TeacherProfile) private readonly teacherProfiles: Repository<TeacherProfile>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly settings: PlatformSettingsService
  ) {}

  // ------------------------------------------------------------- workspaces

  @Get('workspaces')
  async list(@CurrentPrincipal() principal: Principal) {
    return this.access.listForUser(teacherOnly(principal));
  }

  @Get('workspaces/:id')
  async get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const ctx = await this.access.requireMember(teacherOnly(principal), id);
    return { ...ctx.workspace, role: ctx.role };
  }

  /**
   * Updates the workspace profile, subject list and auto-grading rules. Every
   * field is optional so the settings screen can save one card at a time; the
   * stored `settings` document is merged, never replaced wholesale.
   */
  @Patch('workspaces/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: WorkspaceDto) {
    const userId = teacherOnly(principal);
    const ctx = await this.access.requireManager(userId, id);
    const current = (ctx.workspace.settings || {}) as Record<string, any>;
    const patch: any = { updatedAt: new Date() };

    if (dto.name != null) {
      const name = String(dto.name).trim();
      if (name.length < 2) throw errors.validation('نام فضای کاری باید حداقل ۲ نویسه باشد.');
      patch.name = name.slice(0, 160);
    }

    const settings: Record<string, any> = Object.assign({}, current);
    if (dto.schoolName != null) settings.schoolName = String(dto.schoolName).trim().slice(0, 160);
    if (dto.teacherName != null) settings.teacherName = String(dto.teacherName).trim().slice(0, 160);
    if (dto.academicYear != null) settings.academicYear = String(dto.academicYear).trim().slice(0, 20);

    if (dto.subjects != null) {
      const previous: any[] = Array.isArray(current.subjects) ? current.subjects : [];
      const next = cleanSubjects(dto.subjects);
      const removed = previous.filter((subject) => subject && subject.name && !next.some((item) => item.name === subject.name));
      for (const subject of removed) {
        const used = await this.questions
          .createQueryBuilder('q')
          .where('q.workspace_id = :id', { id })
          .andWhere("q.status = 'active'")
          .andWhere("q.payload->>'subject' = :name", { name: subject.name })
          .getCount();
        if (used > 0) throw errors.conflict('درس «' + subject.name + '» در بانک سؤال استفاده شده و حذف آن مجاز نیست.');
      }
      settings.subjects = next;
    }

    if (dto.grading != null) settings.grading = cleanGrading(dto.grading, current.grading);
    patch.settings = settings;

    await this.workspaces.update({ id }, patch);
    const updated = await this.access.requireMember(userId, id);
    return { ...updated.workspace, role: updated.role };
  }

  @Get('workspaces/:id/overview')
  async overview(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    const [classes, students, questions, exams, assignments, attempts] = await Promise.all([
      this.classes.count({ where: { workspaceId: id } }),
      this.enrollments.count({ where: { workspaceId: id, status: 'active' } }),
      this.questions.count({ where: { workspaceId: id } }),
      this.exams.count({ where: { workspaceId: id } }),
      this.assignments.count({ where: { workspaceId: id } }),
      this.attempts.count({ where: { workspaceId: id } })
    ]);
    return { classes, students, questions, exams, assignments, attempts };
  }

  /**
   * Read-only aggregate for the teacher dashboard. It reuses the same
   * membership gate as every workspace route and returns only the counts and
   * recent activity the signed-in teacher is already allowed to read.
   */
  @Get('workspaces/:id/dashboard')
  async dashboard(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    /*
     * One statement instead of eight. Each subquery is exactly the `count(*)`
     * the eight repository calls issued, but the dashboard is the teacher's
     * landing page: on a shared host eight extra round trips cost more than the
     * index scans they carry, and the request sits in front of the LCP heading.
     */
    const [countRow] = await this.dataSource.query(
      `SELECT
         (SELECT count(*) FROM classes WHERE workspace_id = $1)::int AS classes,
         (SELECT count(*) FROM student_enrollments WHERE workspace_id = $1 AND status = 'active')::int AS students,
         (SELECT count(*) FROM questions WHERE workspace_id = $1)::int AS questions,
         (SELECT count(*) FROM exams WHERE workspace_id = $1)::int AS exams,
         (SELECT count(*) FROM exam_assignments WHERE workspace_id = $1)::int AS assignments,
         (SELECT count(*) FROM exam_attempts WHERE workspace_id = $1)::int AS attempts,
         (SELECT count(*) FROM exams WHERE workspace_id = $1 AND status = 'published')::int AS published_exams,
         (SELECT count(*) FROM grading_records WHERE workspace_id = $1 AND status = 'pending_manual')::int AS pending_grading`,
      [id]
    );
    const { classes, students, questions, exams, assignments, attempts } = countRow;
    const publishedExams = countRow.published_exams;
    const pendingGrading = countRow.pending_grading;

    const examRows = await this.exams.find({ where: { workspaceId: id }, order: { updatedAt: 'DESC' }, take: 5 });
    // Two grouped counts for the five recent exams instead of ten single
    // counts: the dashboard is the teacher's landing page.
    const recentExamIds = examRows.map((exam) => exam.id);
    const [questionCountRows, attemptCountRows] = recentExamIds.length
      ? await Promise.all([
          this.examQuestions
            .createQueryBuilder('eq')
            .select('eq.exam_id', 'id')
            .addSelect('COUNT(*)', 'count')
            .where('eq.exam_id IN (:...ids)', { ids: recentExamIds })
            .groupBy('eq.exam_id')
            .getRawMany(),
          this.attempts
            .createQueryBuilder('attempt')
            .select('attempt.exam_id', 'id')
            .addSelect('COUNT(*)', 'count')
            .where('attempt.exam_id IN (:...ids)', { ids: recentExamIds })
            .groupBy('attempt.exam_id')
            .getRawMany()
        ])
      : [[], []];
    const questionCountByExam = new Map(questionCountRows.map((row) => [row.id, Number(row.count)]));
    const attemptCountByExam = new Map(attemptCountRows.map((row) => [row.id, Number(row.count)]));
    const recentExams = examRows.map((exam) => ({
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      grade: exam.grade,
      status: exam.status,
      questionCount: questionCountByExam.get(exam.id) || 0,
      attemptCount: attemptCountByExam.get(exam.id) || 0,
      updatedAt: exam.updatedAt
    }));

    const submitted = await this.attempts.find({
      where: { workspaceId: id, submittedAt: Not(IsNull()) },
      order: { submittedAt: 'DESC' },
      take: 5
    });
    // Three batched lookups for the five recent submissions instead of fifteen.
    const submittedAttemptIds = submitted.map((attempt) => attempt.id);
    const [submittedStudents, submittedExams, submittedRecords] = submitted.length
      ? await Promise.all([
          this.students.find({ where: { id: In(Array.from(new Set(submitted.map((attempt) => attempt.studentId)))) } }),
          this.exams.find({ where: { id: In(Array.from(new Set(submitted.map((attempt) => attempt.examId)))) } }),
          this.grading.find({ where: { attemptId: In(submittedAttemptIds) } })
        ])
      : [[], [], []];
    const submittedStudentById = new Map(submittedStudents.map((student) => [student.id, student]));
    const submittedExamById = new Map(submittedExams.map((exam) => [exam.id, exam]));
    const submittedRecordByAttempt = new Map(submittedRecords.map((record) => [record.attemptId, record]));
    const recentSubmissions: any[] = submitted.map((attempt) => {
      const student = submittedStudentById.get(attempt.studentId);
      const exam = submittedExamById.get(attempt.examId);
      const record = submittedRecordByAttempt.get(attempt.id);
      return {
        attemptId: attempt.id,
        studentName: student?.fullName || '',
        examTitle: exam?.title || '',
        submittedAt: attempt.submittedAt,
        pendingManual: record?.status === 'pending_manual',
        score: record ? Number(record.total) : null,
        total: record ? Number(record.maxScore) : null
      };
    });

    return {
      counts: { classes, students, questions, exams, assignments, attempts, publishedExams, pendingGrading },
      recentExams,
      recentSubmissions
    };
  }

  // ------------------------------------------------------------- memberships

  /**
   * The workspace member list. Same contract as the other teacher lists: the
   * bare array without `?page`/`?pageSize`, the paginated envelope with them,
   * and a total order (`created_at ASC, id ASC`) so paging is stable.
   */
  @Get('workspaces/:id/members')
  async listMembers(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query() query?: Record<string, unknown>
  ) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    const window = parseListWindow(query);
    const qb = this.memberships
      .createQueryBuilder('m')
      .where('m.workspace_id = :id', { id })
      .andWhere("m.status = 'active'")
      .orderBy('m.created_at', 'ASC')
      .addOrderBy('m.id', 'ASC');
    const { rows, total } = await runListWindow<WorkspaceMembership>(qb, window);
    return listResponse(await this.memberViews(rows), total, window);
  }

  private async memberViews(rows: WorkspaceMembership[]) {
    if (!rows.length) return [];
    const users = await this.users.find({ where: { id: In(Array.from(new Set(rows.map((row) => row.userId)))) } });
    const byId = new Map(users.map((user) => [user.id, user]));
    return rows.map((row) => {
      const user = byId.get(row.userId);
      return {
        id: row.id,
        userId: row.userId,
        role: row.role,
        status: row.status,
        name: user?.name || '',
        email: user?.email || ''
      };
    });
  }

  @Post('workspaces/:id/members')
  async invite(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: InviteDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    const email = dto.email.trim().toLowerCase();
    const user = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    if (!user) throw errors.notFound('کاربری با این ایمیل ثبت نشده است. ابتدا حساب معلم بسازد.');
    const existing = await this.memberships.findOne({ where: { workspaceId: id, userId: user.id } });
    if (existing && existing.status === 'active') throw errors.conflict('این کاربر عضو فضای کاری است.');
    const role = ['owner', 'teacher', 'assistant'].includes(dto.role || '') ? dto.role! : 'teacher';
    // A previously removed member is re-activated instead of blocked, so an
    // accidental removal never locks that teacher out for good.
    const row = existing
      ? await this.memberships.save({ ...existing, role, status: 'active', updatedAt: new Date() })
      : await this.memberships.save({ workspaceId: id, userId: user.id, role, status: 'active' });
    await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'membership.added', entity: 'user', entityId: user.id });
    return { id: row.id, userId: user.id, role: row.role, status: row.status, name: user.name, email: user.email };
  }

  @Delete('workspaces/:id/members/:membershipId')
  async removeMember(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Param('membershipId') membershipId: string) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    const row = await this.memberships.findOne({ where: { id: membershipId, workspaceId: id } });
    if (!row) throw errors.notFound();
    if (row.role === 'owner') throw errors.conflict('مالک فضای کاری قابل حذف نیست.');
    if (row.status === 'active') {
      // Access is re-checked against an active membership on every request, so
      // the removed member loses access immediately without touching their data.
      await this.memberships.update({ id: membershipId }, { status: 'removed', updatedAt: new Date() });
      await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'membership.removed', entity: 'user', entityId: row.userId });
    }
    return { ok: true };
  }

  // ----------------------------------------------------------------- classes

  /**
   * The workspace class list. `?page`/`?pageSize` opt into the paginated
   * envelope; without them the bare array is returned as before. `id` is the
   * tiebreaker on top of `created_at`, so classes created in the same
   * millisecond keep one fixed order across pages.
   */
  @Get('workspaces/:id/classes')
  async listClasses(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query() query?: Record<string, unknown>
  ) {
    await this.access.requireMember(teacherOnly(principal), id);
    const window = parseListWindow(query);
    const qb = this.classes
      .createQueryBuilder('c')
      .where('c.workspace_id = :id', { id })
      .orderBy('c.created_at', 'ASC')
      .addOrderBy('c.id', 'ASC');
    const { rows, total } = await runListWindow<ClassRoom>(qb, window);
    return listResponse(await this.classViews(rows), total, window);
  }

  /**
   * Adds the roster size to each class row. The teacher's class table used to
   * count students from a second, unpaginated student list; with both lists
   * paginated the count has to travel with the same request, in one grouped
   * query for the page's classes only.
   */
  private async classViews(rows: ClassRoom[]) {
    if (!rows.length) return [];
    const counts = await this.enrollments
      .createQueryBuilder('e')
      .select('e.class_id', 'classId')
      .addSelect('COUNT(*)', 'count')
      .where('e.class_id IN (:...ids)', { ids: rows.map((row) => row.id) })
      .andWhere('e.status IN (:...statuses)', { statuses: ['active', 'inactive'] })
      .groupBy('e.class_id')
      .getRawMany<{ classId: string; count: string }>();
    const byClass = new Map(counts.map((row) => [row.classId, Number(row.count)]));
    return rows.map((row) => ({ ...row, studentCount: byClass.get(row.id) || 0 }));
  }

  /**
   * The teacher's own view of the class allowance, so the panel can hide the
   * "new class" action instead of letting the request fail. The server still
   * decides: `createClass` re-applies the same rule under a lock.
   */
  @Get('workspaces/:id/class-allowance')
  async classAllowance(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.access.requireMember(teacherOnly(principal), id);
    return this.allowance.read(id);
  }

  @Post('workspaces/:id/classes')
  async createClass(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: ClassDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    // The one-class policy (unless the platform administrator granted this
    // teacher more) is applied inside the insert's transaction, so a direct API
    // call and two simultaneous calls both meet the same rule.
    const row = await this.allowance.createClass(id, (manager) =>
      manager.getRepository(ClassRoom).save({
        workspaceId: id,
        name: dto.name.trim(),
        subject: dto.subject || '',
        grade: dto.grade || '',
        status: 'active'
      })
    );
    await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'class.created', entity: 'class', entityId: row.id });
    return row;
  }

  @Patch('classes/:classId')
  async updateClass(@CurrentPrincipal() principal: Principal, @Param('classId') classId: string, @Body() dto: ClassDto) {
    const row = await this.classes.findOne({ where: { id: classId } });
    if (!row) throw errors.notFound('کلاس پیدا نشد.');
    await this.access.requireManager(teacherOnly(principal), row.workspaceId);
    await this.classes.update({ id: classId }, { name: dto.name, subject: dto.subject || '', grade: dto.grade || '', updatedAt: new Date() });
    return this.classes.findOne({ where: { id: classId } });
  }

  @Delete('classes/:classId')
  async deleteClass(@CurrentPrincipal() principal: Principal, @Param('classId') classId: string) {
    const row = await this.classes.findOne({ where: { id: classId } });
    if (!row) throw errors.notFound('کلاس پیدا نشد.');
    await this.access.requireManager(teacherOnly(principal), row.workspaceId);
    // A class may only be archived once it holds no active student: archiving
    // it under an enrolled student would leave that student without a class,
    // the state the create/update/import paths refuse to produce.
    const enrolled = await this.enrollments.count({
      // A deactivated membership still belongs to its class, so archiving the
      // class would leave it pointing at an archived row.
      where: { workspaceId: row.workspaceId, classId, status: In(['active', 'inactive']) }
    });
    if (enrolled > 0) {
      throw errors.conflict('این کلاس دانش‌آموز دارد؛ ابتدا دانش‌آموزان را به کلاس دیگری منتقل کنید.');
    }
    await this.classes.update({ id: classId }, { status: 'archived', updatedAt: new Date() });
    return { ok: true };
  }

  // ---------------------------------------------------------------- students

  /**
   * The workspace roster: one membership row per student, ordered by name.
   *
   * The name order used to be produced in memory (`localeCompare`), which made
   * the list unpaginable — a page cut out of an in-memory sort can repeat or
   * drop a row — and scanned every membership on every open. The sort now runs
   * in SQL with the enrollment id as a tiebreaker (a total order), so
   * `?page`/`?pageSize` return a real slice and `?classId` filters in the same
   * query instead of after the fact. The three batched lookups (students,
   * photo metadata, and the page itself) are unchanged in shape.
   */
  @Get('workspaces/:id/students')
  async listStudents(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query('classId') classId?: string,
    @Query() query?: Record<string, unknown>
  ) {
    await this.access.requireMember(teacherOnly(principal), id);
    // A deactivated student keeps the membership and stays in the list so the
    // teacher can turn the account back on; only a removed membership is gone.
    const qb = this.enrollments
      .createQueryBuilder('e')
      .where('e.workspace_id = :workspaceId', { workspaceId: id })
      .andWhere('e.status IN (:...statuses)', { statuses: ['active', 'inactive'] })
      // The name lives on the student row. It is read through a primary-key
      // subquery rather than a join so the LIMIT/OFFSET applies to the
      // membership rows themselves — a join here would force TypeORM to page
      // through a DISTINCT id subquery and lose the ordering.
      // Natural Persian order, rebuilt inside SQL so it is identical on every
      // host and locale (see common/persian-sort.ts); `e.id` keeps it a total
      // order, so pages can never repeat or skip a student.
      .orderBy(persianNameOrder('(SELECT s.full_name FROM students s WHERE s.id = e.student_id)'), 'ASC')
      .addOrderBy('e.id', 'ASC');
    if (classId) qb.andWhere('e.class_id = :classId', { classId });
    const window = parseListWindow(query);
    const { rows, total } = await runListWindow<StudentEnrollment>(qb, window);
    return listResponse(await this.studentViews(rows), total, window);
  }

  /** The list shape for a page of memberships in a fixed number of queries. */
  private async studentViews(enrollments: StudentEnrollment[]) {
    if (!enrollments.length) return [];
    const ids = Array.from(new Set(enrollments.map((row) => row.studentId)));
    const [students, photoRows] = await Promise.all([
      this.students.find({ where: { id: In(ids) } }),
      // Only the metadata: the image bytes never travel with the list.
      this.photos.find({ where: { studentId: In(ids) }, select: ['studentId', 'updatedAt'] })
    ]);
    const byId = new Map(students.map((row) => [row.id, row]));
    const photoById = new Map(photoRows.map((row) => [row.studentId, row]));
    return enrollments
      .map((enrollment) => {
        const student = byId.get(enrollment.studentId);
        return student ? this.publicStudent(student, enrollment, photoById.get(student.id)) : null;
      })
      .filter(Boolean);
  }

  @Post('workspaces/:id/students')
  async createStudent(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: StudentDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    // A student always belongs to a class: the offline workspace has required
    // one for a long time and the server enforces the same rule, so no account
    // is created that a class-targeted exam or game can never reach.
    const classId = await this.resolveStudentClass(id, dto.classId);

    // A national code makes the account global; otherwise the legacy
    // teacher-chosen username identifies it. The password is always required
    // and is never returned.
    const nationalCode = dto.nationalCode ? assertNationalCode(dto.nationalCode) : '';
    const password = assertPassword(dto.password);
    let username: string | null = null;
    if (!nationalCode) {
      username = assertUsername(dto.username);
      await this.assertUsernameFree(username);
    } else if (dto.username) {
      username = assertUsername(dto.username);
      await this.assertUsernameFree(username);
    }

    const hmac = nationalCode ? nationalCodeHmac(nationalCode) : null;
    if (hmac) {
      // Never auto-attach an existing person to a teacher who merely typed
      // their national code; that requires the student's own invite flow.
      // The code is a global identity, so a teacher account may hold it too:
      // both tables are checked and the answer stays neutral either way.
      const existing = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
      const teacherAccount = existing ? null : await this.teacherProfiles.findOne({ where: { nationalCodeHmac: hmac } });
      if (existing || teacherAccount) throw errors.conflict('ثبت این دانش‌آموز ممکن نیست.');
    }

    const code = (dto.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
    const existingCode = await this.enrollments.findOne({ where: { workspaceId: id, localCode: code } });
    if (existingCode) throw errors.conflict('این کد دانش‌آموزی قبلاً در این فضای کاری ثبت شده است.');

    const student = await this.dataSource.transaction(async (tx) => {
      const saved = await tx.save(Student, {
        workspaceId: id,
        classId,
        code,
        username,
        fullName: dto.fullName.trim(),
        status: 'active',
        nationalCodeHmac: hmac,
        nationalCodeEnc: nationalCode ? encryptNationalCode(nationalCode) : null,
        nationalCodeLast4: nationalCode ? lastFour(nationalCode) : null
      });
      await tx.save(StudentCredential, {
        studentId: saved.id,
        passwordHash: hashSecret(password),
        passwordSalt: 'scrypt',
        mustChange: false
      });
      await tx.save(StudentEnrollment, {
        studentId: saved.id,
        workspaceId: id,
        classId,
        localCode: code,
        status: 'active',
        approvedAt: new Date()
      });
      return saved;
    });
    await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'student.created', entity: 'student', entityId: student.id });
    return this.publicStudent(student);
  }

  @Patch('students/:studentId')
  async updateStudent(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string, @Body() dto: StudentDto) {
    const userId = teacherOnly(principal);
    const { student: row, enrollment } = await this.studentMembership(userId, studentId);
    const workspaceId = enrollment ? enrollment.workspaceId : row.workspaceId!;
    // A class is required and may only be replaced by another class of the same
    // workspace; clearing it is refused so the invariant cannot be undone.
    if (dto.classId !== undefined) {
      if (!dto.classId) throw errors.validation('انتخاب کلاس الزامی است؛ دانش‌آموز بدون کلاس ذخیره نمی‌شود.');
      await this.assertClass(workspaceId, dto.classId);
    }

    const patch: any = {
      fullName: dto.fullName.trim(),
      classId: dto.classId === undefined ? row.classId : dto.classId || null,
      updatedAt: new Date()
    };
    if (dto.username !== undefined) {
      const username = assertUsername(dto.username);
      await this.assertUsernameFree(username, studentId);
      patch.username = username;
    }
    // A national-code change is a global identity change: it never alters the
    // internal id, and it is refused for a code that belongs to another account.
    if (dto.nationalCode !== undefined) {
      const code = assertNationalCode(dto.nationalCode);
      const hmac = nationalCodeHmac(code);
      if (hmac !== row.nationalCodeHmac) {
        await this.assertIdentityOwner(userId, row, enrollment);
        const studentClash = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
        if (studentClash && studentClash.id !== studentId) {
          throw errors.conflict('این کد ملی متعلق به حساب دانش‌آموز دیگری است؛ تغییر انجام نشد.');
        }
        const teacherClash = await this.teacherProfiles.findOne({ where: { nationalCodeHmac: hmac } });
        if (teacherClash) throw errors.conflict('این کد ملی متعلق به حساب معلمی است؛ تغییر انجام نشد.');
        // Written immediately: a status change in the same request returns
        // early, and the identity update must never be dropped silently.
        await this.students.update(
          { id: studentId },
          {
            nationalCodeHmac: hmac,
            nationalCodeEnc: encryptNationalCode(code),
            nationalCodeLast4: lastFour(code),
            updatedAt: new Date()
          }
        );
        await this.audit.record({
          workspaceId,
          actorUserId: userId,
          action: 'student.national_code.changed',
          entity: 'student',
          entityId: studentId,
          // Only the mask reaches the audit log; the raw code never does.
          metadata: {
            from: maskNationalCode(row.nationalCodeLast4),
            to: maskNationalCode(lastFour(code))
          }
        });
      }
    }
    if (dto.status !== undefined) {
      if (!['active', 'inactive'].includes(dto.status)) throw errors.validation('وضعیت حساب معتبر نیست.');
      if (dto.status === 'inactive') {
        await this.deactivateStudentAccount(row, enrollment);
        const fresh = enrollment ? await this.enrollments.findOne({ where: { id: enrollment.id } }) : null;
        return this.publicStudent(await this.students.findOneOrFail({ where: { id: studentId } }), fresh || undefined);
      }
      // An administrative suspension is platform-wide and only a platform
      // admin may lift it; a teacher must never silently undo it from the edit
      // form (the admin twin writes `suspendedAt` alongside the status).
      if (row.suspendedAt) {
        throw errors.conflict('حساب این دانش‌آموز توسط مدیر کل معلق شده است؛ فعال‌سازی آن فقط توسط مدیر کل انجام می‌شود.');
      }
      patch.status = 'active';
      if (enrollment) {
        await this.enrollments.update({ id: enrollment.id }, { status: 'active', updatedAt: new Date() });
      }
    }
    await this.students.update({ id: studentId }, patch);
    if (enrollment && dto.classId !== undefined) {
      await this.enrollments.update(
        { id: enrollment.id },
        { classId: dto.classId || null, updatedAt: new Date() }
      );
    }
    return this.publicStudent(
      await this.students.findOneOrFail({ where: { id: studentId } }),
      enrollment ? await this.enrollments.findOne({ where: { id: enrollment.id } }) || undefined : undefined
    );
  }

  @Delete('students/:studentId')
  async deleteStudent(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string) {
    const userId = teacherOnly(principal);
    const { student, enrollment } = await this.studentMembership(userId, studentId);
    // Removing a membership never deletes the global identity or its history.
    await this.deactivateMembership(student, enrollment);
    const workspaceId = enrollment ? enrollment.workspaceId : student.workspaceId || undefined;
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'student.membership.removed',
      entity: 'student',
      entityId: studentId,
      // The global account and its exam history stay; only this membership goes.
      metadata: { scope: 'workspace', removedFromWorkspace: true }
    });
    return { ok: true, removedFromWorkspace: true, workspaceId: workspaceId || null };
  }

  @Post('students/:studentId/credentials/reset')
  async resetCredential(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string, @Body() body: any) {
    const userId = teacherOnly(principal);
    const { student: row, enrollment } = await this.studentMembership(userId, studentId);
    // A global student can belong to several teachers. The reset hands the new
    // password to the caller, so only the workspace that owns the identity may
    // perform it; any other teacher must let the student change their own
    // password (POST /auth/student/password) instead of taking over the account.
    const ownsIdentity = row.workspaceId
      ? await this.access
          .requireManager(userId, row.workspaceId)
          .then(() => true)
          .catch(() => false)
      : false;
    if (!ownsIdentity) {
      // Mirror of the national-code ownership rule: once the identity-owning
      // teacher's membership is gone, the single active membership that
      // remains is the student's only link to a teacher, so that teacher may
      // hand over a new password instead of dead-ending the reset forever.
      const activeMemberships = await this.enrollments.count({ where: { studentId, status: 'active' } });
      // The caller's own row must be that single active membership: an
      // `inactive` row only proves a past link, and counting every active row
      // without checking the caller would let a removed teacher take over an
      // account that now belongs to another workspace.
      if (!enrollment || enrollment.status !== 'active' || activeMemberships !== 1) {
        throw errors.forbidden(
          'این دانش‌آموز به چند معلم متصل است؛ تغییر رمز فقط توسط معلم سازندهٔ حساب یا خود دانش‌آموز انجام می‌شود.'
        );
      }
    }
    const password = assertPassword(body?.password);
    await this.credentials.save({
      studentId,
      passwordHash: hashSecret(password),
      passwordSalt: 'scrypt',
      mustChange: false,
      updatedAt: new Date()
    });
    // A new password invalidates every session that was opened with the old one.
    await this.revokeStudentSessions(studentId);
    await this.audit.record({
      workspaceId: enrollment ? enrollment.workspaceId : row.workspaceId || undefined,
      actorUserId: userId,
      action: 'student.credential.reset',
      entity: 'student',
      entityId: studentId
    });
    return { ok: true };
  }

  @Post('workspaces/:id/students/import')
  async importStudents(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    const rows: any[] = Array.isArray(body?.students) ? body.students : [];
    if (!rows.length) throw errors.validation('فهرست دانش‌آموزان خالی است.');
    if (rows.length > 500) throw errors.validation('حداکثر ۵۰۰ دانش‌آموز در هر بار وارد کردن.');
    const created: any[] = [];
    const issues: Array<{ row: number; message: string }> = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] || {};
      const fullName = String(row.fullName || row.name || '').trim();
      if (!fullName) {
        issues.push({ row: index + 1, message: 'نام دانش‌آموز خالی است.' });
        continue;
      }
      // Widths are checked before anything is written, so an over-long row is
      // reported per row instead of crashing the whole import after the earlier
      // rows were already committed.
      if (fullName.length > 160) {
        issues.push({ row: index + 1, message: 'نام دانش‌آموز باید حداکثر ۱۶۰ نویسه باشد.' });
        continue;
      }
      // Every imported student gets a global identity keyed by national code;
      // the legacy teacher-chosen username path is never used for new rows.
      let password: string;
      let nationalCode: string;
      let hmac: string;
      try {
        password = assertPassword(row.password);
        nationalCode = assertNationalCode(row.nationalCode);
        hmac = nationalCodeHmac(nationalCode);
        // A national code identifies one person across the whole platform, so a
        // teacher account holding it blocks the row as well.
        const studentClash = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
        const teacherClash = studentClash ? null : await this.teacherProfiles.findOne({ where: { nationalCodeHmac: hmac } });
        if (studentClash || teacherClash) {
          issues.push({ row: index + 1, message: 'این کد ملی قبلاً برای حساب دیگری ثبت شده است.' });
          continue;
        }
      } catch (err: any) {
        issues.push({ row: index + 1, message: err?.message || 'کد ملی یا رمز عبور معتبر نیست.' });
        continue;
      }
      // Bulk import obeys the same rule as a single create: the row needs a
      // class, or the workspace must have exactly one so it can be inferred.
      let classId: string;
      try {
        classId = await this.resolveStudentClass(id, row.classId);
      } catch (err: any) {
        issues.push({ row: index + 1, message: err?.message || 'کلاس معتبر نیست.' });
        continue;
      }
      const code = String(row.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
      if (code.length > 40) {
        issues.push({ row: index + 1, message: 'کد دانش‌آموزی باید حداکثر ۴۰ نویسه باشد.' });
        continue;
      }
      const exists = await this.enrollments.findOne({ where: { workspaceId: id, localCode: code } });
      if (exists) {
        issues.push({ row: index + 1, message: 'کد دانش‌آموزی تکراری است.' });
        continue;
      }
      const student = await this.dataSource.transaction(async (tx) => {
        const saved = await tx.save(Student, {
          workspaceId: id,
          classId,
          code,
          username: null,
          fullName,
          status: 'active',
          nationalCodeHmac: hmac,
          nationalCodeEnc: encryptNationalCode(nationalCode),
          nationalCodeLast4: lastFour(nationalCode)
        });
        await tx.save(StudentCredential, {
          studentId: saved.id,
          passwordHash: hashSecret(password),
          passwordSalt: 'scrypt',
          mustChange: false
        });
        await tx.save(StudentEnrollment, {
          studentId: saved.id,
          workspaceId: id,
          classId,
          localCode: code,
          status: 'active',
          approvedAt: new Date()
        });
        return saved;
      });
      // The import summary carries the same masked shape as every other read.
      created.push(this.publicStudent(student));
    }
    await this.audit.record({
      workspaceId: id,
      actorUserId: userId,
      action: 'students.imported',
      entity: 'student',
      metadata: { count: created.length, skipped: issues.length }
    });
    return { created: created.length, skipped: issues.length, errors: issues, students: created };
  }

  // ---------------------------------------------------------- student photo

  /**
   * Stores a student's photo privately. The upload is decoded and re-encoded on
   * the server into the two stored copies — a 512-pixel square for the profile
   * and a bounded full-frame reference — and both land in one row, so a rejected
   * request can never leave a half-replaced photo. There is no public address
   * for either file: only the authenticated read below returns bytes.
   */
  @Put('students/:studentId/photo')
  async uploadStudentPhoto(
    @CurrentPrincipal() principal: Principal,
    @Param('studentId') studentId: string,
    @Body() body: any
  ) {
    const userId = teacherOnly(principal);
    const { student, enrollment } = await this.studentMembership(userId, studentId);
    const workspaceId = enrollment ? enrollment.workspaceId : student.workspaceId;
    const maxPhotoBytes = await this.settings.get<number>('uploads.photoMaxBytes');
    // The client sends the file it has; the server decides what is stored. Both
    // copies are decoded and re-encoded here (bounded, WebP, no metadata), so a
    // `standardized` part from an older client is accepted but ignored: the
    // browser is never trusted to decide what ends up in the database.
    const original = decodePhoto(body?.original, 'تصویر اصلی', maxPhotoBytes);
    let optimized: OptimizedPhoto;
    try {
      optimized = await optimizeStudentPhoto(original.data);
    } catch (error) {
      if (error instanceof ImageProcessingError) {
        throw errors.validation('این تصویر قابل پردازش نیست؛ فایل سالم دیگری انتخاب کنید.');
      }
      throw error;
    }
    const standardized = optimized.standardized;
    const existed = !!(await this.photos.findOne({ where: { studentId }, select: ['studentId'] }));
    // Both files land in one row in a single statement, so a replacement is
    // atomic and two concurrent uploads never leave a half-written or
    // duplicate photo behind.
    await this.photos.upsert(
      {
        studentId,
        // The stored "original" is the normalized reference copy — full frame,
        // aspect preserved, metadata-free and bounded — never the raw upload.
        originalMime: optimized.reference.mime,
        originalData: optimized.reference.data,
        originalSize: optimized.reference.data.length,
        standardizedMime: standardized.mime,
        standardizedData: standardized.data,
        standardizedSize: standardized.data.length,
        updatedBy: userId,
        updatedAt: new Date()
      },
      ['studentId']
    );
    const saved = await this.photos.findOneOrFail({ where: { studentId }, select: ['studentId', 'updatedAt'] });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: existed ? 'student.photo_replaced' : 'student.photo_uploaded',
      entity: 'student',
      entityId: studentId,
      // Counts only: the image bytes never reach the audit log. `uploadedBytes`
      // is what arrived; the other two are what is stored after compression.
      metadata: {
        uploadedBytes: original.data.length,
        referenceBytes: optimized.reference.data.length,
        standardizedBytes: standardized.data.length
      }
    });
    return { studentId, hasPhoto: true, photoUpdatedAt: saved.updatedAt };
  }

  /**
   * The only reader of a stored photo. Access is the same workspace check the
   * student record uses, so a teacher of another workspace gets 403 and an
   * anonymous request gets 401 — the image has no shareable public URL. A
   * member of the workspace (including an assistant) may view the photo, while
   * upload and delete remain manager-only.
   */
  @Get('students/:studentId/photo')
  async studentPhoto(
    @CurrentPrincipal() principal: Principal,
    @Param('studentId') studentId: string,
    @Query('variant') variant: string,
    @Res() res: Response
  ) {
    const userId = teacherOnly(principal);
    await this.studentReadMembership(userId, studentId);
    const row = await this.photos.findOne({ where: { studentId } });
    if (!row) throw errors.notFound('برای این دانش‌آموز عکسی ثبت نشده است.');
    const original = String(variant || '') === 'original';
    res.setHeader('Content-Type', original ? row.originalMime : row.standardizedMime);
    res.setHeader('Content-Disposition', 'inline');
    // Private and uncached: no proxy or browser cache keeps the child's photo.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(original ? row.originalData : row.standardizedData);
  }

  @Delete('students/:studentId/photo')
  async deleteStudentPhoto(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string) {
    const userId = teacherOnly(principal);
    const { student, enrollment } = await this.studentMembership(userId, studentId);
    const workspaceId = enrollment ? enrollment.workspaceId : student.workspaceId;
    const row = await this.photos.findOne({ where: { studentId } });
    if (row) {
      await this.photos.delete({ studentId });
      await this.audit.record({
        workspaceId,
        actorUserId: userId,
        action: 'student.photo_deleted',
        entity: 'student',
        entityId: studentId
      });
    }
    return { studentId, hasPhoto: false };
  }

  /**
   * One student's profile for a teacher who may see them: the same identity
   * shape as the list, plus the class name and a small academic summary built
   * from the records already stored for this workspace. Read access is the
   * workspace membership, so an assistant may open it while a teacher of
   * another workspace gets 403.
   */
  @Get('students/:studentId/profile')
  async studentProfile(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string) {
    const userId = teacherOnly(principal);
    const { student, enrollment } = await this.studentReadMembership(userId, studentId);
    const workspaceId = enrollment ? enrollment.workspaceId : student.workspaceId!;
    const classId = enrollment ? enrollment.classId : student.classId;
    const [photo, room, workspace, attempts] = await Promise.all([
      this.photos.findOne({ where: { studentId }, select: ['studentId', 'updatedAt'] }),
      classId ? this.classes.findOne({ where: { id: classId } }) : Promise.resolve(null),
      this.workspaces.findOne({ where: { id: workspaceId } }),
      this.attempts.find({ where: { studentId, workspaceId }, order: { startedAt: 'DESC' } })
    ]);
    const graded = attempts.length
      ? await this.grading.find({ where: { workspaceId, attemptId: In(attempts.map((row) => row.id)) } })
      : [];
    const scored = graded.filter((row) => Number(row.maxScore) > 0);
    const average = scored.length
      ? Math.round(
          (scored.reduce((sum, row) => sum + (Number(row.total) / Number(row.maxScore)) * 100, 0) / scored.length) * 10
        ) / 10
      : null;
    return {
      ...this.publicStudent(student, enrollment || undefined, photo || undefined),
      className: room ? room.name : '',
      workspaceName: workspace ? workspace.name : '',
      academic: {
        attempts: attempts.length,
        submitted: attempts.filter((row) => row.status === 'submitted').length,
        graded: graded.length,
        averagePercent: average,
        lastAttemptAt: attempts.length ? attempts[0].startedAt : null
      }
    };
  }

  private async assertClass(workspaceId: string, classId: string) {
    const row = await this.classes.findOne({ where: { id: classId, workspaceId } });
    if (!row) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
  }

  /**
   * Every student belongs to a class. A teacher with a single active class gets
   * it inferred, so the common case needs no choice; with several classes the
   * request must name one, and with none the teacher is asked to create a class
   * first. The chosen class always has to belong to the same workspace.
   */
  private async resolveStudentClass(workspaceId: string, classId?: string | null): Promise<string> {
    if (classId) {
      await this.assertClass(workspaceId, classId);
      return classId;
    }
    const active = await this.classes.find({ where: { workspaceId, status: 'active' }, order: { createdAt: 'ASC' } });
    if (active.length === 1) return active[0].id;
    if (!active.length) throw errors.validation('ابتدا یک کلاس بسازید؛ ثبت دانش‌آموز بدون کلاس ممکن نیست.');
    throw errors.validation('انتخاب کلاس الزامی است.');
  }

  /** Usernames are global: two students anywhere can never share one. */
  private async usernameTaken(username: string, exceptStudentId?: string): Promise<boolean> {
    const qb = this.students.createQueryBuilder('s').where('lower(s.username) = :username', { username });
    if (exceptStudentId) qb.andWhere('s.id <> :exceptStudentId', { exceptStudentId });
    return !!(await qb.getOne());
  }

  private async assertUsernameFree(username: string, exceptStudentId?: string) {
    if (await this.usernameTaken(username, exceptStudentId)) {
      throw errors.conflict('این نام کاربری قبلاً استفاده شده است. نام دیگری انتخاب کنید.');
    }
  }

  /** Ends every open session of a student (password reset, deactivation). */
  private async revokeStudentSessions(studentId: string) {
    await this.sessions.update({ studentId }, { revokedAt: new Date() });
  }

  /**
   * A student shared by several teachers has one owner: the workspace that
   * created the global identity. The national code is the sign-in identity for
   * every teacher, so only that owner may re-key it — a teacher who merely
   * shares the student cannot change another teacher's student unilaterally.
   */
  private async assertIdentityOwner(userId: string, student: Student, enrollment: StudentEnrollment | null) {
    const active = await this.enrollments.count({ where: { studentId: student.id, status: 'active' } });
    const ownerWorkspaceId = student.workspaceId || (enrollment ? enrollment.workspaceId : null);
    if (!ownerWorkspaceId) return;
    let isOwner = false;
    try {
      await this.access.requireManager(userId, ownerWorkspaceId);
      isOwner = true;
    } catch (error) {
      /* this teacher is not the identity owner */
    }
    if (isOwner) return;
    if (active > 1) {
      throw errors.conflict(
        'این دانش‌آموز به چند معلم متصل است؛ تغییر کد ملی به‌عنوان اطلاعات هویتی سراسری فقط توسط معلمی که حساب را ساخته انجام می‌شود.'
      );
    }
  }

  /**
   * Resolves the membership a teacher is allowed to manage. A global student
   * may belong to several teachers, so access is proven per enrollment rather
   * than from a single workspace id on the student row. Only an `active`
   * membership grants access: once a teacher removes the student, the row stays
   * for history but no longer authorizes reads or writes. The legacy columns on
   * the student row are honoured only for accounts that never had a membership
   * row at all, so a removed teacher cannot fall back to them.
   */
  private async studentMembership(
    userId: string,
    studentId: string
  ): Promise<{ student: Student; enrollment: StudentEnrollment | null }> {
    // A deactivated account keeps its membership row (`inactive`), so the same
    // teacher can turn it back on; only a removed membership ends management.
    return this.resolveStudentAccess(userId, studentId, ['active', 'inactive'], (workspaceId) =>
      this.access.requireManager(userId, workspaceId)
    );
  }

  /**
   * Read access for the photo and profile: every member of the workspace may
   * view a student under their access, including an assistant, while changes
   * stay with `studentMembership` (owner/teacher).
   */
  private async studentReadMembership(
    userId: string,
    studentId: string
  ): Promise<{ student: Student; enrollment: StudentEnrollment | null }> {
    // A deactivated account stays readable for the workspace (the student
    // cannot sign in, but the teacher still opens the profile to turn it back
    // on); only a removed membership loses the photo and the profile.
    return this.resolveStudentAccess(userId, studentId, ['active', 'inactive'], (workspaceId) =>
      this.access.requireMember(userId, workspaceId)
    );
  }

  private async resolveStudentAccess(
    userId: string,
    studentId: string,
    statuses: string[],
    allow: (workspaceId: string) => Promise<unknown>
  ): Promise<{ student: Student; enrollment: StudentEnrollment | null }> {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student) throw errors.notFound('دانش‌آموز پیدا نشد.');
    const enrollments = await this.enrollments.find({ where: { studentId } });
    for (const enrollment of enrollments) {
      if (!statuses.includes(enrollment.status)) continue;
      try {
        await allow(enrollment.workspaceId);
        return { student, enrollment };
      } catch (error) {
        /* not this teacher's workspace; try the next membership */
      }
    }
    if (!enrollments.length && student.workspaceId) {
      await allow(student.workspaceId);
      return { student, enrollment: null };
    }
    throw errors.forbidden('این دانش‌آموز عضو فضای کاری شما نیست.');
  }

  /**
   * Turns an account off without cutting the membership: the row stays as
   * `inactive`, so the same teacher can activate the student again, while every
   * read (list, photo, profile) still requires an `active` membership. The
   * global account is disabled only when no active membership is left, so a
   * student shared with another teacher keeps working there.
   */
  private async deactivateStudentAccount(student: Student, enrollment: StudentEnrollment | null) {
    if (enrollment) {
      await this.enrollments.update({ id: enrollment.id }, { status: 'inactive', updatedAt: new Date() });
    }
    const remaining = await this.enrollments.count({ where: { studentId: student.id, status: 'active' } });
    if (remaining > 0) return;
    await this.students.update({ id: student.id }, { status: 'inactive', updatedAt: new Date() });
    await this.revokeStudentSessions(student.id);
  }

  /**
   * Removes one membership. The global account and every exam, answer, grade
   * and game stay intact; the account is deactivated only when it has no other
   * active membership left.
   */
  private async deactivateMembership(student: Student, enrollment: StudentEnrollment | null) {
    if (enrollment) {
      await this.enrollments.update({ id: enrollment.id }, { status: 'removed', updatedAt: new Date() });
    }
    // The legacy single-workspace pointer is dropped together with the
    // membership it names: keeping it would let the old fallback re-open the
    // workspace the teacher just removed the student from.
    await clearLegacyWorkspaceLink(
      this.dataSource,
      student.id,
      enrollment ? enrollment.workspaceId : student.workspaceId
    );
    // The global account is deactivated only when no active membership remains
    // anywhere. A legacy account without an enrollment row may still be active
    // for another teacher, and removing it from one workspace must never close
    // every other teacher's access.
    const remaining = await this.enrollments.count({ where: { studentId: student.id, status: 'active' } });
    if (remaining > 0) return;
    await this.students.update({ id: student.id }, { status: 'inactive', updatedAt: new Date() });
    await this.revokeStudentSessions(student.id);
  }

  /** The only student shape the API returns: no hash, no salt, no plaintext. */
  private publicStudent(student: Student, enrollment?: StudentEnrollment, photo?: Pick<StudentPhoto, 'updatedAt'>) {
    return {
      id: student.id,
      workspaceId: enrollment ? enrollment.workspaceId : student.workspaceId,
      classId: enrollment ? enrollment.classId : student.classId,
      code: enrollment ? enrollment.localCode : student.code,
      username: student.username,
      fullName: student.fullName,
      status: student.status,
      // Only the mask leaves the server, exactly as docs/STUDENT-IDENTITY.md
      // promises: a shared student's national code is never handed to another
      // workspace's members, assistants included. Re-keying it stays a scoped,
      // audited action on the identity owner's side.
      nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
      hasNationalCode: !!student.nationalCodeHmac,
      enrollmentId: enrollment ? enrollment.id : null,
      // The photo itself is only ever read from the authenticated image route;
      // the list carries the flag and the version used for cache busting.
      hasPhoto: !!photo,
      photoUpdatedAt: photo ? photo.updatedAt : null,
      lastLoginAt: student.lastLoginAt,
      createdAt: student.createdAt,
      updatedAt: student.updatedAt
    };
  }

  private async uniqueCode(workspaceId: string): Promise<string> {
    for (let i = 0; i < 20; i += 1) {
      const code = `ST${Math.floor(100000 + Math.random() * 900000)}`;
      const exists = await this.students.findOne({ where: { workspaceId, code } });
      if (!exists) return code;
    }
    return `ST${Date.now().toString().slice(-8)}`;
  }
}
