import { Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { ClassRoom, StudentEnrollment } from '../../database/entities';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { maskNationalCode } from '../auth/national-code';
import { PlatformAdminService } from './admin.service';

/**
 * Super-admin class directory and roster.
 *
 * A class belongs to one teacher's workspace. This service reads every class
 * across the installation and can archive one, but it never moves a student,
 * deletes a class or edits its content: the teacher's own panel owns that. The
 * archive rule is the same one the teacher panel enforces — a class that still
 * holds an active or deactivated membership cannot be archived, because that
 * would leave the student pointing at a closed class.
 */

interface Meta {
  ip?: string;
}

function trimmed(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

@Injectable()
export class ClassAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService
  ) {}

  /**
   * `GET /admin/classes` — search by class/teacher/school, filter by workspace,
   * teacher, grade and status, with status counts and server-side paging.
   */
  async directory(
    actorId: string,
    query: Record<string, string> = {},
    options: { maxPageSize?: number } = {}
  ): Promise<PageResult<any> & { counts: Record<string, number> }> {
    await this.admin.requireSuperAdmin(actorId);
    const params: unknown[] = [];
    const where: string[] = [];
    const text = trimmed(query.q);
    if (text) {
      params.push(`%${text}%`);
      where.push(`(c.name LIKE $${params.length} OR w.name LIKE $${params.length} OR u.name LIKE $${params.length})`);
    }
    const workspaceId = trimmed(query.workspaceId);
    if (workspaceId) {
      params.push(workspaceId);
      where.push(`c.workspace_id = $${params.length}`);
    }
    const teacherId = trimmed(query.teacherId);
    if (teacherId) {
      params.push(teacherId);
      where.push(`w.owner_user_id = $${params.length}`);
    }
    const grade = trimmed(query.grade);
    if (grade) {
      params.push(grade);
      where.push(`c.grade = $${params.length}`);
    }
    const clause = where.length ? where.join(' AND ') : 'TRUE';
    const baseFrom = `
      FROM classes c
      JOIN workspaces w ON w.id = c.workspace_id
      LEFT JOIN users u ON u.id = w.owner_user_id
     WHERE ${clause}
    `;

    const countRows = await this.dataSource.query(
      `SELECT c.status AS status, COUNT(*)::int AS n ${baseFrom} GROUP BY c.status`,
      params
    );
    const counts: Record<string, number> = { all: 0, active: 0, archived: 0 };
    for (const row of countRows) {
      const value = Number(row.n) || 0;
      counts[row.status] = value;
      counts.all += value;
    }

    const status = trimmed(query.status);
    const pageParams = params.slice();
    let pageClause = clause;
    if (['active', 'archived'].includes(status)) {
      pageParams.push(status);
      pageClause = `${clause} AND c.status = $${pageParams.length}`;
    }

    const parsed = parsePagination(query, {
      sortable: {
        name: 'c.name',
        grade: 'c.grade',
        status: 'c.status',
        createdAt: 'c.created_at',
        studentCount: 'active_students'
      },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      maxPageSize: options.maxPageSize
    });
    const totalRows = await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM classes c JOIN workspaces w ON w.id = c.workspace_id
         LEFT JOIN users u ON u.id = w.owner_user_id WHERE ${pageClause}`,
      pageParams
    );
    const total = Number(totalRows?.[0]?.n) || 0;

    const rows = await this.dataSource.query(
      `SELECT c.id, c.name, c.subject, c.grade, c.status, c.created_at,
              w.id AS workspace_id, w.name AS workspace_name, w.slug AS workspace_slug, w.status AS workspace_status,
              w.owner_user_id, u.name AS teacher_name,
              COUNT(e.id) FILTER (WHERE e.status = 'active')::int AS active_students,
              COUNT(e.id) FILTER (WHERE e.status = 'inactive')::int AS inactive_students,
              COUNT(e.id) FILTER (WHERE e.status = 'pending')::int AS pending_students,
              COUNT(e.id)::int AS total_enrollments
         FROM classes c
         JOIN workspaces w ON w.id = c.workspace_id
         LEFT JOIN users u ON u.id = w.owner_user_id
         LEFT JOIN student_enrollments e ON e.class_id = c.id
        WHERE ${pageClause}
        GROUP BY c.id, w.id, u.id
        ORDER BY ${parsed.column} ${parsed.order}
        LIMIT $${pageParams.length + 1} OFFSET $${pageParams.length + 2}`,
      pageParams.concat([parsed.take, parsed.skip])
    );

    const items = rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      subject: row.subject || '',
      grade: row.grade || '',
      status: row.status,
      createdAt: row.created_at,
      workspace: {
        id: row.workspace_id,
        name: row.workspace_name,
        slug: row.workspace_slug,
        status: row.workspace_status
      },
      teacher: row.owner_user_id ? { id: row.owner_user_id, name: row.teacher_name || '' } : null,
      counts: {
        active: Number(row.active_students) || 0,
        inactive: Number(row.inactive_students) || 0,
        pending: Number(row.pending_students) || 0,
        total: Number(row.total_enrollments) || 0
      }
    }));
    return Object.assign(pageResult(items, total, parsed), { counts });
  }

  /** `GET /admin/classes/:id` — owner/workspace, roster, history and issues. */
  async detail(actorId: string, classId: string) {
    await this.admin.requireSuperAdmin(actorId);
    const rows = await this.dataSource.query(
      `SELECT c.id, c.name, c.subject, c.grade, c.status, c.created_at, c.updated_at,
              w.id AS workspace_id, w.name AS workspace_name, w.slug AS workspace_slug, w.status AS workspace_status,
              w.owner_user_id, u.name AS teacher_name, u.email AS teacher_email
         FROM classes c
         JOIN workspaces w ON w.id = c.workspace_id
         LEFT JOIN users u ON u.id = w.owner_user_id
        WHERE c.id = $1
        LIMIT 1`,
      [classId]
    );
    const row = rows[0];
    if (!row) throw errors.notFound('کلاس پیدا نشد.');

    const members = await this.dataSource.query(
      `SELECT e.id, e.student_id, e.workspace_id, e.class_id, e.status,
              e.requested_at, e.approved_at, e.decided_at, e.decision_reason,
              e.revoked_at, e.revoked_scope, e.revoke_reason, e.restored_at, e.created_at,
              s.full_name, s.status AS student_status, s.national_code_last4, s.last_login_at,
              db.name AS decided_by_name, rb.name AS revoked_by_name, rsb.name AS restored_by_name
         FROM student_enrollments e
         JOIN students s ON s.id = e.student_id
         LEFT JOIN users db ON db.id = e.decided_by
         LEFT JOIN users rb ON rb.id = e.revoked_by
         LEFT JOIN users rsb ON rsb.id = e.restored_by
        WHERE e.class_id = $1
        ORDER BY e.created_at DESC`,
      [row.id]
    );

    const view = (member: any) => ({
      enrollmentId: member.id,
      student: {
        id: member.student_id,
        fullName: member.full_name,
        status: member.student_status,
        nationalCodeMasked: maskNationalCode(member.national_code_last4),
        lastLoginAt: member.last_login_at
      },
      status: member.status,
      requestedAt: member.requested_at,
      approvedAt: member.approved_at,
      createdAt: member.created_at,
      decision: member.decided_at || member.decision_reason
        ? { by: member.decided_by_name || '', at: member.decided_at, reason: member.decision_reason || '' }
        : null,
      revocation: member.revoked_at
        ? {
            by: member.revoked_by_name || '',
            at: member.revoked_at,
            scope: member.revoked_scope || '',
            reason: member.revoke_reason || ''
          }
        : null,
      restoration: member.restored_at ? { by: member.restored_by_name || '', at: member.restored_at } : null
    });

    const roster = members.filter((member: any) => ['active', 'inactive', 'pending'].includes(member.status)).map(view);
    const history = members.filter((member: any) => ['rejected', 'removed'].includes(member.status)).map(view);

    const issues: Array<{ enrollmentId: string; type: string; message: string }> = [];
    for (const member of members) {
      if (member.workspace_id !== row.workspace_id) {
        issues.push({
          enrollmentId: member.id,
          type: 'workspace_mismatch',
          message: 'عضویت به فضای کاری دیگری اشاره می‌کند.'
        });
      }
      if (member.status === 'active' && row.workspace_status !== 'active') {
        issues.push({
          enrollmentId: member.id,
          type: 'workspace_inactive',
          message: 'عضویت فعال است اما فضای کاری فعال نیست.'
        });
      }
    }
    if (row.status === 'archived' && members.some((member: any) => ['active', 'inactive'].includes(member.status))) {
      issues.push({ enrollmentId: '', type: 'archived_with_students', message: 'کلاس بایگانی‌شده هنوز دانش‌آموز دارد.' });
    }

    return {
      id: row.id,
      name: row.name,
      subject: row.subject || '',
      grade: row.grade || '',
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      workspace: {
        id: row.workspace_id,
        name: row.workspace_name,
        slug: row.workspace_slug,
        status: row.workspace_status
      },
      teacher: row.owner_user_id ? { id: row.owner_user_id, name: row.teacher_name || '', email: row.teacher_email || '' } : null,
      counts: {
        active: roster.filter((item) => item.status === 'active').length,
        inactive: roster.filter((item) => item.status === 'inactive').length,
        pending: roster.filter((item) => item.status === 'pending').length,
        historical: history.length
      },
      roster,
      history,
      issues
    };
  }

  /**
   * `POST /admin/classes/:id/status` — active or archived only.
   *
   * The caller has already passed the scoped `class.status` re-authentication in
   * the controller. Archiving refuses while any active or deactivated student
   * still belongs to the class, mirroring the teacher panel's own rule.
   */
  async setStatus(actorId: string, classId: string, status: unknown, meta: Meta = {}) {
    await this.admin.requireSuperAdmin(actorId);
    const next = trimmed(status);
    if (!['active', 'archived'].includes(next)) throw errors.validation('وضعیت کلاس معتبر نیست.');

    const room = await this.dataSource.getRepository(ClassRoom).findOne({ where: { id: classId } });
    if (!room) throw errors.notFound('کلاس پیدا نشد.');
    if (room.status === next) return { ok: true, status: next, changed: false };

    if (next === 'archived') {
      const enrolled = await this.dataSource.getRepository(StudentEnrollment).count({
        where: { workspaceId: room.workspaceId, classId: room.id, status: In(['active', 'inactive']) }
      });
      if (enrolled > 0) {
        throw errors.conflict('این کلاس دانش‌آموز دارد؛ ابتدا دانش‌آموزان را به کلاس دیگری منتقل کنید.');
      }
    }

    await this.dataSource.transaction(async (tx) => {
      await tx.update(ClassRoom, { id: room.id }, { status: next, updatedAt: new Date() });
    });
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.class.status_changed',
      entity: 'class',
      entityId: room.id,
      metadata: { from: room.status, to: next },
      ip: meta.ip || ''
    });
    return { ok: true, status: next, changed: true };
  }
}
