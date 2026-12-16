import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In, IsNull, MoreThan } from 'typeorm';
import {
  AuditEvent,
  ClassRoom,
  RefreshSession,
  Student,
  StudentCredential,
  StudentEnrollment,
  StudentPhoto,
  TeacherProfile,
  User,
  Workspace
} from '../../database/entities';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import {
  assertNationalCode,
  encryptNationalCode,
  lastFour,
  maskNationalCode,
  nationalCodeHmac,
  normalizeNationalCode
} from '../auth/national-code';
import { clearLegacyWorkspaceLink } from '../auth/student-identity';
import { PlatformAdminService } from './admin.service';
import { PERMISSIONS } from './permissions';
import { safeHistoryMetadata } from './teacher-directory.service';

/**
 * Super-admin global student management.
 *
 * A student is a platform-wide identity: one `students` row, a national code
 * stored only as HMAC + ciphertext, and any number of workspace memberships in
 * `student_enrollments`. This service is the only place an administrator may
 * read that identity across workspaces, and every write follows the same rules:
 *
 *  - the caller's role is resolved from the database, never from the request;
 *  - sensitive writes are already gated by a scoped re-authentication token in
 *    the controller, and a destructive one additionally needs a written reason;
 *  - a relationship change touches exactly one enrollment row. It never deletes
 *    the student, another teacher's membership or any educational record;
 *  - the raw national code never leaves the server — lists, exports, audits and
 *    history carry only the masked last four digits.
 */

type HistoryCategory = 'relationship' | 'account' | 'identity' | 'security';

/** Every administrative event a student profile may show. */
export const STUDENT_HISTORY_ACTIONS: Record<string, { label: string; category: HistoryCategory }> = {
  'student.created': { label: 'ایجاد حساب دانش‌آموز', category: 'account' },
  'enrollment.requested': { label: 'درخواست عضویت دانش‌آموز', category: 'relationship' },
  'enrollment.approved': { label: 'تأیید عضویت توسط معلم', category: 'relationship' },
  'enrollment.rejected': { label: 'رد درخواست عضویت', category: 'relationship' },
  'enrollment.removed': { label: 'حذف عضویت توسط معلم', category: 'relationship' },
  'admin.student.relationship.approved': { label: 'تأیید عضویت توسط مدیر کل', category: 'relationship' },
  'admin.student.relationship.rejected': { label: 'رد عضویت توسط مدیر کل', category: 'relationship' },
  'admin.student.relationship.revoked': { label: 'لغو عضویت توسط مدیر کل', category: 'relationship' },
  'admin.student.relationship.restored': { label: 'بازگردانی عضویت', category: 'relationship' },
  'admin.student.relationship.moved': { label: 'انتقال کلاس دانش‌آموز', category: 'relationship' },
  'admin.student.suspended': { label: 'تعلیق حساب دانش‌آموز', category: 'account' },
  'admin.student.reactivated': { label: 'فعال‌سازی حساب دانش‌آموز', category: 'account' },
  'admin.student.profile_updated': { label: 'ویرایش نام دانش‌آموز', category: 'account' },
  'admin.student.national_code_changed': { label: 'اصلاح کد ملی دانش‌آموز', category: 'identity' },
  'admin.student.photo_viewed': { label: 'مشاهدهٔ تصویر دانش‌آموز', category: 'security' }
};

const HISTORY_ACTIONS = Object.keys(STUDENT_HISTORY_ACTIONS);
const HISTORY_CATEGORIES: HistoryCategory[] = ['relationship', 'account', 'identity', 'security'];

interface Meta {
  ip?: string;
  userAgent?: string;
}

