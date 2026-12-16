import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ClassRoom, Student, StudentEnrollment, StudentInvite, Workspace } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { randomToken } from '../auth/password';
import { clearLegacyWorkspaceLink } from '../auth/student-identity';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش مخصوص معلمان است.');
  return principal.userId;
}

function studentId(principal: Principal): string {
  if (principal.kind !== 'student') throw errors.forbidden('این بخش مخصوص دانش‌آموزان است.');
  return principal.studentId;
}

/**
 * A student never joins a workspace without a class. A chosen class must belong
 * to the workspace; without one, the single active class is inferred and a
 * workspace with several classes asks the teacher to choose explicitly.
 */
async function resolveEnrollmentClass(
  classes: Repository<ClassRoom>,
  workspaceId: string,
  classId?: string | null
): Promise<string> {
  if (classId) {
    const room = await classes.findOne({ where: { id: classId, workspaceId } });
    if (!room) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
    return room.id;
  }
  const active = await classes.find({ where: { workspaceId, status: 'active' }, order: { createdAt: 'ASC' } });
  if (active.length === 1) return active[0].id;
  if (!active.length) throw errors.validation('ابتدا یک کلاس بسازید؛ عضویت دانش‌آموز بدون کلاس ممکن نیست.');
  throw errors.validation('انتخاب کلاس الزامی است.');
}

/**
 * Multi-teacher membership.
 *
 * A teacher issues an expiring invitation code for a class. The student signs in
 * with their own account and redeems it; knowing a national code alone can never
 * attach an account to a teacher. The response never confirms whether a person
 * already exists in the system.
 */
