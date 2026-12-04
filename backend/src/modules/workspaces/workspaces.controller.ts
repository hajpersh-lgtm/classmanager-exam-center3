import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import {
  ClassRoom,
  Exam,
  ExamAttempt,
  ExamAssignment,
  Question,
  Student,
  StudentCredential,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { WorkspaceAccess } from './access.service';
import { hashSecret, pinValue } from '../auth/password';

class WorkspaceDto {
  @IsString() @Length(2, 160) name: string;
}

class ClassDto {
  @IsString() @Length(1, 160) name: string;
  @IsOptional() @IsString() subject?: string;
  @IsOptional() @IsString() grade?: string;
}

class StudentDto {
  @IsString() @Length(1, 160) fullName: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsUUID() classId?: string;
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
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(WorkspaceMembership) private readonly memberships: Repository<WorkspaceMembership>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentCredential) private readonly credentials: Repository<StudentCredential>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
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

  @Patch('workspaces/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: WorkspaceDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    await this.workspaces.update({ id }, { name: dto.name, updatedAt: new Date() });
    return this.access.requireMember(userId, id).then((ctx) => ({ ...ctx.workspace, role: ctx.role }));
  }

  @Get('workspaces/:id/overview')
  async overview(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    const [classes, students, questions, exams, assignments, attempts] = await Promise.all([
      this.classes.count({ where: { workspaceId: id } }),
      this.students.count({ where: { workspaceId: id } }),
      this.questions.count({ where: { workspaceId: id } }),
      this.exams.count({ where: { workspaceId: id } }),
      this.assignments.count({ where: { workspaceId: id } }),
      this.attempts.count({ where: { workspaceId: id } })
    ]);
    return { classes, students, questions, exams, assignments, attempts };
  }

  // ------------------------------------------------------------- memberships

  @Get('workspaces/:id/members')
  async listMembers(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = teacherOnly(principal);
    await this.access.requireMember(userId, id);
    const rows = await this.memberships.find({ where: { workspaceId: id } });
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
    if (existing) throw errors.conflict('این کاربر عضو فضای کاری است.');
    const row = await this.memberships.save({
      workspaceId: id,
      userId: user.id,
      role: ['owner', 'teacher', 'assistant'].includes(dto.role || '') ? dto.role! : 'teacher',
      status: 'active'
    });
    await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'membership.added', entity: 'user', entityId: user.id });
    return { id: row.id, userId: user.id, role: row.role, status: row.status, name: user.name, email: user.email };
  }

  @Delete('workspaces/:id/members/:membershipId')
  async removeMember(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Param('membershipId') membershipId: string) {
    const userId = teacherOnly(principal);
    const ctx = await this.access.requireManager(userId, id);
    if (ctx.workspace.ownerUserId === userId && ctx.role !== 'owner') throw errors.forbidden();
    const row = await this.memberships.findOne({ where: { id: membershipId, workspaceId: id } });
    if (!row) throw errors.notFound();
    if (row.role === 'owner') throw errors.conflict('مالک فضای کاری قابل حذف نیست.');
    await this.memberships.update({ id: membershipId }, { status: 'removed', updatedAt: new Date() });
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
    const where: any = { workspaceId: id };
    if (classId) where.classId = classId;
    return this.students.find({ where, order: { fullName: 'ASC' } });
  }

  @Post('workspaces/:id/students')
  async createStudent(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: StudentDto) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    if (dto.classId) await this.assertClass(id, dto.classId);

    const code = (dto.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
    const existing = await this.students.findOne({ where: { workspaceId: id, code } });
    if (existing) throw errors.conflict('این کد دانش‌آموزی قبلاً در این فضای کاری ثبت شده است.');
    const pin = pinValue();
    const student = await this.students.save({
      workspaceId: id,
      classId: dto.classId || null,
      code,
      fullName: dto.fullName.trim(),
      status: 'active'
    });
    await this.credentials.save({ studentId: student.id, pinHash: hashSecret(pin), pinSalt: 'scrypt', mustChange: true });
    await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'student.created', entity: 'student', entityId: student.id });
    return { ...student, pin };
  }

  @Patch('students/:studentId')
  async updateStudent(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string, @Body() dto: StudentDto) {
    const row = await this.students.findOne({ where: { id: studentId } });
    if (!row) throw errors.notFound('دانش‌آموز پیدا نشد.');
    await this.access.requireManager(teacherOnly(principal), row.workspaceId);
    if (dto.classId) await this.assertClass(row.workspaceId, dto.classId);
    await this.students.update(
      { id: studentId },
      { fullName: dto.fullName, classId: dto.classId === undefined ? row.classId : dto.classId, updatedAt: new Date() }
    );
    return this.students.findOne({ where: { id: studentId } });
  }

  @Delete('students/:studentId')
  async deleteStudent(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string) {
    const row = await this.students.findOne({ where: { id: studentId } });
    if (!row) throw errors.notFound('دانش‌آموز پیدا نشد.');
    await this.access.requireManager(teacherOnly(principal), row.workspaceId);
    await this.students.update({ id: studentId }, { status: 'inactive', updatedAt: new Date() });
    return { ok: true };
  }

  @Post('students/:studentId/credentials/reset')
  async resetCredential(@CurrentPrincipal() principal: Principal, @Param('studentId') studentId: string) {
    const row = await this.students.findOne({ where: { id: studentId } });
    if (!row) throw errors.notFound('دانش‌آموز پیدا نشد.');
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, row.workspaceId);
    const pin = pinValue();
    await this.credentials.save({ studentId, pinHash: hashSecret(pin), pinSalt: 'scrypt', mustChange: true, updatedAt: new Date() });
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: 'student.credential.reset',
      entity: 'student',
      entityId: studentId
    });
    return { ok: true, pin };
  }

  @Post('workspaces/:id/students/import')
  async importStudents(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const userId = teacherOnly(principal);
    await this.access.requireManager(userId, id);
    const rows: any[] = Array.isArray(body?.students) ? body.students : [];
    if (!rows.length) throw errors.validation('فهرست دانش‌آموزان خالی است.');
    if (rows.length > 500) throw errors.validation('حداکثر ۵۰۰ دانش‌آموز در هر بار وارد کردن.');
    const created: any[] = [];
    for (const row of rows) {
      const fullName = String(row.fullName || row.name || '').trim();
      if (!fullName) continue;
      const code = String(row.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
      const exists = await this.students.findOne({ where: { workspaceId: id, code } });
      if (exists) continue;
      const pin = pinValue();
      const student = await this.students.save({
        workspaceId: id,
        classId: row.classId || null,
        code,
        fullName,
        status: 'active'
      });
      await this.credentials.save({ studentId: student.id, pinHash: hashSecret(pin), pinSalt: 'scrypt', mustChange: true });
      created.push({ ...student, pin });
    }
    await this.audit.record({
      workspaceId: id,
      actorUserId: userId,
      action: 'students.imported',
      entity: 'student',
      metadata: { count: created.length }
    });
    return { created: created.length, students: created };
  }

  private async assertClass(workspaceId: string, classId: string) {
    const row = await this.classes.findOne({ where: { id: classId, workspaceId } });
    if (!row) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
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
