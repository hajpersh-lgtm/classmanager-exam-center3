import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Length } from 'class-validator';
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
import { AuditService } from '../audit/audit.service';
import { WorkspaceAccess } from './access.service';
import { hashSecret } from '../auth/password';
import { assertPassword, assertUsername } from '../auth/student-account';
import {
  assertNationalCode,
  decryptNationalCode,
  encryptNationalCode,
  lastFour,
  maskNationalCode,
  nationalCodeHmac
} from '../auth/national-code';
import { shared } from '../../shared/engine';
import {
  MAX_STUDENT_PHOTO_BYTES,
  STUDENT_PHOTO_PROMPT,
  parseStudentPhoto,
  parseVariant
} from './student-photo';
import { randomUUID } from 'node:crypto';

/** One CSV cell: quoted when needed, never a formula. */
function csvCell(value: unknown): string {
  let text = String(value == null ? '' : value);
  // A leading =, +, - or @ is executed by a spreadsheet: neutralize it.
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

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
  @IsString() @Length(1, 160) name: string;
  @IsOptional() @IsString() subject?: string;
  @IsOptional() @IsString() grade?: string;
}

class StudentDto {
  @IsString() @Length(1, 160) fullName: string;
  @IsOptional() @IsString() code?: string;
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

@Controller()
@UseGuards(SessionGuard)
export class WorkspacesController {
  constructor(
    private readonly access: WorkspaceAccess,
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
    @InjectRepository(User) private readonly users: Repository<User>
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
    const [classes, students, questions, exams, assignments, attempts, publishedExams, pendingGrading] = await Promise.all([
      this.classes.count({ where: { workspaceId: id } }),
      this.enrollments.count({ where: { workspaceId: id, status: 'active' } }),
      this.questions.count({ where: { workspaceId: id } }),
      this.exams.count({ where: { workspaceId: id } }),
      this.assignments.count({ where: { workspaceId: id } }),
      this.attempts.count({ where: { workspaceId: id } }),
      this.exams.count({ where: { workspaceId: id, status: 'published' } }),
      this.grading.count({ where: { workspaceId: id, status: 'pending_manual' } })
    ]);

    const examRows = await this.exams.find({ where: { workspaceId: id }, order: { updatedAt: 'DESC' }, take: 5 });
    const recentExams = await Promise.all(
      examRows.map(async (exam) => {
        const [questionCount, attemptCount] = await Promise.all([
          this.examQuestions.count({ where: { examId: exam.id } }),
          this.attempts.count({ where: { examId: exam.id } })
        ]);
        return {
          id: exam.id,
          title: exam.title,
          subject: exam.subject,
          grade: exam.grade,
          status: exam.status,
          questionCount,
          attemptCount,
          updatedAt: exam.updatedAt
        };
      })
    );

    const submitted = await this.attempts.find({
      where: { workspaceId: id, submittedAt: Not(IsNull()) },
      order: { submittedAt: 'DESC' },
      take: 5
    });
    const recentSubmissions: any[] = [];
    for (const attempt of submitted) {
      const [student, exam, record] = await Promise.all([
        this.students.findOne({ where: { id: attempt.studentId } }),
        this.exams.findOne({ where: { id: attempt.examId } }),
        this.grading.findOne({ where: { attemptId: attempt.id } })
      ]);
      recentSubmissions.push({
        attemptId: attempt.id,
        studentName: student?.fullName || '',
        examTitle: exam?.title || '',
        submittedAt: attempt.submittedAt,
        pendingManual: record?.status === 'pending_manual',
        score: record ? Number(record.total) : null,
        total: record ? Number(record.maxScore) : null
      });
    }

    return {
      counts: { classes, students, questions, exams, assignments, attempts, publishedExams, pendingGrading },
      recentExams,
      recentSubmissions
    };
  }

  // ------------------------------------------------------------- memberships