@Controller()
@UseGuards(SessionGuard)
export class EnrollmentsController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentEnrollment) private readonly enrollments: Repository<StudentEnrollment>,
    @InjectRepository(StudentInvite) private readonly invites: Repository<StudentInvite>
  ) {}

  // ------------------------------------------------------------- teachers

  @Post('workspaces/:workspaceId/invites')
  async createInvite(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any
  ) {
    const userId = teacherId(principal);
    await this.access.requireManager(userId, workspaceId);
    // Every membership lands in a class, so the invite carries one too: the
    // chosen class, or the only active class of the workspace.
    const classId = await resolveEnrollmentClass(this.classes, workspaceId, String(body?.classId || '').trim() || null);
    const hours = Math.min(Math.max(Number(body?.expiresInHours) || 72, 1), 24 * 30);
    const maxUses = Math.min(Math.max(Number(body?.maxUses) || 1, 1), 500);
    const invite = await this.invites.save({
      workspaceId,
      classId,
      code: `XD-${randomToken(4).toUpperCase()}`,
      createdBy: userId,
      expiresAt: new Date(Date.now() + hours * 60 * 60 * 1000),
      maxUses,
      usedCount: 0,
      status: 'active'
    });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'enrollment.invite.created',
      entity: 'student_invite',
      entityId: invite.id,
      metadata: { classId, maxUses }
    });
    return {
      id: invite.id,
      code: invite.code,
      classId: invite.classId,
      expiresAt: invite.expiresAt,
      maxUses: invite.maxUses,
      usedCount: invite.usedCount
    };
  }

  @Get('workspaces/:workspaceId/invites')
  async listInvites(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireManager(teacherId(principal), workspaceId);
    const rows = await this.invites.find({ where: { workspaceId, status: 'active' }, order: { createdAt: 'DESC' }, take: 100 });
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      classId: row.classId,
      expiresAt: row.expiresAt,
      maxUses: row.maxUses,
      usedCount: row.usedCount,
      expired: row.expiresAt.getTime() <= Date.now()
    }));
  }

  @Post('workspaces/:workspaceId/invites/:inviteId/revoke')
  async revokeInvite(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('inviteId') inviteId: string
  ) {
    const userId = teacherId(principal);
    await this.access.requireManager(userId, workspaceId);
    const invite = await this.invites.findOne({ where: { id: inviteId, workspaceId } });
    if (!invite) throw errors.notFound('کد دعوت پیدا نشد.');
    await this.invites.update({ id: inviteId }, { status: 'revoked' });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'enrollment.invite.revoked',
      entity: 'student_invite',
      entityId: inviteId
    });
    return { ok: true };
  }

  /** Pending join requests and active memberships for the teacher to review. */
  @Get('workspaces/:workspaceId/enrollments')
  async listEnrollments(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query('status') status?: string
  ) {
    await this.access.requireManager(teacherId(principal), workspaceId);
    const where: any = { workspaceId };
    if (status && ['active', 'pending', 'rejected', 'inactive', 'removed'].includes(status)) where.status = status;
    const rows = await this.enrollments.find({ where, order: { createdAt: 'DESC' }, take: 500 });
    if (!rows.length) return [];
    const students = await this.students.findByIds(Array.from(new Set(rows.map((row) => row.studentId))));
    const byId = new Map(students.map((row) => [row.id, row]));
    return rows.map((row) => {
      const student = byId.get(row.studentId);
      return {
        id: row.id,
        studentId: row.studentId,
        fullName: student ? student.fullName : '',
        nationalCodeMasked: student && student.nationalCodeLast4 ? `***${student.nationalCodeLast4}` : '',
        classId: row.classId,
        localCode: row.localCode,
        status: row.status,
        requestedAt: row.requestedAt,
        approvedAt: row.approvedAt,
        createdAt: row.createdAt
      };
    });
  }

  @Post('workspaces/:workspaceId/enrollments/:enrollmentId/approve')
  async approveEnrollment(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('enrollmentId') enrollmentId: string,
    @Body() body: any
  ) {
    const userId = teacherId(principal);
    await this.access.requireManager(userId, workspaceId);
    const enrollment = await this.enrollments.findOne({ where: { id: enrollmentId, workspaceId } });
    if (!enrollment) throw errors.notFound('درخواست عضویت پیدا نشد.');
    // Mirrors the admin twin: only a pending request can be approved, so a
    // rejected, removed or already-active membership is never re-activated.
    if (enrollment.status !== 'pending') throw errors.conflict('فقط درخواست عضویت در انتظار قابل تأیید است.');
    // An administrative suspension is platform-wide; approving a membership
    // must not silently undo it (only a platform admin may lift it).
    const student = await this.students.findOne({ where: { id: enrollment.studentId } });
    if (student?.suspendedAt) {
      throw errors.conflict('حساب این دانش‌آموز توسط مدیر کل معلق شده است؛ فعال‌سازی آن فقط توسط مدیر کل انجام می‌شود.');
    }
    // Approval is the moment the membership becomes real, so the class rule is
    // enforced here as well: a request made before the class rule existed still
    // cannot activate an unassigned student.
    const classId = await resolveEnrollmentClass(
      this.classes,
      workspaceId,
      String(body?.classId || '').trim() || enrollment.classId || null
    );
    await this.enrollments.update(
      { id: enrollmentId },
      { status: 'active', classId, approvedAt: new Date(), updatedAt: new Date() }
    );
    // The student may have been deactivated after losing every membership.
    await this.students.update({ id: enrollment.studentId }, { status: 'active', updatedAt: new Date() });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'enrollment.approved',
      entity: 'student_enrollment',
      entityId: enrollmentId,
      metadata: { classId }
    });
    return { ok: true, status: 'active', classId };
  }

  /**
   * Declines a pending join request. Unlike `remove`, the student sees a
   * «ردشده» answer and may send a new request with a fresh invitation code.
   */
  @Post('workspaces/:workspaceId/enrollments/:enrollmentId/reject')
  async rejectEnrollment(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('enrollmentId') enrollmentId: string
  ) {
    const userId = teacherId(principal);
    await this.access.requireManager(userId, workspaceId);
    const enrollment = await this.enrollments.findOne({ where: { id: enrollmentId, workspaceId } });
    if (!enrollment) throw errors.notFound('درخواست عضویت پیدا نشد.');
    if (enrollment.status === 'active') throw errors.conflict('عضویت فعال را نمی‌توان رد کرد؛ از حذف عضو استفاده کنید.');
    await this.enrollments.update({ id: enrollmentId }, { status: 'rejected', updatedAt: new Date() });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'enrollment.rejected',
      entity: 'student_enrollment',
      entityId: enrollmentId
    });
    return { ok: true, status: 'rejected' };
  }

  @Post('workspaces/:workspaceId/enrollments/:enrollmentId/remove')
  async removeEnrollment(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('enrollmentId') enrollmentId: string
  ) {
    const userId = teacherId(principal);
    await this.access.requireManager(userId, workspaceId);
    const enrollment = await this.enrollments.findOne({ where: { id: enrollmentId, workspaceId } });
    if (!enrollment) throw errors.notFound('عضویت پیدا نشد.');
    await this.enrollments.update({ id: enrollmentId }, { status: 'removed', updatedAt: new Date() });
    // A removed membership also loses the legacy single-workspace pointer when
    // that is the workspace it named, so the old fallback cannot re-open it.
    await clearLegacyWorkspaceLink(this.dataSource, enrollment.studentId, workspaceId);
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'enrollment.removed',
      entity: 'student_enrollment',
      entityId: enrollmentId
    });
    return { ok: true, status: 'removed' };
  }

  // -------------------------------------------------------------- students

  /** Redeem an invitation code with the student's own signed-in account. */
  @Post('student/enrollments/redeem')
  async redeem(@CurrentPrincipal() principal: Principal, @Body() body: any) {
    const studentIdValue = studentId(principal);
    const code = String(body?.code || '').trim().toUpperCase();
    const neutral = { ok: true, status: 'pending', message: 'درخواست عضویت شما ثبت شد و پس از تأیید معلم فعال می‌شود.' };
    if (!code) throw errors.validation('کد دعوت را وارد کنید.');

    const invite = await this.invites.findOne({ where: { code } });
    if (!invite || invite.status !== 'active') throw errors.validation('کد دعوت معتبر نیست.');
    if (invite.expiresAt.getTime() <= Date.now()) throw errors.validation('کد دعوت منقضی شده است.');
    if (invite.usedCount >= invite.maxUses) throw errors.validation('ظرفیت این کد دعوت تکمیل شده است.');

    const workspace = await this.workspaces.findOne({ where: { id: invite.workspaceId } });
    if (!workspace || workspace.status !== 'active') throw errors.validation('کد دعوت معتبر نیست.');

    const existing = await this.enrollments.findOne({
      where: { studentId: studentIdValue, workspaceId: invite.workspaceId }
    });
    if (existing && existing.status === 'active') return { ok: true, status: 'active', message: 'شما از قبل عضو این فضای کاری هستید.' };
    if (existing && existing.status === 'pending') return neutral;

    await this.dataSource.transaction(async (tx) => {
      if (existing) {
        await tx.update(
          StudentEnrollment,
          { id: existing.id },
          { status: 'pending', classId: invite.classId, requestedAt: new Date(), updatedAt: new Date() }
        );
      } else {
        await tx.save(StudentEnrollment, {
          studentId: studentIdValue,
          workspaceId: invite.workspaceId,
          classId: invite.classId,
          localCode: null,
          status: 'pending',
          requestedAt: new Date()
        });
      }
      await tx.increment(StudentInvite, { id: invite.id }, 'usedCount', 1);
    });
    await this.audit.record({
      workspaceId: invite.workspaceId,
      actorStudentId: studentIdValue,
      action: 'enrollment.requested',
      entity: 'student_enrollment'
    });
    return neutral;
  }
}
