import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, MoreThan, Repository } from 'typeorm';
import {
  AuditEvent,
  ClassRoom,
  Exam,
  Game,
  Question,
  RefreshSession,
  SharedExam,
  StudentEnrollment,
  TeacherProfile,
  User,
  Workspace
} from '../../database/entities';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { maskNationalCode } from '../auth/national-code';
import { PlatformAdminService } from './admin.service';

/**
 * Super-admin teacher profile, restricted editing and administrative history.
 *
 * This is the read/write half of the teacher directory:
 *
 *  - `detail` answers one teacher's profile using only existing relations, and
 *    never reads a password hash, a session secret or a recovery token value;
 *  - `update` edits an explicit allowlist of non-security profile fields. The
 *    route additionally requires a scoped re-authentication confirmation, and
 *    nothing here can change a role, an account status or the platform-admin
 *    flag — those have their own audited operations;
 *  - `history` is a filtered, paginated view over the existing `audit_events`
 *    table for one account only. Only allowlisted action names are readable and
 *    only non-sensitive metadata (a reason, the changed field names) leaves the
 *    API, so the trail can never leak another account's data.
 */

/** The only fields `PATCH /admin/teachers/:id` may change. */
export const TEACHER_PROFILE_ALLOWLIST = [
  'name',
  'email',
  'displayName',
  'schoolName',
  'province',
  'city',
  'jobTitle'
] as const;

export type TeacherProfileField = (typeof TEACHER_PROFILE_ALLOWLIST)[number];

type HistoryCategory = 'lifecycle' | 'profile' | 'security';

/** Every administrative event a teacher profile may show, with its label. */
export const TEACHER_HISTORY_ACTIONS: Record<string, { label: string; category: HistoryCategory }> = {
  'auth.teacher.registered': { label: 'ثبت‌نام معلم', category: 'lifecycle' },
  'admin.teacher.approved': { label: 'تأیید حساب معلم', category: 'lifecycle' },
  'admin.teacher.rejected': { label: 'رد درخواست معلم', category: 'lifecycle' },
  'admin.teacher.suspended': { label: 'تعلیق حساب معلم', category: 'lifecycle' },
  'admin.teacher.reactivated': { label: 'فعال‌سازی مجدد حساب', category: 'lifecycle' },
  'admin.teacher.deleted': { label: 'حذف نرم حساب معلم', category: 'lifecycle' },
  'admin.teacher.profile_updated': { label: 'ویرایش اطلاعات پروفایل', category: 'profile' },
  'admin.teacher.class_allowance': { label: 'تغییر مجوز چند کلاسه', category: 'profile' },
  'admin.teacher.recovery.issued': { label: 'صدور کد بازیابی گذرواژه', category: 'security' },
  'admin.teacher.recovery.reset': { label: 'بازنشانی گذرواژه با کد بازیابی', category: 'security' },
  'admin.teacher.recovery.failed': { label: 'تلاش ناموفق بازیابی گذرواژه', category: 'security' },
  'auth.teacher.password.reset': { label: 'تغییر گذرواژه معلم', category: 'security' },
  'auth.password.changed': { label: 'تغییر گذرواژه', category: 'security' },
  'auth.sessions.revoked': { label: 'پایان نشست‌های فعال', category: 'security' }
};

const HISTORY_ACTIONS = Object.keys(TEACHER_HISTORY_ACTIONS);

interface Meta {
  ip?: string;
  userAgent?: string;
}

/** Optional profile text fields and their storage limit, mirroring the entity. */
const TEXT_LIMITS: Record<string, number> = {
  displayName: 120,
  schoolName: 160,
  province: 60,
  city: 80,
  jobTitle: 120
};

