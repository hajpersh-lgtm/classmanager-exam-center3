import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import {
  ClassRoom,
  Question,
  QuestionReport,
  RefreshSession,
  Student,
  StudentEnrollment,
  TeacherRegistrationRequest,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { hashSecret } from '../auth/password';
import { publicUser } from '../auth/public-user';
import { maskNationalCode, nationalCodeHmac, normalizeNationalCode } from '../auth/national-code';
import {
  PERMISSION_LABELS,
  Permission,
  SUPER_ADMIN_ROLE,
  permissionsForRole,
  roleForUser,
  roleHasPermission
} from './permissions';
import { secretsMatch } from './secrets';

export interface BootstrapInput {
  email: string;
  password: string;
  name?: string;
}

interface Meta {
  ip?: string;
  userAgent?: string;
}

/**
 * Server-side owner of the platform-admin role. Every administrative route
 * resolves the caller's role from the database through this service; hiding a
 * button in the browser is never treated as access control.
 */
@Injectable()
export class PlatformAdminService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(TeacherRegistrationRequest) private readonly requests: Repository<TeacherRegistrationRequest>,
    @InjectRepository(RefreshSession) private readonly sessions: Repository<RefreshSession>,
    private readonly audit: AuditService
  ) {}

  /** The role without throwing; used where an admin may optionally override. */
  async superAdminOrNull(userId: string): Promise<User | null> {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user || user.status !== 'active' || user.isPlatformAdmin !== true) return null;
    if (user.mustChangePassword === true) return null;
    return user;
  }

  /** The role check used by every admin route. */
  async requireSuperAdmin(userId: string): Promise<User> {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user || user.status !== 'active' || user.isPlatformAdmin !== true) {
      throw errors.forbidden('این بخش فقط برای مدیر کل سامانه در دسترس است.');
    }
    // Enforced here as well as in PermissionsGuard: this is the choke point for
    // every admin-permission route (overview, reports, moderation, taxonomy),
    // so a not-yet-changed bootstrap password can never perform one.
    if (user.mustChangePassword === true) throw errors.passwordChangeRequired();
    return user;
  }

  async requirePermission(userId: string, permission: Permission): Promise<User> {
    const user = await this.requireSuperAdmin(userId);
    if (!roleHasPermission(roleForUser(user), permission)) {
      throw errors.forbidden('مجوز لازم برای این عملیات را ندارید.');
    }
    return user;
  }

  /**
   * One-time creation of the first super admin.
   *
   * - Requires the server-side bootstrap secret; a missing secret disables the
   *   endpoint completely.
   * - Refuses once any platform admin exists, so it can never mint a second
   *   initial account, even if the secret leaks later.
   * - The advisory lock closes the race between two concurrent bootstrap calls.
   * - The password is hashed with the project's scrypt helper and never stored,
   *   returned or logged in clear text.
   * - No workspace or membership is created: the role is platform-wide.
   */
  async bootstrap(input: BootstrapInput, providedSecret: string, meta: Meta) {
    const configuredSecret = config.superAdminBootstrapSecret;
    if (!configuredSecret || configuredSecret.length < 16) {
      throw errors.forbidden('راه‌اندازی مدیر کل روی این سرور فعال نیست.');
    }
    if (!secretsMatch(providedSecret, configuredSecret)) {
      throw errors.forbidden('کلید راه‌اندازی مدیر کل معتبر نیست.');
    }

    const email = String(input.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw errors.validation('ایمیل معتبر نیست.');
    const password = String(input.password || '');
    if (password.length < 12) throw errors.validation('گذرواژه مدیر کل باید حداقل ۱۲ نویسه باشد.');
    const name = String(input.name || '').trim().slice(0, 160) || 'مدیر کل سامانه';

    const created = await this.dataSource.transaction(async (tx) => {
      // Serialize concurrent bootstrap attempts on this database.
      await tx.query('SELECT pg_advisory_xact_lock($1)', [0x58444152]);
      const repo = tx.getRepository(User);
      const admins = await repo.createQueryBuilder('u').where('u.is_platform_admin = true').getCount();
      if (admins > 0) throw errors.conflict('حساب مدیر کل از قبل ایجاد شده است.');
      const existing = await repo.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
      if (existing) throw errors.conflict('این ایمیل قبلاً ثبت شده است.');
      return repo.save({
        name,
        email,
        passwordHash: hashSecret(password),
        status: 'active',
        isPlatformAdmin: true,
        mustChangePassword: true
      });
    });

    await this.audit.record({
      actorUserId: created.id,
      action: 'admin.bootstrap.created',
      entity: 'user',
      entityId: created.id,
      ip: meta.ip
    });

    return { ok: true, user: publicUser(created) };
  }

  // --------------------------------------------- teacher registration requests

  /**
   * The public sign-up queue. A row is a request, not an account: no password,
   * no workspace and no session exists until a platform administrator approves
   * it with an initial password.
   */
  async listTeacherRequests(userId: string, query: { status?: string; q?: string }) {
    await this.requireSuperAdmin(userId);
    const qb = this.requests.createQueryBuilder('r');
    const status = String(query?.status || '').trim();
    if (['pending', 'approved', 'rejected'].includes(status)) qb.andWhere('r.status = :status', { status });
    const search = String(query?.q || '').trim();
    if (search) {
      qb.andWhere('(lower(r.name) LIKE :search OR lower(r.email) LIKE :search)', {
        search: `%${search.toLowerCase()}%`
      });
    }
    const rows = await qb.orderBy('r.created_at', 'DESC').take(500).getMany();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      workspaceName: row.workspaceName,
      status: row.status,
      rejectionReason: row.rejectionReason || '',
      createdUserId: row.createdUserId,
      createdAt: row.createdAt,
      reviewedAt: row.reviewedAt
    }));
  }

  private async requirePendingRequest(actorId: string, requestId: string) {
    await this.requireSuperAdmin(actorId);
    const request = await this.requests.findOne({ where: { id: requestId } });
    if (!request) throw errors.notFound('درخواست ثبت‌نام پیدا نشد.');
    if (request.status !== 'pending') throw errors.conflict('این درخواست قبلاً بررسی شده است.');
    return request;
  }

  /**
   * Approval is the only path that creates a teacher account. The password is
   * chosen here by the platform administrator, never by the applicant, and the
   * account is flagged so the teacher must replace it at the first sign-in.
   */
  async approveTeacherRequest(actorId: string, requestId: string, password: string, meta: Meta) {
    const request = await this.requirePendingRequest(actorId, requestId);
    const initialPassword = String(password || '');
    if (initialPassword.length < 8) throw errors.validation('گذرواژه معلم باید حداقل ۸ نویسه باشد.');

    const email = request.email.trim().toLowerCase();
    const existing = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    if (existing) throw errors.conflict('حساب دیگری با این ایمیل وجود دارد.');

    const name = request.name.trim() || 'معلم';
    const workspaceName = request.workspaceName.trim() || 'فضای کاری من';
    const slug = await this.uniqueSlug(workspaceName);

    const created = await this.dataSource.transaction(async (tx) => {
      const user = await tx.save(User, {
        name,
        email,
        passwordHash: hashSecret(initialPassword),
        status: 'active',
        // Approval never grants the platform role.
        isPlatformAdmin: false,
        mustChangePassword: true,
        approvedAt: new Date(),
        approvedBy: actorId
      });
      const workspace = await tx.save(Workspace, {
        name: workspaceName,
        slug,
        type: 'teacher',
        ownerUserId: user.id,
        status: 'active'
      });
      await tx.save(WorkspaceMembership, { workspaceId: workspace.id, userId: user.id, role: 'owner', status: 'active' });
      await tx.update(
        TeacherRegistrationRequest,
        { id: request.id },
        { status: 'approved', reviewedBy: actorId, reviewedAt: new Date(), createdUserId: user.id, updatedAt: new Date() }
      );
      return { user, workspace };
    });

    await this.audit.record({
      workspaceId: created.workspace.id,
      actorUserId: actorId,
      action: 'admin.teacher_request.approved',
      entity: 'teacher_registration_request',
      entityId: request.id,
      metadata: { userId: created.user.id },
      ip: meta.ip
    });

    return {
      ok: true,
      status: 'active',
      mustChangePassword: true,
      user: publicUser(created.user),
      workspace: { id: created.workspace.id, name: created.workspace.name, slug: created.workspace.slug }
    };
  }

  async rejectTeacherRequest(actorId: string, requestId: string, reason: string, meta: Meta) {
    const request = await this.requirePendingRequest(actorId, requestId);
    const note = String(reason || '').trim().slice(0, 500);
    await this.requests.update(
      { id: request.id },
      { status: 'rejected', rejectionReason: note, reviewedBy: actorId, reviewedAt: new Date(), updatedAt: new Date() }
    );
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher_request.rejected',
      entity: 'teacher_registration_request',
      entityId: request.id,
      metadata: { reason: note },
      ip: meta.ip
    });
    return { ok: true, status: 'rejected' };
  }

  /** A slug that is safe to insert; workspaces keep their globally unique slug. */
  private async uniqueSlug(name: string): Promise<string> {
    const base =
      String(name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || `ws-${Date.now().toString(36)}`;
    let candidate = base;
    for (let i = 0; i < 5; i += 1) {
      const taken = await this.dataSource.getRepository(Workspace).findOne({ where: { slug: candidate } });
      if (!taken) return candidate;
      candidate = `${base}-${Date.now().toString(36).slice(-4)}${i}`;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  // ------------------------------------------------------------- teachers

  private teacherStatusFilter(query: { status?: string }) {
    const status = String(query?.status || '').trim();
    return ['pending', 'active', 'rejected', 'suspended', 'deleted'].includes(status) ? status : '';
  }

  /**
   * Every teacher account with the state the administrator needs to decide.
   * Password hashes and session material never leave the database.
   */
  async listTeachers(userId: string, query: { status?: string; q?: string }) {
    await this.requireSuperAdmin(userId);
    const qb = this.users.createQueryBuilder('u').where('u.is_platform_admin = false');
    const status = this.teacherStatusFilter(query);
    if (status) qb.andWhere('u.status = :status', { status });
    const search = String(query?.q || '').trim();
    if (search) {
      qb.andWhere('(lower(u.name) LIKE :search OR lower(u.email) LIKE :search)', {
        search: `%${search.toLowerCase()}%`
      });
    }
    const users = await qb.orderBy('u.created_at', 'DESC').take(500).getMany();
    const workspaces = users.length
      ? await this.dataSource.getRepository(Workspace).find({ where: { ownerUserId: In(users.map((row) => row.id)) } })
      : [];
    const workspaceByOwner = new Map(workspaces.map((row) => [row.ownerUserId || '', row]));
    const workspaceIds = workspaces.map((row) => row.id);
    const [classRows, enrollmentRows] = workspaceIds.length
      ? await Promise.all([
          this.dataSource.getRepository(ClassRoom).find({ where: { workspaceId: In(workspaceIds) } }),
          this.dataSource.getRepository(StudentEnrollment).find({ where: { workspaceId: In(workspaceIds), status: 'active' } })
        ])
      : [[], []];
    const classCount = new Map<string, number>();
    for (const row of classRows) classCount.set(row.workspaceId, (classCount.get(row.workspaceId) || 0) + 1);
    const studentCount = new Map<string, number>();
    for (const row of enrollmentRows) studentCount.set(row.workspaceId, (studentCount.get(row.workspaceId) || 0) + 1);

    return users.map((user) => {
      const workspace = workspaceByOwner.get(user.id) || null;
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        status: user.status,
        rejectionReason: user.rejectionReason || '',
        createdAt: user.createdAt,
        approvedAt: user.approvedAt,
        workspace: workspace
          ? { id: workspace.id, name: workspace.name, slug: workspace.slug, status: workspace.status }
          : null,
        counts: {
          classes: workspace ? classCount.get(workspace.id) || 0 : 0,
          students: workspace ? studentCount.get(workspace.id) || 0 : 0
        }
      };
    });
  }

  private async requireTeacher(userId: string, teacherId: string): Promise<{ user: User; workspace: Workspace | null }> {
    await this.requireSuperAdmin(userId);
    const user = await this.users.findOne({ where: { id: teacherId } });
    if (!user || user.isPlatformAdmin) throw errors.notFound('حساب معلم پیدا نشد.');
    const workspace = await this.workspacesFor(user.id);
    return { user, workspace };
  }

  private workspacesFor(userId: string) {
    return this.dataSource.getRepository(Workspace).findOne({ where: { ownerUserId: userId } });
  }

  /**
   * Approval of an account that already exists as a `pending` user — the shape
   * the previous registration flow produced. New sign-ups never create such a
   * row; they go through `approveTeacherRequest`. When the administrator passes
   * an initial password it replaces the stored one and the teacher must change
   * it at the first sign-in.
   */
  async approveTeacher(actorId: string, teacherId: string, password: string | undefined, meta: Meta) {
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل تأیید نیست.');
    const initialPassword = password === undefined ? '' : String(password);
    if (initialPassword && initialPassword.length < 8) {
      throw errors.validation('گذرواژه معلم باید حداقل ۸ نویسه باشد.');
    }
    const patch: Partial<User> = {
      status: 'active',
      rejectionReason: '',
      approvedAt: new Date(),
      approvedBy: actorId,
      updatedAt: new Date()
    };
    if (initialPassword) {
      patch.passwordHash = hashSecret(initialPassword);
      patch.mustChangePassword = true;
    } else if (user.status === 'pending') {
      // An applicant-chosen password from the old flow is still a first
      // password: it must be replaced before the account is usable.
      patch.mustChangePassword = true;
    }
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, patch);
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'active', updatedAt: new Date() });
    });
    await this.audit.record({ actorUserId: actorId, action: 'admin.teacher.approved', entity: 'user', entityId: user.id, ip: meta.ip });
    return { ok: true, status: 'active' };
  }

  async rejectTeacher(actorId: string, teacherId: string, reason: string, meta: Meta) {
    const { user } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل رد نیست.');
    const note = String(reason || '').trim().slice(0, 500);
    await this.users.update({ id: user.id }, { status: 'rejected', rejectionReason: note, updatedAt: new Date() });
    await this.sessions.update({ userId: user.id }, { revokedAt: new Date() });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.rejected',
      entity: 'user',
      entityId: user.id,
      metadata: { reason: note },
      ip: meta.ip
    });
    return { ok: true, status: 'rejected' };
  }

  async suspendTeacher(actorId: string, teacherId: string, meta: Meta) {
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    if (user.isPlatformAdmin) throw errors.forbidden();
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, { status: 'suspended', updatedAt: new Date() });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'suspended', updatedAt: new Date() });
    });
    await this.sessions.update({ userId: user.id }, { revokedAt: new Date() });
    await this.audit.record({ actorUserId: actorId, action: 'admin.teacher.suspended', entity: 'user', entityId: user.id, ip: meta.ip });
    return { ok: true, status: 'suspended' };
  }

  /**
   * Sets a new initial password for a teacher. Every existing session is
   * revoked, so a device that was already signed in cannot keep using the
   * account, and the teacher must replace this password at the next sign-in.
   */
  async resetTeacherPassword(actorId: string, teacherId: string, password: string, meta: Meta) {
    const { user } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل بازنشانی گذرواژه نیست.');
    const next = String(password || '');
    if (next.length < 8) throw errors.validation('گذرواژه معلم باید حداقل ۸ نویسه باشد.');
    await this.users.update(
      { id: user.id },
      { passwordHash: hashSecret(next), mustChangePassword: true, updatedAt: new Date() }
    );
    await this.sessions.update({ userId: user.id }, { revokedAt: new Date() });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.password_reset',
      entity: 'user',
      entityId: user.id,
      ip: meta.ip
    });
    return { ok: true, mustChangePassword: true };
  }

  async reactivateTeacher(actorId: string, teacherId: string, meta: Meta) {
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل فعال‌سازی نیست.');
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, { status: 'active', updatedAt: new Date() });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'active', updatedAt: new Date() });
    });
    await this.audit.record({ actorUserId: actorId, action: 'admin.teacher.reactivated', entity: 'user', entityId: user.id, ip: meta.ip });
    return { ok: true, status: 'active' };
  }

  /**
   * Soft delete by default: access ends, but classes, students, exams,
   * answer sheets, grades, games and reports stay exactly where they are.
   */
  async deleteTeacher(actorId: string, teacherId: string, meta: Meta) {
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, { status: 'deleted', deletedAt: new Date(), updatedAt: new Date() });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'archived', updatedAt: new Date() });
    });
    await this.sessions.update({ userId: user.id }, { revokedAt: new Date() });
    await this.audit.record({ actorUserId: actorId, action: 'admin.teacher.deleted', entity: 'user', entityId: user.id, ip: meta.ip });
    return { ok: true, status: 'deleted', dataPreserved: true };
  }

  // ------------------------------------------------------------- students

  /**
   * Global student directory with a masked national code. A search by a full
   * national code is answered by its HMAC, so the raw value is never compared
   * or returned.
   */
  async listStudents(userId: string, query: { q?: string; status?: string }) {
    await this.requireSuperAdmin(userId);
    const qb = this.dataSource.getRepository(Student).createQueryBuilder('s');
    const status = String(query?.status || '').trim();
    if (['active', 'inactive'].includes(status)) qb.andWhere('s.status = :status', { status });
    const search = normalizeNationalCode(query?.q || '');
    if (/^\d{10}$/.test(search)) {
      qb.andWhere('s.national_code_hmac = :hmac', { hmac: nationalCodeHmac(search) });
    } else {
      const text = String(query?.q || '').trim();
      if (text) qb.andWhere('s.full_name LIKE :text', { text: `%${text}%` });
    }
    const students = await qb.orderBy('s.created_at', 'DESC').take(500).getMany();
    const enrollments = students.length
      ? await this.dataSource
          .getRepository(StudentEnrollment)
          .find({ where: { studentId: In(students.map((row) => row.id)), status: 'active' } })
      : [];
    const byStudent = new Map<string, number>();
    for (const row of enrollments) byStudent.set(row.studentId, (byStudent.get(row.studentId) || 0) + 1);
    return students.map((student) => ({
      id: student.id,
      fullName: student.fullName,
      status: student.status,
      nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
      hasNationalCode: !!student.nationalCodeHmac,
      enrollmentCount: byStudent.get(student.id) || 0,
      lastLoginAt: student.lastLoginAt,
      createdAt: student.createdAt
    }));
  }

  /** Read-only status for the controlled admin landing page. */
  async overview(userId: string) {
    const user = await this.requireSuperAdmin(userId);
    const [teachers, pendingTeachers, students, workspaces, sharedQuestions, pendingReports] = await Promise.all([
      this.users.createQueryBuilder('u').where('u.is_platform_admin = false').getCount(),
      this.users.createQueryBuilder('u').where('u.is_platform_admin = false').andWhere("u.status = 'pending'").getCount(),
      this.dataSource.getRepository(Student).count(),
      this.dataSource.getRepository(Workspace).count(),
      this.dataSource
        .getRepository(Question)
        .createQueryBuilder('q')
        .where("q.status = 'active'")
        .andWhere("q.visibility = 'shared'")
        .andWhere("q.publish_status = 'published'")
        .getCount(),
      this.dataSource.getRepository(QuestionReport).count({ where: { status: 'open' } })
    ]);

    return {
      role: SUPER_ADMIN_ROLE,
      user: publicUser(user),
      permissions: permissionsForRole(SUPER_ADMIN_ROLE),
      permissionLabels: PERMISSION_LABELS,
      stats: { teachers, pendingTeachers, students, workspaces, sharedQuestions, pendingReports },
      serverTime: new Date().toISOString(),
      version: config.version
    };
  }
}
