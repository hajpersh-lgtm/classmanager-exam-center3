import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { AuthEventsService } from '../auth/auth-events.service';

/**
 * Active-session administration.
 *
 * A session is one row in `refresh_sessions`. Rotation replaces the row on every
 * refresh (the old one is stamped `revoked_at`), so the live rows are exactly
 * the devices a user is signed in on. This service lists them and revokes them;
 * it never selects, returns or logs `access_hash` or `refresh_hash`.
 *
 * Revocation is server-side only: `SessionGuard` re-reads the row on every
 * request, so a revoked session is refused on its very next call — hiding a row
 * in the browser would change nothing.
 */

export type AccountKind = 'user' | 'student';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * TypeORM answers `UPDATE … RETURNING` with `[rows, affectedCount]`, so the
 * affected rows live one level down. Normalising here keeps the revoked count
 * (and the "nothing left to revoke" check) honest.
 */
function returnedRows(result: unknown): any[] {
  if (!Array.isArray(result)) return [];
  return Array.isArray(result[0]) ? (result[0] as any[]) : (result as any[]);
}

function requiredReason(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

/**
 * A readable device label from the stored user agent. Only a small, fixed set
 * of product names is emitted; the raw agent is truncated and returned
 * separately for an administrator who needs the detail. Nothing here is a
 * credential.
 */
export function describeDevice(userAgent: unknown): { browser: string; os: string; mobile: boolean; label: string } {
  const raw = String(userAgent == null ? '' : userAgent).slice(0, 400);
  const browser = /Edg\//i.test(raw)
    ? 'Edge'
    : /OPR\//i.test(raw) || /Opera/i.test(raw)
      ? 'Opera'
      : /Firefox\//i.test(raw)
        ? 'Firefox'
        : /Chrome\//i.test(raw)
          ? 'Chrome'
          : /Safari\//i.test(raw)
            ? 'Safari'
            : raw
              ? 'مرورگر ناشناس'
              : 'نامشخص';
  const os = /Windows NT/i.test(raw)
    ? 'Windows'
    : /Android/i.test(raw)
      ? 'Android'
      : /iPhone|iPad|iPod/i.test(raw)
        ? 'iOS'
        : /Mac OS X/i.test(raw)
          ? 'macOS'
          : /Linux/i.test(raw)
            ? 'Linux'
            : '';
  const mobile = /Mobile|Android|iPhone|iPad/i.test(raw);
  return { browser, os, mobile, label: [browser, os].filter(Boolean).join(' · ') || 'نامشخص' };
}

function mapRow(row: any, currentSessionId: string) {
  const kind: AccountKind = row.user_id ? 'user' : 'student';
  const account = row.user_id
    ? {
        kind: 'user',
        id: row.user_id,
        name: row.user_name || '',
        email: row.user_email || '',
        role: row.is_platform_admin ? 'super_admin' : 'teacher'
      }
    : { kind: 'student', id: row.student_id, name: row.student_name || '', email: '', role: 'student' };
  return {
    id: row.id,
    kind,
    account,
    device: describeDevice(row.user_agent),
    userAgent: row.user_agent || '',
    ip: row.ip || '',
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    current: row.id === currentSessionId
  };
}

@Injectable()
export class SessionAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly events: AuthEventsService
  ) {}

  /**
   * Live sessions (not revoked, refresh still valid), newest first. A revoked
   * or expired session is history, not a session an administrator can manage.
   */
  async list(query: Record<string, string>, currentSessionId: string): Promise<PageResult<any>> {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 's.created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 25,
      maxPageSize: 100
    });

    const where: string[] = [`s.revoked_at IS NULL`, `s.refresh_expires_at > now()`];
    const params: unknown[] = [];

    const kind = String(query?.kind || '').trim();
    if (kind === 'user') where.push(`s.user_id IS NOT NULL`);
    else if (kind === 'student') where.push(`s.student_id IS NOT NULL`);

    const search = String(query?.q || '').trim().toLowerCase().slice(0, 120);
    if (search) {
      params.push(`%${search}%`);
      const at = `$${params.length}`;
      where.push(
        `(lower(coalesce(u.name, '')) LIKE ${at} OR lower(coalesce(u.email, '')) LIKE ${at}` +
          ` OR lower(coalesce(st.full_name, '')) LIKE ${at})`
      );
    }

    const fromClause = `FROM refresh_sessions s
      LEFT JOIN users u ON u.id = s.user_id
      LEFT JOIN students st ON st.id = s.student_id
      WHERE ${where.join(' AND ')}`;

    const counted = await this.dataSource.query(`SELECT count(*)::int AS n ${fromClause}`, params);
    const rows = await this.dataSource.query(
      `SELECT s.id, s.user_id, s.student_id, s.user_agent, s.ip, s.created_at, s.last_used_at, s.expires_at,
              u.name AS user_name, u.email AS user_email, u.is_platform_admin,
              st.full_name AS student_name
       ${fromClause}
       ORDER BY ${parsed.column} ${parsed.order}, s.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, parsed.take, parsed.skip]
    );
    return pageResult(
      (rows || []).map((row: any) => mapRow(row, currentSessionId)),
      Number(counted?.[0]?.n || 0),
      parsed
    );
  }

  /**
   * Revokes one session. The audit row is written in the same transaction as the
   * revocation, so the record and the effect can never disagree; the account's
   * own authentication history receives a `session.revoked` event afterwards.
   */
  async revokeOne(
    adminUserId: string,
    sessionId: string,
    reason: unknown,
    meta: { ip?: string; userAgent?: string }
  ) {
    const note = requiredReason(reason);
    const found = await this.dataSource.query(
      `SELECT id, user_id, student_id, revoked_at FROM refresh_sessions WHERE id = $1 LIMIT 1`,
      [sessionId]
    );
    const session = Array.isArray(found) ? found[0] : null;
    if (!session) throw errors.notFound('نشست مورد نظر پیدا نشد.');
    if (session.revoked_at) throw errors.conflict('این نشست قبلاً باطل شده است.');

    await this.dataSource.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE refresh_sessions SET revoked_at = now()
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [sessionId]
      );
      if (returnedRows(updated).length === 0) throw errors.conflict('این نشست قبلاً باطل شده است.');
      await this.audit.record(
        {
          actorUserId: adminUserId,
          action: 'admin.session.revoked',
          entity: 'refresh_session',
          entityId: sessionId,
          metadata: {
            reason: note,
            targetUserId: session.user_id || null,
            targetStudentId: session.student_id || null
          },
          ip: meta.ip || ''
        },
        tx
      );
    });

    await this.events.record({
      userId: session.user_id,
      studentId: session.student_id,
      eventType: 'session.revoked',
      outcome: 'success',
      reason: 'admin.revoked',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { count: 1, byAdmin: true }
    });

    return {
      revoked: 1,
      sessionId,
      account: { kind: session.user_id ? 'user' : 'student', id: session.user_id || session.student_id }
    };
  }

  /**
   * Revokes every live session of one account. Used after a compromise or when
   * an administrator wants a clean sign-out everywhere.
   */
  async revokeAllForAccount(
    adminUserId: string,
    kind: string,
    accountId: string,
    reason: unknown,
    meta: { ip?: string; userAgent?: string }
  ) {
    if (kind !== 'user' && kind !== 'student') throw errors.validation('نوع حساب معتبر نیست.');
    if (!UUID.test(String(accountId || ''))) throw errors.notFound('حساب مورد نظر پیدا نشد.');
    const note = requiredReason(reason);

    const table = kind === 'user' ? 'users' : 'students';
    const accountRows = await this.dataSource.query(`SELECT id FROM ${table} WHERE id = $1 LIMIT 1`, [accountId]);
    if (!Array.isArray(accountRows) || accountRows.length === 0) throw errors.notFound('حساب مورد نظر پیدا نشد.');

    const column = kind === 'user' ? 'user_id' : 'student_id';
    let count = 0;
    await this.dataSource.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE refresh_sessions SET revoked_at = now()
          WHERE ${column} = $1 AND revoked_at IS NULL AND refresh_expires_at > now()
          RETURNING id`,
        [accountId]
      );
      count = returnedRows(updated).length;
      if (count === 0) throw errors.conflict('نشست فعالی برای این حساب وجود ندارد.');
      await this.audit.record(
        {
          actorUserId: adminUserId,
          action: 'admin.session.revoked_all',
          entity: kind,
          entityId: accountId,
          metadata: {
            reason: note,
            targetKind: kind,
            targetUserId: kind === 'user' ? accountId : null,
            targetStudentId: kind === 'student' ? accountId : null,
            count
          },
          ip: meta.ip || ''
        },
        tx
      );
    });

    await this.events.record({
      userId: kind === 'user' ? accountId : null,
      studentId: kind === 'student' ? accountId : null,
      eventType: 'session.revoked',
      outcome: 'success',
      reason: 'admin.revoked',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { count, byAdmin: true }
    });

    return { revoked: count, account: { kind, id: accountId } };
  }
}