  @Get('workspaces/:id/members')
  async listMembers(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    const rows = await this.memberships.find({ where: { workspaceId: id, status: 'active' } });
    const users = rows.length ? await this.users.findByIds(rows.map((r) => r.userId)) : [];
    return rows.map((row) => {
      const user = users.find((u) => u.id === row.userId);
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

  @Get('workspaces/:id/classes')
  async listClasses(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.access.requireMember(teacherOnly(principal), id);
    return this.classes.find({ where: { workspaceId: id }, order: { createdAt: 'ASC' } });
  }

  @Post('workspaces/:id/classes')
  async createClass(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: ClassDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    const row = await this.classes.save({
      workspaceId: id,
      name: dto.name.trim(),
      subject: dto.subject || '',
      grade: dto.grade || '',
      status: 'active'
    });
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
    await this.classes.update({ id: classId }, { status: 'archived', updatedAt: new Date() });
    return { ok: true };
  }

  // ---------------------------------------------------------------- students

  @Get('workspaces/:id/students')
  async listStudents(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query('classId') classId?: string) {
    await this.access.requireMember(teacherOnly(principal), id);
    const where: any = { workspaceId: id, status: 'active' };
    if (classId) where.classId = classId;
    const enrollments = await this.enrollments.find({ where, order: { createdAt: 'ASC' } });
    if (!enrollments.length) return [];
    const students = await this.students.findByIds(Array.from(new Set(enrollments.map((row) => row.studentId))));
    const byId = new Map(students.map((row) => [row.id, row]));
    // One extra query tells the list which students already have a picture,
    // instead of a request per row.
    const photos = await this.photos.find({ where: { studentId: In(Array.from(byId.keys())) } });
    const withPhoto = new Set(photos.map((row) => row.studentId));
    return enrollments
      .map((enrollment) => {
        const student = byId.get(enrollment.studentId);
        return student ? { ...this.publicStudent(student, enrollment), hasPhoto: withPhoto.has(student.id) } : null;
      })
      .filter(Boolean)
      .sort((a: any, b: any) => String(a.fullName).localeCompare(String(b.fullName), 'fa'));
  }

  @Post('workspaces/:id/students')
  async createStudent(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: StudentDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    // A student always belongs to a class: without one there is nowhere to put
    // their assignments, reports and photo. The rule is enforced here, so a
    // request that skips the form is rejected just the same.
    if (!dto.classId) throw errors.validation('انتخاب کلاس برای ثبت دانش‌آموز الزامی است.');
    await this.assertClass(id, dto.classId);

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
      const existing = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
      // Never auto-attach an existing person to a teacher who merely typed
      // their national code; that requires the student's own invite flow.
      if (existing) throw errors.conflict('ثبت این دانش‌آموز ممکن نیست.');
    }

    const code = (dto.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
    const existingCode = await this.enrollments.findOne({ where: { workspaceId: id, localCode: code } });
    if (existingCode) throw errors.conflict('این کد دانش‌آموزی قبلاً در این فضای کاری ثبت شده است.');

    const student = await this.dataSource.transaction(async (tx) => {
      const saved = await tx.save(Student, {
        workspaceId: id,
        classId: dto.classId,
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
        classId: dto.classId,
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
    if (dto.classId) await this.assertClass(workspaceId, dto.classId);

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
        await this.deactivateMembership(row, enrollment);
        return this.publicStudent(await this.students.findOneOrFail({ where: { id: studentId } }), enrollment || undefined);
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
      throw errors.forbidden(
        'این دانش‌آموز به چند معلم متصل است؛ تغییر رمز فقط توسط معلم سازندهٔ حساب یا خود دانش‌آموز انجام می‌شود.'
      );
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

  /**
   * The student list as a file, honouring the same class filter as the list
   * screen. It never contains a password, a hash or another teacher's students:
   * every row is read through this workspace's own enrollment, and the national
   * code appears only as its last four digits.
   */
  @Get('workspaces/:id/students/export')
  async exportStudents(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query('classId') classId?: string,
    @Query('format') format?: string
  ) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    const where: any = { workspaceId: id, status: 'active' };
    if (classId) where.classId = classId;
    const enrollments = await this.enrollments.find({ where, order: { createdAt: 'ASC' } });
    const students = enrollments.length
      ? await this.students.findByIds(Array.from(new Set(enrollments.map((row) => row.studentId))))
      : [];
    const byId = new Map(students.map((row) => [row.id, row]));
    const classes = await this.classes.find({ where: { workspaceId: id } });
    const classById = new Map(classes.map((row) => [row.id, row.name]));
    const rows = enrollments
      .map((enrollment) => {
        const student = byId.get(enrollment.studentId);
        if (!student) return null;
        return {
          code: enrollment.localCode || student.code || '',
          fullName: student.fullName,
          className: enrollment.classId ? classById.get(enrollment.classId) || '' : '',
          nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
          status: enrollment.status === 'active' ? 'فعال' : 'غیرفعال',
          username: student.username || '',
          lastLoginAt: student.lastLoginAt ? new Date(student.lastLoginAt).toISOString() : ''
        };
      })
      .filter(Boolean)
      .sort((a: any, b: any) => String(a.fullName).localeCompare(String(b.fullName), 'fa'));

    const asJson = String(format || '').toLowerCase() === 'json';
    await this.audit.record({
      workspaceId: id,
      actorUserId: userId,
      action: 'students.exported',
      entity: 'student',
      metadata: { count: rows.length, classId: classId || null, format: asJson ? 'json' : 'csv' }
    });
    if (asJson) return { count: rows.length, students: rows };
    const header = ['کد دانش‌آموزی', 'نام و نام خانوادگی', 'کلاس', 'کد ملی (چهار رقم آخر)', 'وضعیت', 'نام کاربری', 'آخرین ورود'];
    const lines = [header.join(',')].concat(
      rows.map((row: any) =>
        [row.code, row.fullName, row.className, row.nationalCodeMasked, row.status, row.username, row.lastLoginAt]
          .map(csvCell)
          .join(',')
      )
    );
    return {
      count: rows.length,
      filename: 'students-' + new Date().toISOString().slice(0, 10) + '.csv',
      contentType: 'text/csv; charset=utf-8',
      // The BOM keeps Persian column headers readable in Excel.
      content: '\ufeff' + lines.join('\r\n')
    };
  }

  // ------------------------------------------------------- student photos

  /** The prompt and whether a picture exists; the picture itself is separate. */
  @Get('students/:studentId/photo/meta')
  async studentPhotoMeta(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string) {
    await this.studentAccess(teacherOnly(principal), studentId);
    const rows = await this.photos.find({ where: { studentId } });
    const original = rows.find((row) => row.variant === 'original') || null;
    const standard = rows.find((row) => row.variant === 'standard') || null;
    const newest = standard || original;
    return {
      hasPhoto: rows.length > 0,
      hasOriginal: !!original,
      hasStandard: !!standard,
      updatedAt: newest ? newest.updatedAt : null,
      maxBytes: MAX_STUDENT_PHOTO_BYTES,
      prompt: STUDENT_PHOTO_PROMPT
    };
  }

  /**
   * The picture bytes. Access is proven per enrollment, so a teacher who does
   * not teach this student is refused; there is no public URL at all.
   */
  @Get('students/:studentId/photo')
  async readStudentPhoto(
    @CurrentPrincipal() principal: Principal,
    @Param('studentId') studentId: string,
    @Query('variant') variant: string | undefined,
    @Res() res: Response
  ) {
    await this.studentAccess(teacherOnly(principal), studentId);
    const wanted = parseVariant(variant);
    const rows = await this.photos.find({ where: { studentId } });
    const row =
      rows.find((item) => item.variant === wanted) ||
      rows.find((item) => item.variant === 'standard') ||
      rows.find((item) => item.variant === 'original');
    if (!row) throw errors.notFound('عکسی برای این دانش‌آموز ثبت نشده است.');
    res.setHeader('Content-Type', row.contentType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.status(200).send(row.content);
  }

  @Put('students/:studentId/photo')
  async saveStudentPhoto(
    @CurrentPrincipal() principal: Principal,
    @Param('studentId') studentId: string,
    @Body() body: any
  ) {
    const userId = teacherOnly(principal);
    const { student, enrollment } = await this.studentAccess(userId, studentId);
    const variant = parseVariant(body?.variant);
    let parsed: { contentType: string; buffer: Buffer };
    try {
      parsed = parseStudentPhoto(body);
    } catch (error: any) {
      const reason = error?.message;
      if (reason === 'UNSUPPORTED_TYPE') throw errors.validation('فرمت تصویر پشتیبانی نمی‌شود؛ JPG، PNG یا WebP بفرستید.');
      if (reason === 'TOO_LARGE') throw errors.validation('حجم تصویر بیش از حد مجاز است (حداکثر ۲ مگابایت).');
      throw errors.validation('فایل تصویر معتبر نیست.');
    }
    await this.photos.save({
      studentId,
      variant,
      contentType: parsed.contentType,
      sizeBytes: parsed.buffer.length,
      content: parsed.buffer,
      uploadedBy: userId,
      updatedAt: new Date()
    } as any);
    await this.audit.record({
      workspaceId: enrollment ? enrollment.workspaceId : student.workspaceId || undefined,
      actorUserId: userId,
      action: 'student.photo.saved',
      entity: 'student',
      entityId: studentId,
      metadata: { variant, sizeBytes: parsed.buffer.length, contentType: parsed.contentType }
    });
    return { ok: true, variant, sizeBytes: parsed.buffer.length };
  }

  @Delete('students/:studentId/photo')
  async deleteStudentPhoto(
    @CurrentPrincipal() principal: Principal,
    @Param('studentId') studentId: string,
    @Query('variant') variant?: string
  ) {
    const userId = teacherOnly(principal);
    const { student, enrollment } = await this.studentAccess(userId, studentId);
    if (variant) await this.photos.delete({ studentId, variant: parseVariant(variant) });
    else await this.photos.delete({ studentId });
    await this.audit.record({
      workspaceId: enrollment ? enrollment.workspaceId : student.workspaceId || undefined,
      actorUserId: userId,
      action: 'student.photo.deleted',
      entity: 'student',
      entityId: studentId,
      metadata: { variant: variant ? parseVariant(variant) : 'all' }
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
      // Every imported student gets a global identity keyed by national code;
      // the legacy teacher-chosen username path is never used for new rows.
      let password: string;
      let nationalCode: string;
      let hmac: string;
      try {
        password = assertPassword(row.password);
        nationalCode = assertNationalCode(row.nationalCode);
        hmac = nationalCodeHmac(nationalCode);
        if (await this.students.findOne({ where: { nationalCodeHmac: hmac } })) {
          issues.push({ row: index + 1, message: 'این کد ملی قبلاً برای دانش‌آموزی ثبت شده است.' });
          continue;
        }
      } catch (err: any) {
        issues.push({ row: index + 1, message: err?.message || 'کد ملی یا رمز عبور معتبر نیست.' });
        continue;
      }
      // A class is mandatory: a row may name its own, otherwise the import's
      // default class applies. A row without either is refused, not saved
      // without a class.
      const rowClassId = String(row.classId || body?.classId || '').trim();
      if (!rowClassId) {
        issues.push({ row: index + 1, message: 'کلاس دانش‌آموز مشخص نشده است.' });
        continue;
      }
      try {
        await this.assertClass(id, rowClassId);
      } catch {
        issues.push({ row: index + 1, message: 'کلاس معتبر نیست.' });
        continue;
      }
      const code = String(row.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
      const exists = await this.enrollments.findOne({ where: { workspaceId: id, localCode: code } });
      if (exists) {
        issues.push({ row: index + 1, message: 'کد دانش‌آموزی تکراری است.' });
        continue;
      }
      const student = await this.dataSource.transaction(async (tx) => {
        const saved = await tx.save(Student, {
          workspaceId: id,
          classId: rowClassId,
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
          classId: rowClassId,
          localCode: code,
          status: 'active',
          approvedAt: new Date()
        });
        return saved;
      });
      // The import summary never echoes the raw national code; the workspace
      // student list is the authorized read surface for it.
      const { nationalCode: _omitted, ...summary } = this.publicStudent(student);
      created.push(summary);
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

  private async assertClass(workspaceId: string, classId: string) {
    const row = await this.classes.findOne({ where: { id: classId, workspaceId } });
    if (!row) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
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
   * than from a single workspace id on the student row.
   */
  /**
   * Read-level access to a global student: any member of a workspace the
   * student is actively enrolled in. The photo endpoints use this, so a picture
   * is only ever reachable from the student's own teachers.
   */
  private async studentAccess(userId: string, studentId: string) {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student) throw errors.notFound('دانش‌آموز پیدا نشد.');
    const enrollments = await this.enrollments.find({ where: { studentId, status: 'active' } });
    for (const enrollment of enrollments) {
      try {
        await this.access.requireMember(userId, enrollment.workspaceId);
        return { student, enrollment };
      } catch (error) {
        /* not a member of this workspace; try the next enrollment */
      }
    }
    if (student.workspaceId) {
      await this.access.requireMember(userId, student.workspaceId);
      return { student, enrollment: null };
    }
    throw errors.forbidden('این دانش‌آموز عضو فضای کاری شما نیست.');
  }

  private async studentMembership(
    userId: string,
    studentId: string
  ): Promise<{ student: Student; enrollment: StudentEnrollment | null }> {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student) throw errors.notFound('دانش‌آموز پیدا نشد.');
    const enrollments = await this.enrollments.find({ where: { studentId } });
    for (const enrollment of enrollments) {
      try {
        await this.access.requireManager(userId, enrollment.workspaceId);
        return { student, enrollment };
      } catch (error) {
        /* not this teacher's workspace; try the next membership */
      }
    }
    if (student.workspaceId) {
      await this.access.requireManager(userId, student.workspaceId);
      return { student, enrollment: null };
    }
    throw errors.forbidden('این دانش‌آموز عضو فضای کاری شما نیست.');
  }

  /**
   * Removes one membership. The global account and every exam, answer, grade
   * and game stay intact; the account is deactivated only when it has no other
   * active membership left.
   */
  private async deactivateMembership(student: Student, enrollment: StudentEnrollment | null) {
    if (enrollment) {
      await this.enrollments.update({ id: enrollment.id }, { status: 'removed', updatedAt: new Date() });
      const remaining = await this.enrollments.count({ where: { studentId: student.id, status: 'active' } });
      if (remaining > 0) return;
    }
    await this.students.update({ id: student.id }, { status: 'inactive', updatedAt: new Date() });
    await this.revokeStudentSessions(student.id);
  }

  /** The only student shape the API returns: no hash, no salt, no plaintext. */
  private publicStudent(student: Student, enrollment?: StudentEnrollment) {
    return {
      id: student.id,
      workspaceId: enrollment ? enrollment.workspaceId : student.workspaceId,
      classId: enrollment ? enrollment.classId : student.classId,
      code: enrollment ? enrollment.localCode : student.code,
      username: student.username,
      fullName: student.fullName,
      status: student.status,
      // A teacher who is a member of the workspace may read the full code of
      // the students under their access; the masked value stays for compact
      // lists and every other surface.
      nationalCode: decryptNationalCode(student.nationalCodeEnc),
      nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
      hasNationalCode: !!student.nationalCodeHmac,
      enrollmentId: enrollment ? enrollment.id : null,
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