function trimmed(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

/** A destructive relationship decision must say why, after re-authentication. */
function requiredReason(value: unknown): string {
  const note = trimmed(value).slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

function parseBoundary(value: unknown, name: string): Date | null {
  const text = trimmed(value);
  if (!text) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw errors.validation(`مقدار ${name} تاریخ معتبری نیست.`);
  return date;
}

interface EnrollmentRow {
  id: string;
  student_id: string;
  workspace_id: string;
  class_id: string | null;
  status: string;
  requested_at: Date | null;
  approved_at: Date | null;
  decided_at: Date | null;
  decision_reason: string;
  revoked_at: Date | null;
  revoked_scope: string | null;
  revoke_reason: string;
  restored_at: Date | null;
  created_at: Date;
  workspace_name: string;
  workspace_slug: string;
  workspace_status: string;
  owner_user_id: string | null;
  teacher_name: string | null;
  class_name: string | null;
  class_grade: string | null;
  class_status: string | null;
  decided_by_name: string | null;
  revoked_by_name: string | null;
  restored_by_name: string | null;
}

const RELATIONSHIP_SELECT = `
  SELECT e.id, e.student_id, e.workspace_id, e.class_id, e.status,
         e.requested_at, e.approved_at, e.decided_at, e.decision_reason,
         e.revoked_at, e.revoked_scope, e.revoke_reason, e.restored_at, e.created_at,
         w.name AS workspace_name, w.slug AS workspace_slug, w.status AS workspace_status,
         w.owner_user_id, u.name AS teacher_name,
         c.name AS class_name, c.grade AS class_grade, c.status AS class_status,
         db.name AS decided_by_name, rb.name AS revoked_by_name, rsb.name AS restored_by_name
    FROM student_enrollments e
    JOIN workspaces w ON w.id = e.workspace_id
    LEFT JOIN users u ON u.id = w.owner_user_id
    LEFT JOIN classes c ON c.id = e.class_id
    LEFT JOIN users db ON db.id = e.decided_by
    LEFT JOIN users rb ON rb.id = e.revoked_by
    LEFT JOIN users rsb ON rsb.id = e.restored_by
`;

@Injectable()
export class StudentAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService
  ) {}

  // ---------------------------------------------------------------- helpers

  private get students() {
    return this.dataSource.getRepository(Student);
  }

  private get enrollments() {
    return this.dataSource.getRepository(StudentEnrollment);
  }

  private get classes() {
    return this.dataSource.getRepository(ClassRoom);
  }

  private get workspaces() {
    return this.dataSource.getRepository(Workspace);
  }

  private get sessions() {
    return this.dataSource.getRepository(RefreshSession);
  }

  private async requireStudent(actorId: string, studentId: string): Promise<Student> {
    await this.admin.requireSuperAdmin(actorId);
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student) throw errors.notFound('حساب دانش‌آموز پیدا نشد.');
    return student;
  }

  private async requireEnrollment(studentId: string, enrollmentId: string): Promise<StudentEnrollment> {
    const enrollment = await this.enrollments.findOne({ where: { id: enrollmentId, studentId } });
    if (!enrollment) throw errors.notFound('عضویت پیدا نشد.');
    return enrollment;
  }

  /**
   * The class rule every membership must satisfy: an explicit class of the same
   * workspace, or the workspace's only active class. Mirrors the teacher-side
   * enrollment rule so an administrator cannot create an unclassed membership.
   */
  private async resolveClass(workspaceId: string, classId: string | null, manager: EntityManager | DataSource = this.dataSource): Promise<string> {
    const repo = manager.getRepository(ClassRoom);
    if (classId) {
      const room = await repo.findOne({ where: { id: classId, workspaceId } });
      if (!room) throw errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
      if (room.status === 'archived') throw errors.conflict('کلاس انتخاب‌شده بایگانی شده است.');
      return room.id;
    }
    const active = await repo.find({ where: { workspaceId, status: 'active' }, order: { createdAt: 'ASC' } });
    if (active.length === 1) return active[0].id;
    if (!active.length) throw errors.validation('کلاس فعالی در این فضای کاری وجود ندارد.');
    throw errors.validation('انتخاب کلاس الزامی است.');
  }

  private async revokeStudentSessions(studentId: string): Promise<number> {
    const result = await this.sessions.update({ studentId, revokedAt: IsNull() }, { revokedAt: new Date() });
    return result.affected || 0;
  }

  private async hasOtherActiveEnrollment(studentId: string, exceptId: string): Promise<boolean> {
    const row = await this.enrollments
      .createQueryBuilder('e')
      .where('e.student_id = :studentId', { studentId })
      .andWhere('e.id <> :exceptId', { exceptId })
      .andWhere("e.status = 'active'")
      .getCount();
    return row > 0;
  }

  private async enrollmentRows(studentId: string): Promise<EnrollmentRow[]> {
    return this.dataSource.query(`${RELATIONSHIP_SELECT} WHERE e.student_id = $1 ORDER BY e.created_at DESC`, [studentId]);
  }

  private relationshipView(row: EnrollmentRow) {
    return {
      id: row.id,
      workspace: {
        id: row.workspace_id,
        name: row.workspace_name,
        slug: row.workspace_slug,
        status: row.workspace_status
      },
      teacher: row.owner_user_id ? { id: row.owner_user_id, name: row.teacher_name || '' } : null,
      class: row.class_id
        ? { id: row.class_id, name: row.class_name || '', grade: row.class_grade || '', status: row.class_status || '' }
        : null,
      status: row.status,
      requestedAt: row.requested_at,
      approvedAt: row.approved_at,
      createdAt: row.created_at,
      decision: row.decided_at || row.decision_reason
        ? { by: row.decided_by_name || '', at: row.decided_at, reason: row.decision_reason || '' }
        : null,
      revocation: row.revoked_at
        ? { by: row.revoked_by_name || '', at: row.revoked_at, scope: row.revoked_scope || '', reason: row.revoke_reason || '' }
        : null,
      restoration: row.restored_at ? { by: row.restored_by_name || '', at: row.restored_at } : null
    };
  }

  // -------------------------------------------------------------- directory

  /**
   * `GET /admin/students` — the global directory.
   *
   * Search is by display name or by the HMAC of a full national code, so a raw
   * code is never compared in SQL. Every filter is a membership predicate, so a
   * student appears for a grade/school/teacher/class only through an active
   * enrollment. Status counts respect the search and the other filters but not
   * the status filter itself, which keeps the chips informative.
   */
  async directory(
    actorId: string,
    query: Record<string, string> = {},
    options: { maxPageSize?: number } = {}
  ): Promise<PageResult<any> & { counts: Record<string, number> }> {
    await this.admin.requireSuperAdmin(actorId);
    const base = this.students.createQueryBuilder('s');

    const text = trimmed(query.q);
    const normalized = normalizeNationalCode(text);
    if (/^\d{10}$/.test(normalized)) {
      base.andWhere('s.national_code_hmac = :hmac', { hmac: nationalCodeHmac(normalized) });
    } else if (text) {
      base.andWhere('s.full_name LIKE :text', { text: `%${text}%` });
    }

    const grade = trimmed(query.grade);
    if (grade) {
      base.andWhere(
        `EXISTS (SELECT 1 FROM student_enrollments e JOIN classes c ON c.id = e.class_id
                  WHERE e.student_id = s.id AND e.status = 'active' AND c.grade = :grade)`,
        { grade }
      );
    }
    const workspaceId = trimmed(query.workspaceId);
    if (workspaceId) {
      base.andWhere(
        `EXISTS (SELECT 1 FROM student_enrollments e
                  WHERE e.student_id = s.id AND e.status = 'active' AND e.workspace_id = :workspaceId)`,
        { workspaceId }
      );
    }
    const school = trimmed(query.school);
    if (school) {
      base.andWhere(
        `EXISTS (SELECT 1 FROM student_enrollments e JOIN workspaces w ON w.id = e.workspace_id
                  WHERE e.student_id = s.id AND e.status = 'active' AND w.name LIKE :school)`,
        { school: `%${school}%` }
      );
    }
    const teacherId = trimmed(query.teacherId);
    if (teacherId) {
      base.andWhere(
        `EXISTS (SELECT 1 FROM student_enrollments e JOIN workspaces w ON w.id = e.workspace_id
                  WHERE e.student_id = s.id AND e.status = 'active' AND w.owner_user_id = :teacherId)`,
        { teacherId }
      );
    }
    const classId = trimmed(query.classId);
    if (classId) {
      base.andWhere(
        `EXISTS (SELECT 1 FROM student_enrollments e
                  WHERE e.student_id = s.id AND e.status = 'active' AND e.class_id = :classId)`,
        { classId }
      );
    }

    const countRows = await base
      .clone()
      .select('s.status', 'status')
      .addSelect('COUNT(*)::int', 'n')
      .groupBy('s.status')
      .getRawMany();
    const counts: Record<string, number> = { all: 0, active: 0, inactive: 0 };
    for (const row of countRows) {
      const value = Number(row.n) || 0;
      counts[row.status] = value;
      counts.all += value;
    }

    const status = trimmed(query.status);
    const qb = base.clone();
    if (['active', 'inactive'].includes(status)) qb.andWhere('s.status = :status', { status });

    const parsed = parsePagination(query, {
      sortable: {
        fullName: 's.full_name',
        status: 's.status',
        createdAt: 's.created_at',
        lastLoginAt: 's.last_login_at',
        updatedAt: 's.updated_at'
      },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      maxPageSize: options.maxPageSize
    });
    const total = await qb.clone().getCount();
    const students = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    if (!students.length) return Object.assign(pageResult([], total, parsed), { counts });

    const ids = students.map((row) => row.id);
    const [rows, photos] = await Promise.all([
      this.dataSource.query(
        `SELECT e.student_id, e.workspace_id, e.class_id, e.status,
                w.name AS workspace_name, w.owner_user_id, u.name AS teacher_name,
                c.name AS class_name, c.grade AS class_grade
           FROM student_enrollments e
           JOIN workspaces w ON w.id = e.workspace_id
           LEFT JOIN users u ON u.id = w.owner_user_id
           LEFT JOIN classes c ON c.id = e.class_id
          WHERE e.student_id = ANY($1::uuid[])
          ORDER BY e.created_at ASC`,
        [ids]
      ),
      this.dataSource.query(
        `SELECT student_id, updated_at FROM student_photos WHERE student_id = ANY($1::uuid[])`,
        [ids]
      )
    ]);
    const photoByStudent = new Map<string, Date>(photos.map((row: any) => [row.student_id, row.updated_at]));

    const items = students.map((student) => {
      const own = rows.filter((row: any) => row.student_id === student.id);
      const active = own.filter((row: any) => row.status === 'active');
      const workspaceIds = new Set(active.map((row: any) => row.workspace_id));
      const classIds = new Set(active.map((row: any) => row.class_id).filter(Boolean));
      const gradeValue = active.map((row: any) => row.class_grade).find((value: string) => !!value) || '';
      const schoolValue = active.map((row: any) => row.workspace_name).find((value: string) => !!value) || '';
      const teacherNames = Array.from(
        new Set(active.map((row: any) => row.teacher_name).filter((value: string) => !!value))
      );
      return {
        id: student.id,
        fullName: student.fullName,
        status: student.status,
        nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
        hasNationalCode: !!student.nationalCodeHmac,
        // Kept from the previous response for compatibility.
        enrollmentCount: active.length,
        teacherCount: workspaceIds.size,
        classCount: classIds.size,
        workspaceCount: workspaceIds.size,
        grade: gradeValue,
        school: schoolValue,
        teachers: teacherNames,
        hasPhoto: photoByStudent.has(student.id),
        photoUpdatedAt: photoByStudent.get(student.id) || null,
        profileCompleted: !!student.nationalCodeHmac && trimmed(student.fullName).length >= 2 && active.length > 0,
        lastLoginAt: student.lastLoginAt,
        createdAt: student.createdAt
      };
    });

    return Object.assign(pageResult(items, total, parsed), { counts });
  }

  // ---------------------------------------------------------------- profile

  /** `GET /admin/students/:id` — identity, relationships and real counts. */
  async detail(actorId: string, studentId: string) {
    const student = await this.requireStudent(actorId, studentId);
    const relationships = await this.enrollmentRows(student.id);
    const [photo, credential, activeSessions, educational, suspicious] = await Promise.all([
      this.dataSource.query(`SELECT updated_at FROM student_photos WHERE student_id = $1 LIMIT 1`, [student.id]),
      this.dataSource.getRepository(StudentCredential).findOne({ where: { studentId: student.id } }),
      this.sessions.count({
        where: { studentId: student.id, revokedAt: IsNull(), expiresAt: MoreThan(new Date()) }
      }),
      this.educationalOverview(student, relationships),
      this.suspiciousSignals(student, relationships)
    ]);

    const views = relationships.map((row) => this.relationshipView(row));
    const current = views.filter((row) => ['active', 'inactive', 'pending'].includes(row.status));
    const historical = views.filter((row) => ['rejected', 'removed'].includes(row.status));

    return {
      id: student.id,
      fullName: student.fullName,
      status: student.status,
      nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
      hasNationalCode: !!student.nationalCodeHmac,
      createdAt: student.createdAt,
      updatedAt: student.updatedAt,
      lastLoginAt: student.lastLoginAt,
      photo: { hasPhoto: photo.length > 0, updatedAt: photo.length ? photo[0].updated_at : null },
      profileCompleted:
        !!student.nationalCodeHmac && trimmed(student.fullName).length >= 2 && current.some((row) => row.status === 'active'),
      security: {
        activeSessions,
        hasCredential: !!credential,
        mustChangePassword: credential ? credential.mustChange === true : false,
        suspendedAt: student.suspendedAt,
        suspensionReason: student.suspensionReason || '',
        suspendedBy: student.suspendedBy
      },
      relationships: views,
      memberships: { current, historical },
      educational,
      suspicious
    };
  }

  /**
   * Real counts only, and only inside the workspaces the student belongs to.
   * Attempts are read by the student's own id, so another workspace's private
   * content can never be counted into this profile.
   */
  private async educationalOverview(student: Student, relationships: EnrollmentRow[]) {
    const workspaceIds = Array.from(new Set(relationships.map((row) => row.workspace_id)));
    if (student.workspaceId && !workspaceIds.includes(student.workspaceId)) workspaceIds.push(student.workspaceId);
    const classIds = Array.from(new Set(relationships.filter((row) => row.status === 'active' && row.class_id).map((row) => row.class_id as string)));
    const empty = { examAssignments: 0, examAttempts: 0, examAnswers: 0, gameAssignments: 0, gameAttempts: 0 };
    if (!workspaceIds.length) return empty;

    const [examAssignments, examAttempts, examAnswers, gameAssignments, gameAttempts] = await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS n FROM exam_assignments
          WHERE workspace_id = ANY($1::uuid[]) AND (student_id = $2 OR class_id = ANY($3::uuid[]))`,
        [workspaceIds, student.id, classIds]
      ),
      this.dataSource.query(`SELECT COUNT(*)::int AS n FROM exam_attempts WHERE student_id = $1`, [student.id]),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS n FROM exam_answers a
           JOIN exam_attempts t ON t.id = a.attempt_id
          WHERE t.student_id = $1`,
        [student.id]
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS n FROM game_assignments
          WHERE workspace_id = ANY($1::uuid[])
            AND (student_ids @> $2::jsonb OR class_ids ?| $3::text[])`,
        [workspaceIds, JSON.stringify([student.id]), classIds]
      ),
      this.dataSource.query(`SELECT COUNT(*)::int AS n FROM game_attempts WHERE student_id = $1`, [student.id])
    ]);

    const number = (rows: any[]) => Number(rows?.[0]?.n) || 0;
    return {
      examAssignments: number(examAssignments),
      examAttempts: number(examAttempts),
      examAnswers: number(examAnswers),
      gameAssignments: number(gameAssignments),
      gameAttempts: number(gameAttempts)
    };
  }

  /**
   * Non-destructive signals for the administrator: another identity with the
   * same display name, and memberships whose stored state no longer matches
   * the workspace or class they point at. Nothing here is changed automatically.
   */
  private async suspiciousSignals(student: Student, relationships: EnrollmentRow[]) {
    const duplicates = await this.dataSource.query(
      `SELECT id, full_name, national_code_last4, status, created_at
         FROM students
        WHERE id <> $1 AND lower(btrim(full_name)) = lower(btrim($2))
        ORDER BY created_at ASC
        LIMIT 10`,
      [student.id, student.fullName]
    );

    const issues: Array<{ enrollmentId: string; type: string; message: string }> = [];
    for (const row of relationships) {
      if (row.status === 'active' && row.workspace_status !== 'active') {
        issues.push({
          enrollmentId: row.id,
          type: 'workspace_inactive',
          message: 'عضویت فعال است اما فضای کاری فعال نیست.'
        });
      }
      if (row.status === 'active' && !row.class_id) {
        issues.push({ enrollmentId: row.id, type: 'missing_class', message: 'عضویت فعال بدون کلاس ثبت شده است.' });
      }
      if (row.status === 'active' && row.class_id && row.class_status === 'archived') {
        issues.push({
          enrollmentId: row.id,
          type: 'class_archived',
          message: 'عضویت فعال است اما کلاس آن بایگانی شده است.'
        });
      }
    }
    return {
      duplicateNames: duplicates.map((row: any) => ({
        id: row.id,
        fullName: row.full_name,
        nationalCodeMasked: maskNationalCode(row.national_code_last4),
        status: row.status,
        createdAt: row.created_at
      })),
      enrollmentIssues: issues
    };
  }

  /**
   * `GET /admin/students/:id/history` — this student's administrative trail,
   * filtered and paginated. Only allowlisted actions and safe metadata leave
   * the API; no other account's rows are ever selected.
   */
  async history(
    actorId: string,
    studentId: string,
    query: { category?: string; from?: string; to?: string; page?: string; pageSize?: string; sort?: string; order?: string } = {}
  ): Promise<PageResult<any>> {
    const student = await this.requireStudent(actorId, studentId);
    const qb = this.dataSource
      .getRepository(AuditEvent)
      .createQueryBuilder('a')
      .where('a.entity = :entity', { entity: 'student' })
      .andWhere('a.entity_id = :entityId', { entityId: student.id })
      .andWhere('a.action IN (:...actions)', { actions: HISTORY_ACTIONS });

    const category = trimmed(query.category);
    if (category && category !== 'all') {
      if (!HISTORY_CATEGORIES.includes(category as HistoryCategory)) {
        throw errors.validation('دستهٔ رویداد معتبر نیست.');
      }
      const allowed = HISTORY_ACTIONS.filter((action) => STUDENT_HISTORY_ACTIONS[action].category === category);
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
    const actors = actorIds.length ? await this.dataSource.getRepository(User).find({ where: { id: In(actorIds) } }) : [];
    const actorById = new Map(actors.map((actor) => [actor.id, actor.name]));

    const items = rows.map((row) => {
      const meta = STUDENT_HISTORY_ACTIONS[row.action] || { label: row.action, category: 'account' as HistoryCategory };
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

  /**
   * `GET /admin/students/:id/photo` — the only reader of the bytes. Every read
   * is audited with the administrator's identity; the image itself has no URL.
   */
  async photo(actorId: string, studentId: string, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const row = await this.dataSource.getRepository(StudentPhoto).findOne({ where: { studentId: student.id } });
    if (!row) throw errors.notFound('برای این دانش‌آموز تصویری ثبت نشده است.');
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.photo_viewed',
      entity: 'student',
      entityId: student.id,
      metadata: { bytes: row.standardizedSize },
      ip: meta.ip || ''
    });
    return { mime: row.standardizedMime, data: row.standardizedData };
  }

  // --------------------------------------------------------- relationships

  /** `POST /admin/students/:id/relationships/:enrollmentId/approve` */
  async approveRelationship(
    actorId: string,
    studentId: string,
    enrollmentId: string,
    classId: string | null,
    meta: Meta = {}
  ) {
    const student = await this.requireStudent(actorId, studentId);
    const enrollment = await this.requireEnrollment(student.id, enrollmentId);
    if (enrollment.status !== 'pending') throw errors.conflict('فقط درخواست عضویت در انتظار قابل تأیید است.');
    const workspace = await this.workspaces.findOne({ where: { id: enrollment.workspaceId } });
    if (!workspace || workspace.status !== 'active') throw errors.conflict('فضای کاری این درخواست فعال نیست.');
    const targetClass = await this.resolveClass(enrollment.workspaceId, classId || enrollment.classId);

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        StudentEnrollment,
        { id: enrollment.id },
        {
          status: 'active',
          classId: targetClass,
          approvedAt: new Date(),
          decidedBy: actorId,
          decidedAt: new Date(),
          decisionReason: '',
          updatedAt: new Date()
        }
      );
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.relationship.approved',
      entity: 'student',
      entityId: student.id,
      metadata: { enrollmentId: enrollment.id, workspaceId: enrollment.workspaceId, classId: targetClass },
      ip: meta.ip || ''
    });
    return { ok: true, status: 'active', classId: targetClass };
  }

  /** `POST /admin/students/:id/relationships/:enrollmentId/reject` */
  async rejectRelationship(actorId: string, studentId: string, enrollmentId: string, reason: unknown, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const enrollment = await this.requireEnrollment(student.id, enrollmentId);
    const note = requiredReason(reason);
    if (enrollment.status !== 'pending') throw errors.conflict('فقط درخواست عضویت در انتظار قابل رد است.');
    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        StudentEnrollment,
        { id: enrollment.id },
        {
          status: 'rejected',
          decidedBy: actorId,
          decidedAt: new Date(),
          decisionReason: note,
          updatedAt: new Date()
        }
      );
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.relationship.rejected',
      entity: 'student',
      entityId: student.id,
      metadata: { enrollmentId: enrollment.id, workspaceId: enrollment.workspaceId, reason: note },
      ip: meta.ip || ''
    });
    return { ok: true, status: 'rejected' };
  }

  /**
   * `POST /admin/students/:id/relationships/:enrollmentId/revoke`
   *
   * Ends exactly one membership. The student row, the other teachers'
   * memberships and every educational record stay as they are; only when this
   * was the last active membership do the student's sessions end, because no
   * workspace is left to act in.
   */
  async revokeRelationship(actorId: string, studentId: string, enrollmentId: string, reason: unknown, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const enrollment = await this.requireEnrollment(student.id, enrollmentId);
    const note = requiredReason(reason);
    if (!['active', 'inactive'].includes(enrollment.status)) {
      throw errors.conflict('فقط عضویت فعال یا غیرفعال قابل لغو است.');
    }

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        StudentEnrollment,
        { id: enrollment.id },
        {
          status: 'removed',
          revokedAt: new Date(),
          revokedBy: actorId,
          revokedScope: 'admin',
          revokeReason: note,
          updatedAt: new Date()
        }
      );
      // The legacy single-workspace pointer goes with the revoked membership,
      // so the old fallback can never re-open the workspace an administrator
      // removed the student from.
      await clearLegacyWorkspaceLink(tx, student.id, enrollment.workspaceId);
    });

    const remaining = await this.hasOtherActiveEnrollment(student.id, enrollment.id);
    const revokedSessions = remaining ? 0 : await this.revokeStudentSessions(student.id);

    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.relationship.revoked',
      entity: 'student',
      entityId: student.id,
      metadata: {
        enrollmentId: enrollment.id,
        workspaceId: enrollment.workspaceId,
        classId: enrollment.classId,
        reason: note,
        sessionsRevoked: revokedSessions
      },
      ip: meta.ip || ''
    });
    return { ok: true, status: 'removed', sessionsRevoked: revokedSessions };
  }

  /** `POST /admin/students/:id/relationships/:enrollmentId/restore` */
  async restoreRelationship(
    actorId: string,
    studentId: string,
    enrollmentId: string,
    classId: string | null,
    meta: Meta = {}
  ) {
    const student = await this.requireStudent(actorId, studentId);
    const enrollment = await this.requireEnrollment(student.id, enrollmentId);
    if (enrollment.status !== 'removed') throw errors.conflict('فقط عضویت لغوشده قابل بازگردانی است.');
    const workspace = await this.workspaces.findOne({ where: { id: enrollment.workspaceId } });
    if (!workspace || workspace.status !== 'active') throw errors.conflict('فضای کاری این عضویت فعال نیست.');
    const targetClass = await this.resolveClass(enrollment.workspaceId, classId || enrollment.classId);

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        StudentEnrollment,
        { id: enrollment.id },
        {
          status: 'active',
          classId: targetClass,
          approvedAt: enrollment.approvedAt || new Date(),
          restoredAt: new Date(),
          restoredBy: actorId,
          updatedAt: new Date()
        }
      );
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.relationship.restored',
      entity: 'student',
      entityId: student.id,
      metadata: { enrollmentId: enrollment.id, workspaceId: enrollment.workspaceId, classId: targetClass },
      ip: meta.ip || ''
    });
    return { ok: true, status: 'active', classId: targetClass };
  }

  /** `POST /admin/students/:id/relationships/:enrollmentId/class` */
  async moveClass(actorId: string, studentId: string, enrollmentId: string, classId: string, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const enrollment = await this.requireEnrollment(student.id, enrollmentId);
    if (!['active', 'inactive'].includes(enrollment.status)) {
      throw errors.conflict('انتقال کلاس فقط برای عضویت فعال یا غیرفعال ممکن است.');
    }
    const target = trimmed(classId);
    if (!target) throw errors.validation('کلاس مقصد را انتخاب کنید.');
    const targetClass = await this.resolveClass(enrollment.workspaceId, target);
    if (targetClass === enrollment.classId) return { ok: true, classId: targetClass, changed: false };

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        StudentEnrollment,
        { id: enrollment.id },
        { classId: targetClass, updatedAt: new Date() }
      );
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.relationship.moved',
      entity: 'student',
      entityId: student.id,
      metadata: {
        enrollmentId: enrollment.id,
        workspaceId: enrollment.workspaceId,
        fromClassId: enrollment.classId,
        toClassId: targetClass
      },
      ip: meta.ip || ''
    });
    return { ok: true, classId: targetClass, changed: true };
  }

  // ------------------------------------------------------- account actions

  /** `POST /admin/students/:id/suspend` — deactivate without deleting anything. */
  async suspend(actorId: string, studentId: string, reason: unknown, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const note = requiredReason(reason);
    if (student.status === 'inactive') throw errors.conflict('حساب دانش‌آموز از قبل غیرفعال است.');

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        Student,
        { id: student.id },
        {
          status: 'inactive',
          suspendedAt: new Date(),
          suspendedBy: actorId,
          suspensionReason: note,
          updatedAt: new Date()
        }
      );
    });
    const revokedSessions = await this.revokeStudentSessions(student.id);
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.suspended',
      entity: 'student',
      entityId: student.id,
      metadata: { reason: note, sessionsRevoked: revokedSessions },
      ip: meta.ip || ''
    });
    return { ok: true, status: 'inactive', sessionsRevoked: revokedSessions };
  }

  /** `POST /admin/students/:id/reactivate` */
  async reactivate(actorId: string, studentId: string, reason: unknown, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    if (student.status === 'active') throw errors.conflict('حساب دانش‌آموز از قبل فعال است.');
    const note = requiredReason(reason);
    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        Student,
        { id: student.id },
        {
          status: 'active',
          suspendedAt: null,
          suspendedBy: null,
          suspensionReason: '',
          updatedAt: new Date()
        }
      );
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.reactivated',
      entity: 'student',
      entityId: student.id,
      metadata: { reason: note },
      ip: meta.ip || ''
    });
    return { ok: true, status: 'active' };
  }

  /** `PATCH /admin/students/:id` — the display name is the only editable field. */
  async updateProfile(actorId: string, studentId: string, input: Record<string, unknown>, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const source = input && typeof input === 'object' ? input : {};
    const keys = Object.keys(source).filter((key) => (source as any)[key] !== undefined && (source as any)[key] !== null);
    if (!keys.length) throw errors.validation('هیچ فیلدی برای ویرایش ارسال نشده است.');
    const unexpected = keys.filter((key) => key !== 'fullName');
    if (unexpected.length) throw errors.validation('ویرایش این فیلدها مجاز نیست: ' + unexpected.join('، '));

    const fullName = trimmed(source.fullName);
    if (fullName.length < 2 || fullName.length > 160) throw errors.validation('نام دانش‌آموز باید بین ۲ تا ۱۶۰ نویسه باشد.');
    if (fullName === student.fullName) return { ok: true, changed: [] as string[] };

    await this.dataSource.transaction(async (tx) => {
      await tx.update(Student, { id: student.id }, { fullName, updatedAt: new Date() });
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.profile_updated',
      entity: 'student',
      entityId: student.id,
      metadata: { changes: [{ field: 'fullName', from: student.fullName.slice(0, 200), to: fullName.slice(0, 200) }] },
      ip: meta.ip || ''
    });
    return { ok: true, changed: ['fullName'] };
  }

  /**
   * `POST /admin/students/:id/national-code` — corrects a global identity.
   *
   * The code must be valid, must not belong to another student or to a teacher
   * account, and is written as HMAC + ciphertext + last four. Only the masked
   * value reaches the audit trail.
   */
  async correctNationalCode(actorId: string, studentId: string, nationalCode: unknown, meta: Meta = {}) {
    const student = await this.requireStudent(actorId, studentId);
    const code = assertNationalCode(nationalCode);
    const hmac = nationalCodeHmac(code);
    if (hmac === student.nationalCodeHmac) return { ok: true, changed: false, nationalCodeMasked: maskNationalCode(student.nationalCodeLast4) };

    const studentClash = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
    if (studentClash && studentClash.id !== student.id) {
      throw errors.conflict('این کد ملی متعلق به حساب دانش‌آموز دیگری است؛ تغییر انجام نشد.');
    }
    const teacherClash = await this.dataSource.getRepository(TeacherProfile).findOne({ where: { nationalCodeHmac: hmac } });
    if (teacherClash) throw errors.conflict('این کد ملی متعلق به حساب معلمی است؛ تغییر انجام نشد.');

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        Student,
        { id: student.id },
        {
          nationalCodeHmac: hmac,
          nationalCodeEnc: encryptNationalCode(code),
          nationalCodeLast4: lastFour(code),
          updatedAt: new Date()
        }
      );
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.student.national_code_changed',
      entity: 'student',
      entityId: student.id,
      metadata: { from: maskNationalCode(student.nationalCodeLast4), to: maskNationalCode(lastFour(code)) },
      ip: meta.ip || ''
    });
    return { ok: true, changed: true, nationalCodeMasked: maskNationalCode(lastFour(code)) };
  }

  // --------------------------------------------------- teacher ↔ students

  /**
   * `GET /admin/teachers/:id/students` — the students associated with one
   * teacher's workspaces. Read-only and permission-checked separately, so a
   * directory view never implies the manage permission.
   */
  async teacherStudents(actorId: string, teacherId: string, query: Record<string, string> = {}): Promise<PageResult<any>> {
    await this.admin.requirePermission(actorId, PERMISSIONS.USERS_VIEW);
    const teacher = await this.dataSource.getRepository(User).findOne({ where: { id: teacherId } });
    if (!teacher || teacher.isPlatformAdmin) throw errors.notFound('حساب معلم پیدا نشد.');

    const params: unknown[] = [teacher.id];
    const where: string[] = ['w.owner_user_id = $1', "e.status IN ('active','inactive')"];
    const text = trimmed(query.q);
    if (text) {
      const normalized = normalizeNationalCode(text);
      if (/^\d{10}$/.test(normalized)) {
        params.push(nationalCodeHmac(normalized));
        where.push(`s.national_code_hmac = $${params.length}`);
      } else {
        params.push(`%${text}%`);
        where.push(`s.full_name LIKE $${params.length}`);
      }
    }
    const status = trimmed(query.status);
    if (['active', 'inactive'].includes(status)) {
      params.push(status);
      where.push(`s.status = $${params.length}`);
    }
    const filter = where.join(' AND ');
    const from = `
      FROM student_enrollments e
      JOIN students s ON s.id = e.student_id
      JOIN workspaces w ON w.id = e.workspace_id
      LEFT JOIN classes c ON c.id = e.class_id
     WHERE ${filter}
    `;
    const countRows = await this.dataSource.query(`SELECT COUNT(DISTINCT s.id)::int AS n ${from}`, params);
    const total = Number(countRows?.[0]?.n) || 0;

    const parsed = parsePagination(query, {
      sortable: { fullName: 's.full_name', createdAt: 's.created_at', lastLoginAt: 's.last_login_at' },
      defaultSort: 'fullName',
      defaultOrder: 'ASC'
    });
    const rows = await this.dataSource.query(
      `SELECT s.id, s.full_name, s.status, s.national_code_last4, s.last_login_at, s.created_at,
              MIN(w.name) AS workspace_name, MIN(c.name) AS class_name, MIN(e.status) AS enrollment_status
       ${from}
       GROUP BY s.id
       ORDER BY ${parsed.column} ${parsed.order}
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      params.concat([parsed.take, parsed.skip])
    );

    const items = rows.map((row: any) => ({
      id: row.id,
      fullName: row.full_name,
      status: row.status,
      nationalCodeMasked: maskNationalCode(row.national_code_last4),
      workspaceName: row.workspace_name || '',
      className: row.class_name || '',
      enrollmentStatus: row.enrollment_status || '',
      lastLoginAt: row.last_login_at,
      createdAt: row.created_at
    }));
    return pageResult(items, total, parsed);
  }
}