function trimmed(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

/** A short, non-sensitive projection of an audit row's metadata. */
export function safeHistoryMetadata(value: unknown): Record<string, unknown> {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  if (typeof source.reason === 'string' && source.reason.trim()) out.reason = source.reason.slice(0, 500);
  if (Array.isArray(source.changes)) {
    const fields = source.changes
      .map((change) => (change && typeof change === 'object' ? (change as any).field : ''))
      .filter((field): field is string => typeof field === 'string' && field.length > 0);
    if (fields.length) out.fields = fields;
  }
  if (typeof source.count === 'number') out.count = source.count;
  return out;
}

@Injectable()
export class TeacherDirectoryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(RefreshSession) private readonly sessions: Repository<RefreshSession>,
    @InjectRepository(AuditEvent) private readonly audits: Repository<AuditEvent>
  ) {}

  /** Loads the account and refuses the platform-admin row itself. */
  private async requireTeacher(actorId: string, teacherId: string): Promise<User> {
    await this.admin.requireSuperAdmin(actorId);
    const user = await this.users.findOne({ where: { id: teacherId } });
    if (!user || user.isPlatformAdmin) throw errors.notFound('حساب معلم پیدا نشد.');
    return user;
  }

  private async countActiveStudents(workspaceId: string): Promise<number> {
    const row = await this.dataSource
      .getRepository(StudentEnrollment)
      .createQueryBuilder('e')
      .select('COUNT(DISTINCT e.student_id)', 'n')
      .where('e.workspace_id = :workspaceId', { workspaceId })
      .andWhere("e.status = 'active'")
      .getRawOne();
    return Number(row?.n) || 0;
  }

  /** Real aggregates from the existing tables — never a guessed number. */
  private async contentCounts(workspaceId: string | null) {
    const empty = {
      classes: 0,
      students: 0,
      questions: 0,
      sharedQuestions: 0,
      exams: 0,
      publishedExams: 0,
      games: 0,
      publishedGames: 0,
      sharedExams: 0
    };
    if (!workspaceId) return empty;
    const questions = this.dataSource.getRepository(Question);
    const exams = this.dataSource.getRepository(Exam);
    const games = this.dataSource.getRepository(Game);
    const sharedExams = this.dataSource.getRepository(SharedExam);
    const [classes, students, questionTotal, sharedQuestions, examTotal, publishedExams, gameTotal, publishedGames, sharedExamTotal] =
      await Promise.all([
        this.dataSource.getRepository(ClassRoom).count({ where: { workspaceId } }),
        this.countActiveStudents(workspaceId),
        questions.count({ where: { workspaceId } }),
        questions.count({ where: { workspaceId, status: 'active', visibility: 'shared', publishStatus: 'published' } }),
        exams.count({ where: { workspaceId } }),
        exams.count({ where: { workspaceId, status: 'published' } }),
        games.count({ where: { workspaceId } }),
        games.count({ where: { workspaceId, status: 'published' } }),
        sharedExams.count({ where: { workspaceId } })
      ]);
    return {
      classes,
      students,
      questions: questionTotal,
      sharedQuestions,
      exams: examTotal,
      publishedExams,
      games: gameTotal,
      publishedGames,
      sharedExams: sharedExamTotal
    };
  }

  /**
   * `GET /admin/teachers/:id` — the profile, its real content counts and a
   * security summary. No hash, token, ciphertext or session secret is read.
   */
  async detail(actorId: string, teacherId: string) {
    const user = await this.requireTeacher(actorId, teacherId);
    const [profile, workspace] = await Promise.all([
      this.profiles.findOne({ where: { userId: user.id } }),
      this.workspaces.findOne({ where: { ownerUserId: user.id } })
    ]);
    const [counts, activeSessions, pendingRecovery, activeClasses] = await Promise.all([
      this.contentCounts(workspace ? workspace.id : null),
      this.sessions.count({ where: { userId: user.id, revokedAt: IsNull(), expiresAt: MoreThan(new Date()) } }),
      this.pendingRecovery(user.id),
      workspace
        ? this.dataSource.getRepository(ClassRoom).count({ where: { workspaceId: workspace.id, status: 'active' } })
        : Promise.resolve(0)
    ]);
    const allowMultipleClasses = profile?.allowMultipleClasses === true;

    return {
      id: user.id,
      name: user.name,
      email: user.email,
      status: user.status,
      rejectionReason: user.rejectionReason || '',
      createdAt: user.createdAt,
      approvedAt: user.approvedAt,
      lastLoginAt: user.lastLoginAt,
      deletedAt: user.deletedAt,
      profile: profile
        ? {
            firstName: profile.firstName || '',
            lastName: profile.lastName || '',
            displayName: profile.displayName || '',
            username: profile.username || '',
            schoolName: profile.schoolName || '',
            province: profile.province || '',
            city: profile.city || '',
            jobTitle: profile.jobTitle || '',
            grade: profile.grade || '',
            teachingGrades: Array.isArray(profile.teachingGrades) ? profile.teachingGrades : [],
            teachingSubjects: Array.isArray(profile.teachingSubjects) ? profile.teachingSubjects : [],
            nationalCodeMasked: maskNationalCode(profile.nationalCodeLast4),
            completedAt: profile.completedAt
          }
        : null,
      workspace: workspace
        ? { id: workspace.id, name: workspace.name, slug: workspace.slug, status: workspace.status, createdAt: workspace.createdAt }
        : null,
      counts,
      /**
       * The class-count permission, read from the account itself. `legacyMultiClass`
       * marks an account that already holds more than one class: switching the
       * permission off never removes those classes, it only stops a new one.
       */
      classAllowance: {
        allowMultipleClasses,
        activeClasses,
        legacyMultiClass: activeClasses > 1,
        canCreateClass: allowMultipleClasses || activeClasses < 1
      },
      security: {
        activeSessions,
        lastLoginAt: user.lastLoginAt,
        mustChangePassword: user.mustChangePassword === true,
        pendingRecovery
      }
    };
  }

  /**
   * `PATCH /admin/teachers/:id/class-allowance` — the platform administrator's
   * permission for one teacher to own more than one class.
   *
   * Only this method writes the flag; no teacher-facing route accepts it, so an
   * account cannot grant itself more classes. Turning it off never deletes,
   * merges or reassigns a class: the classes, their students, assignments and
   * results stay exactly as they are, and only the next creation is refused.
   */
  async setClassAllowance(actorId: string, teacherId: string, value: unknown, meta: Meta = {}) {
    const user = await this.requireTeacher(actorId, teacherId);
    if (typeof value !== 'boolean') throw errors.validation('مقدار مجوز باید روشن یا خاموش باشد.');
    const profile = await this.profiles.findOne({ where: { userId: user.id } });
    const before = profile?.allowMultipleClasses === true;
    if (before === value) {
      const workspace = await this.workspaces.findOne({ where: { ownerUserId: user.id } });
      const activeClasses = workspace
        ? await this.dataSource.getRepository(ClassRoom).count({ where: { workspaceId: workspace.id, status: 'active' } })
        : 0;
      return {
        ok: true,
        changed: false,
        classAllowance: {
          allowMultipleClasses: before,
          activeClasses,
          legacyMultiClass: activeClasses > 1,
          canCreateClass: before || activeClasses < 1
        }
      };
    }

    await this.dataSource.transaction(async (tx) => {
      if (profile) {
        await tx.update(TeacherProfile, { userId: user.id }, { allowMultipleClasses: value, updatedAt: new Date() } as any);
      } else {
        // A profile row is not a security object; it is created on demand so the
        // permission can be granted before the teacher finishes their profile.
        await tx.getRepository(TeacherProfile).save({ userId: user.id, allowMultipleClasses: value });
      }
    });

    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.class_allowance',
      entity: 'user',
      entityId: user.id,
      metadata: {
        changes: [{ field: 'allowMultipleClasses', from: String(before), to: String(value) }]
      },
      ip: meta.ip || ''
    });

    const workspace = await this.workspaces.findOne({ where: { ownerUserId: user.id } });
    const activeClasses = workspace
      ? await this.dataSource.getRepository(ClassRoom).count({ where: { workspaceId: workspace.id, status: 'active' } })
      : 0;
    return {
      ok: true,
      changed: true,
      classAllowance: {
        allowMultipleClasses: value,
        activeClasses,
        legacyMultiClass: activeClasses > 1,
        canCreateClass: value || activeClasses < 1
      }
    };
  }

  private async pendingRecovery(userId: string): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM teacher_recovery_tokens
        WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        LIMIT 1`,
      [userId]
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * `PATCH /admin/teachers/:id` — a restricted profile edit.
   *
   * The DTO already rejects undeclared fields; the allowlist is checked again
   * here so the service is safe on its own. Role, status, ownership and the
   * platform-admin flag are simply not writable through this method.
   */
  async update(actorId: string, teacherId: string, input: Record<string, unknown>, meta: Meta = {}) {
    const user = await this.requireTeacher(actorId, teacherId);
    // A validated DTO instance carries every declared field as an own property,
    // even when the request omitted it, so an omitted field would look like an
    // empty string and blank stored data. Only defined values count as sent.
    const source = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && value !== null) body[key] = value;
    }
    const keys = Object.keys(body);
    if (!keys.length) throw errors.validation('هیچ فیلدی برای ویرایش ارسال نشده است.');
    const unexpected = keys.filter((key) => !(TEACHER_PROFILE_ALLOWLIST as readonly string[]).includes(key));
    if (unexpected.length) throw errors.validation('ویرایش این فیلدها مجاز نیست: ' + unexpected.join('، '));

    const profile = await this.profiles.findOne({ where: { userId: user.id } });
    const userPatch: Partial<User> = {};
    const profilePatch: Record<string, string> = {};
    const changes: Array<{ field: string; from: string; to: string }> = [];

    const record = (field: string, before: unknown, after: string) => {
      const previous = String(before == null ? '' : before);
      if (previous !== after) changes.push({ field, from: previous.slice(0, 200), to: after.slice(0, 200) });
    };

    if (Object.prototype.hasOwnProperty.call(body, 'name')) {
      const name = trimmed(body.name);
      if (name.length < 2 || name.length > 160) throw errors.validation('نام معلم باید بین ۲ تا ۱۶۰ نویسه باشد.');
      record('name', user.name, name);
      userPatch.name = name;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'email')) {
      const email = trimmed(body.email).toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 255) {
        throw errors.validation('ایمیل معتبر نیست.');
      }
      const clash = await this.users
        .createQueryBuilder('u')
        .where('lower(u.email) = :email', { email })
        .andWhere('u.id <> :id', { id: user.id })
        .getOne();
      if (clash) throw errors.conflict('این ایمیل برای حساب دیگری ثبت شده است.');
      record('email', user.email, email);
      userPatch.email = email;
    }

    for (const field of Object.keys(TEXT_LIMITS)) {
      if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
      const value = trimmed(body[field]);
      if (value.length > TEXT_LIMITS[field]) {
        throw errors.validation(`مقدار ${field} بیش از حد مجاز طولانی است.`);
      }
      record(field, profile ? (profile as any)[field] : '', value);
      profilePatch[field] = value;
    }

    if (!changes.length) return { ok: true, changed: [] as string[] };

    await this.dataSource.transaction(async (tx) => {
      if (Object.keys(userPatch).length) {
        await tx.update(User, { id: user.id }, { ...userPatch, updatedAt: new Date() });
      }
      if (Object.keys(profilePatch).length) {
        if (profile) {
          await tx.update(TeacherProfile, { userId: user.id }, { ...profilePatch, updatedAt: new Date() } as any);
        } else {
          // The profile row is created on demand; it is not a security object.
          await tx.getRepository(TeacherProfile).save({ userId: user.id, ...profilePatch });
        }
      }
    });

    // Before/after values only for the fields that actually changed. Password
    // material, tokens and session data never enter this method at all.
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.profile_updated',
      entity: 'user',
      entityId: user.id,
      metadata: { changes },
      ip: meta.ip || ''
    });

    return { ok: true, changed: changes.map((change) => change.field) };
  }

  /**
   * `GET /admin/teachers/:id/history` — one account's administrative trail,
   * newest first, filtered by category and date range.
   */
  async history(
    actorId: string,
    teacherId: string,
    query: { category?: string; from?: string; to?: string; page?: string; pageSize?: string; sort?: string; order?: string } = {}
  ): Promise<PageResult<any>> {
    const user = await this.requireTeacher(actorId, teacherId);
    const qb = this.audits
      .createQueryBuilder('a')
      .where('a.entity = :entity', { entity: 'user' })
      .andWhere('a.entity_id = :entityId', { entityId: user.id })
      .andWhere('a.action IN (:...actions)', { actions: HISTORY_ACTIONS });

    const category = trimmed(query.category);
    if (category && category !== 'all') {
      if (!['lifecycle', 'profile', 'security'].includes(category)) {
        throw errors.validation('دستهٔ رویداد معتبر نیست.');
      }
      const allowed = HISTORY_ACTIONS.filter((action) => TEACHER_HISTORY_ACTIONS[action].category === category);
      qb.andWhere('a.action IN (:...allowed)', { allowed });
    }

    const from = parseBoundary(query.from, 'from');
    if (from) qb.andWhere('a.created_at >= :from', { from });
    const to = parseBoundary(query.to, 'to');
    if (to) qb.andWhere('a.created_at <= :to', { to });

    const parsed = parsePagination(query, {
      sortable: { createdAt: 'a.created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC'
    });
    const total = await qb.clone().getCount();
    const rows = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();

    const actorIds = Array.from(new Set(rows.map((row) => row.actorUserId).filter((id): id is string => !!id)));
    const actors = actorIds.length ? await this.users.find({ where: { id: In(actorIds) } }) : [];
    const actorById = new Map(actors.map((actor) => [actor.id, actor.name]));

    const items = rows.map((row) => {
      const meta = TEACHER_HISTORY_ACTIONS[row.action] || { label: row.action, category: 'lifecycle' as HistoryCategory };
      return {
        id: row.id,
        action: row.action,
        label: meta.label,
        category: meta.category,
        actor: row.actorUserId ? { id: row.actorUserId, name: actorById.get(row.actorUserId) || '' } : null,
        metadata: safeHistoryMetadata(row.metadata),
        createdAt: row.createdAt
      };
    });
    return pageResult(items, total, parsed);
  }
}

/** An ISO date or date-time bound; an unparsable value is a 422, not a silent ignore. */
function parseBoundary(value: unknown, name: string): Date | null {
  const text = trimmed(value);
  if (!text) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw errors.validation(`مقدار ${name} تاریخ معتبری نیست.`);
  return date;
}
