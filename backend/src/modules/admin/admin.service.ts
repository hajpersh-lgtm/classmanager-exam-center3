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
  TeacherProfile,
  User,
  Workspace
} from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { AuthEventsService } from '../auth/auth-events.service';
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
 * A destructive account decision must say why. The reason is written to the
 * administrative audit trail only; the account's own auth history keeps a
 * short reason code instead, so no free text is ever exposed to the teacher.
 */
function requiredReason(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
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
    @InjectRepository(RefreshSession) private readonly sessions: Repository<RefreshSession>,
    private readonly audit: AuditService,
    private readonly events: AuthEventsService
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

  /**
   * Writes the account's own authentication history for a moderation action
   * that ended its sessions. The administrative trail stays in `audit_events`;
   * this row is what the account itself can see, and it carries no free text.
   */
  private async recordSessionRevocation(userId: string, reason: string, count: number, meta: Meta) {
    await this.events.record({
      userId,
      eventType: 'session.revoked',
      outcome: 'success',
      reason,
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { count }
    });
  }

  // ------------------------------------------------------------- teachers

  private teacherStatusFilter(query: { status?: string }) {
    const status = String(query?.status || '').trim();
    return ['pending', 'active', 'rejected', 'suspended', 'deleted'].includes(status) ? status : '';
  }

  /**
   * Every teacher account with the state the administrator needs to decide.
   * Password hashes and session material never leave the database. The list is
   * paginated and sortable through the shared admin contract, so a large
   * installation never loads the whole user table into one response.
   */
  async listTeachers(
    userId: string,
    query: { status?: string; q?: string; page?: string; pageSize?: string; sort?: string; order?: string },
    options: { maxPageSize?: number } = {}
  ): Promise<PageResult<any> & { counts: Record<string, number> }> {
    await this.requireSuperAdmin(userId);
    // The profile join carries the identifiers a directory search may use:
    // the teacher's chosen username, display name and school.
    const base = this.users
      .createQueryBuilder('u')
      .leftJoin(TeacherProfile, 'tp', 'tp.user_id = u.id')
      .where('u.is_platform_admin = false');
    const search = String(query?.q || '').trim().toLowerCase();
    if (search) {
      base.andWhere(
        '(lower(u.name) LIKE :search OR lower(u.email) LIKE :search OR lower(tp.username) LIKE :search OR lower(tp.display_name) LIKE :search OR lower(tp.school_name) LIKE :search)',
        { search: `%${search}%` }
      );
    }

    // Summary counts for the directory header. They respect the search text but
    // not the status filter, so a filtered view still shows the whole picture.
    const countRows = await base
      .clone()
      .select('u.status', 'status')
      .addSelect('COUNT(*)::int', 'n')
      .groupBy('u.status')
      .getRawMany();
    const counts: Record<string, number> = { all: 0, pending: 0, active: 0, rejected: 0, suspended: 0, deleted: 0 };
    for (const row of countRows) {
      const value = Number(row.n) || 0;
      counts[row.status] = value;
      counts.all += value;
    }

    const qb = base.clone();
    const status = this.teacherStatusFilter(query);
    if (status) qb.andWhere('u.status = :status', { status });
    const parsed = parsePagination(query, {
      // The profile join makes TypeORM resolve order keys through the entity
      // metadata, so these are property paths rather than raw column names.
      sortable: {
        name: 'u.name',
        email: 'u.email',
        status: 'u.status',
        createdAt: 'u.createdAt',
        approvedAt: 'u.approvedAt',
        lastLoginAt: 'u.lastLoginAt'
      },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      maxPageSize: options.maxPageSize
    });
    const total = await qb.clone().getCount();
    const users = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const profiles = users.length
      ? await this.dataSource.getRepository(TeacherProfile).find({ where: { userId: In(users.map((row) => row.id)) } })
      : [];
    const profileByUser = new Map(profiles.map((row) => [row.userId, row]));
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

    const items = users.map((user) => {
      const workspace = workspaceByOwner.get(user.id) || null;
      const profile = profileByUser.get(user.id) || null;
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        username: profile ? profile.username || '' : '',
        schoolName: profile ? profile.schoolName || '' : '',
        status: user.status,
        rejectionReason: user.rejectionReason || '',
        createdAt: user.createdAt,
        approvedAt: user.approvedAt,
        lastLoginAt: user.lastLoginAt,
        workspace: workspace
          ? { id: workspace.id, name: workspace.name, slug: workspace.slug, status: workspace.status }
          : null,
        counts: {
          classes: workspace ? classCount.get(workspace.id) || 0 : 0,
          students: workspace ? studentCount.get(workspace.id) || 0 : 0
        }
      };
    });
    return Object.assign(pageResult(items, total, parsed), { counts });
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

  async approveTeacher(actorId: string, teacherId: string, meta: Meta) {
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل تأیید نیست.');
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, {
        status: 'active',
        rejectionReason: '',
        approvedAt: new Date(),
        approvedBy: actorId,
        updatedAt: new Date()
      });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'active', updatedAt: new Date() });
    });
    await this.audit.record({ actorUserId: actorId, action: 'admin.teacher.approved', entity: 'user', entityId: user.id, ip: meta.ip });
    return { ok: true, status: 'active' };
  }

  async rejectTeacher(actorId: string, teacherId: string, reason: string, meta: Meta) {
    const { user } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل رد نیست.');
    const note = requiredReason(reason);
    await this.users.update({ id: user.id }, { status: 'rejected', rejectionReason: note, updatedAt: new Date() });
    const revoked = (await this.sessions.update({ userId: user.id }, { revokedAt: new Date() })).affected || 0;
    await this.recordSessionRevocation(user.id, 'admin.rejected', revoked, meta);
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

  async suspendTeacher(actorId: string, teacherId: string, reason: string | undefined, meta: Meta) {
    const note = requiredReason(reason);
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    if (user.isPlatformAdmin) throw errors.forbidden();
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل تعلیق نیست.');
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, { status: 'suspended', updatedAt: new Date() });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'suspended', updatedAt: new Date() });
    });
    const revoked = (await this.sessions.update({ userId: user.id }, { revokedAt: new Date() })).affected || 0;
    await this.recordSessionRevocation(user.id, 'admin.suspended', revoked, meta);
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.suspended',
      entity: 'user',
      entityId: user.id,
      metadata: { reason: note },
      ip: meta.ip
    });
    return { ok: true, status: 'suspended' };
  }

  async reactivateTeacher(actorId: string, teacherId: string, meta: Meta, reason?: string) {
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    if (user.status === 'deleted') throw errors.conflict('حساب حذف‌شده قابل فعال‌سازی نیست.');
    const note = String(reason == null ? '' : reason).trim().slice(0, 500);
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, { status: 'active', updatedAt: new Date() });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'active', updatedAt: new Date() });
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.reactivated',
      entity: 'user',
      entityId: user.id,
      metadata: note ? { reason: note } : {},
      ip: meta.ip
    });
    return { ok: true, status: 'active' };
  }

  /**
   * Soft delete by default: access ends, but classes, students, exams,
   * answer sheets, grades, games and reports stay exactly where they are.
   */
  async deleteTeacher(actorId: string, teacherId: string, reason: string | undefined, meta: Meta) {
    const note = requiredReason(reason);
    const { user, workspace } = await this.requireTeacher(actorId, teacherId);
    await this.dataSource.transaction(async (tx) => {
      await tx.update(User, { id: user.id }, { status: 'deleted', deletedAt: new Date(), updatedAt: new Date() });
      if (workspace) await tx.update(Workspace, { id: workspace.id }, { status: 'archived', updatedAt: new Date() });
    });
    const revoked = (await this.sessions.update({ userId: user.id }, { revokedAt: new Date() })).affected || 0;
    await this.recordSessionRevocation(user.id, 'admin.deleted', revoked, meta);
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.deleted',
      entity: 'user',
      entityId: user.id,
      metadata: { reason: note },
      ip: meta.ip
    });
    return { ok: true, status: 'deleted', dataPreserved: true };
  }

  // ------------------------------------------------------------- students

  /**
   * Global student directory with a masked national code. A search by a full
   * national code is answered by its HMAC, so the raw value is never compared
   * or returned.
   */
  async listStudents(
    userId: string,
    query: { q?: string; status?: string; page?: string; pageSize?: string; sort?: string; order?: string },
    options: { maxPageSize?: number } = {}
  ): Promise<PageResult<any>> {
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
    const parsed = parsePagination(query, {
      sortable: {
        fullName: 's.full_name',
        status: 's.status',
        createdAt: 's.created_at',
        lastLoginAt: 's.last_login_at'
      },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      maxPageSize: options.maxPageSize
    });
    const total = await qb.clone().getCount();
    const students = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const enrollments = students.length
      ? await this.dataSource
          .getRepository(StudentEnrollment)
          .find({ where: { studentId: In(students.map((row) => row.id)), status: 'active' } })
      : [];
    const byStudent = new Map<string, number>();
    for (const row of enrollments) byStudent.set(row.studentId, (byStudent.get(row.studentId) || 0) + 1);
    const items = students.map((student) => ({
      id: student.id,
      fullName: student.fullName,
      status: student.status,
      nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
      hasNationalCode: !!student.nationalCodeHmac,
      enrollmentCount: byStudent.get(student.id) || 0,
      lastLoginAt: student.lastLoginAt,
      createdAt: student.createdAt
    }));
    return pageResult(items, total, parsed);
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
