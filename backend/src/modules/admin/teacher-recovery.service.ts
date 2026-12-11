import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { AuthEventsService } from '../auth/auth-events.service';
import { hashSecret, randomToken, sha256, verifySecret } from '../auth/password';
import { PlatformAdminService } from './admin.service';

/**
 * Super-admin teacher password recovery.
 *
 * There is no email or SMS provider in this installation, so a teacher who has
 * lost their password cannot be reached automatically. Instead the platform
 * administrator issues a one-time recovery token and delivers it out of band;
 * the teacher spends it on the public reset page to choose a new password.
 *
 * Security properties:
 *  - issuing requires the super admin role AND a fresh, scope-bound re-auth
 *    confirmation (the route verifies `x-admin-reauth` before calling here);
 *  - the plaintext token is returned exactly once and only its SHA-256 hash is
 *    stored, so neither a database read nor an audit row can replay it;
 *  - the token is purpose-bound, single-use, short-lived, and issuing a new one
 *    revokes the previous outstanding token for that account;
 *  - the public reset route answers one generic error for an unknown, expired,
 *    spent or revoked token, and never discloses whether an account exists;
 *  - the token is consumed and the password written inside one transaction, so
 *    two concurrent requests cannot both succeed;
 *  - a successful reset revokes every refresh session of that account, and the
 *    teacher's own chosen password clears any forced-change flag — exactly like
 *    a normal password change, so no existing protection is weakened.
 */

export const TEACHER_RECOVERY_PURPOSE = 'teacher.password_reset';
/** How long one issued token stays usable. */
export const TEACHER_RECOVERY_TTL_MS = 30 * 60 * 1000;
/** The same floor `AuthService.changePassword` applies to teacher accounts. */
export const TEACHER_PASSWORD_MIN = 8;

/** Recovery only makes sense for an account that can actually sign in. */
const RECOVERABLE_STATUSES = ['active', 'suspended'];

interface Meta {
  ip?: string;
  userAgent?: string;
}

/**
 * TypeORM answers `UPDATE … RETURNING` with `[rows, affectedCount]` while a
 * SELECT answers with the rows themselves. Normalising here keeps the atomic
 * single-use check reading the same shape either way.
 */
function returnedRows(result: unknown): any[] {
  if (!Array.isArray(result)) return [];
  return Array.isArray(result[0]) ? (result[0] as any[]) : (result as any[]);
}

export interface IssuedRecovery {
  token: string;
  purpose: string;
  expiresAt: string;
  ttlSeconds: number;
  teacher: { id: string; name: string; email: string };
}

@Injectable()
export class TeacherRecoveryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly admin: PlatformAdminService,
    private readonly events: AuthEventsService
  ) {}

  /**
   * Creates a recovery token for one teacher. The caller has already proven the
   * super-admin role and the scoped re-authentication on the route; the role is
   * checked again here so the service is safe on its own.
   */
  async issue(actorId: string, teacherId: string, meta: Meta = {}): Promise<IssuedRecovery> {
    await this.admin.requireSuperAdmin(actorId);

    const rows = await this.dataSource.query(
      `SELECT id, name, email, status
         FROM users
        WHERE id = $1 AND is_platform_admin = false AND deleted_at IS NULL`,
      [teacherId]
    );
    const teacher = Array.isArray(rows) ? rows[0] : null;
    if (!teacher) throw errors.notFound('معلمی با این شناسه پیدا نشد.');
    if (!RECOVERABLE_STATUSES.includes(String(teacher.status))) {
      throw errors.conflict('بازیابی گذرواژه فقط برای حساب فعال یا تعلیق‌شده انجام می‌شود.');
    }

    const token = randomToken();
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + TEACHER_RECOVERY_TTL_MS);

    await this.dataSource.transaction(async (tx) => {
      // Only the newest token per (account, purpose) stays usable.
      await tx.query(
        `UPDATE teacher_recovery_tokens
            SET revoked_at = now()
          WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL AND revoked_at IS NULL`,
        [teacher.id, TEACHER_RECOVERY_PURPOSE]
      );
      await tx.query(
        `INSERT INTO teacher_recovery_tokens (user_id, purpose, token_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [teacher.id, TEACHER_RECOVERY_PURPOSE, tokenHash, expiresAt]
      );
    });

    // The token itself never reaches the audit log.
    await this.audit.record({
      actorUserId: actorId,
      action: 'admin.teacher.recovery.issued',
      entity: 'user',
      entityId: teacher.id,
      metadata: { purpose: TEACHER_RECOVERY_PURPOSE, expiresAt: expiresAt.toISOString() },
      ip: meta.ip || ''
    });

    return {
      token,
      purpose: TEACHER_RECOVERY_PURPOSE,
      expiresAt: expiresAt.toISOString(),
      ttlSeconds: TEACHER_RECOVERY_TTL_MS / 1000,
      teacher: { id: teacher.id, name: teacher.name, email: teacher.email }
    };
  }

  /**
   * Public: spends a recovery token and sets the new password. Every rejection
   * is the same generic error, and nothing about the token or the account is
   * echoed back.
   */
  async reset(token: unknown, newPassword: unknown, meta: Meta = {}): Promise<{ ok: true }> {
    const raw = String(token || '').trim();
    const password = String(newPassword || '');

    // The length rule is independent of the token, so it can be reported
    // clearly without revealing anything about the token or the account.
    if (password.length < TEACHER_PASSWORD_MIN) {
      throw errors.validation('گذرواژه جدید باید حداقل ۸ نویسه باشد.');
    }
    if (!raw || raw.length > 200) return this.fail('invalid', meta);

    const tokenHash = sha256(raw);
    const rows = await this.dataSource.query(
      `SELECT t.user_id, u.password_hash, u.status
         FROM teacher_recovery_tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1
          AND t.purpose = $2
          AND t.used_at IS NULL
          AND t.revoked_at IS NULL
          AND t.expires_at > now()
          AND u.is_platform_admin = false
          AND u.deleted_at IS NULL
        LIMIT 1`,
      [tokenHash, TEACHER_RECOVERY_PURPOSE]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return this.fail('invalid', meta);
    if (!RECOVERABLE_STATUSES.includes(String(row.status))) return this.fail('inactive', meta);
    if (verifySecret(password, row.password_hash)) {
      throw errors.validation('گذرواژه جدید باید با گذرواژه فعلی متفاوت باشد.');
    }

    const userId = String(row.user_id);
    // Hashing outside the transaction keeps the lock window short.
    const passwordHash = hashSecret(password);

    const spent = await this.dataSource.transaction(async (tx) => {
      // Atomic single use: a concurrent request re-evaluates this predicate
      // after the row lock is released and gets no row back.
      const consumed = await tx.query(
        `UPDATE teacher_recovery_tokens
            SET used_at = now()
          WHERE token_hash = $1
            AND purpose = $2
            AND used_at IS NULL
            AND revoked_at IS NULL
            AND expires_at > now()
          RETURNING user_id`,
        [tokenHash, TEACHER_RECOVERY_PURPOSE]
      );
      const used = returnedRows(consumed)[0];
      if (!used || String(used.user_id) !== userId) return null;

      const updated = await tx.query(
        `UPDATE users
            SET password_hash = $1, must_change_password = false, updated_at = now()
          WHERE id = $2 AND is_platform_admin = false AND deleted_at IS NULL
          RETURNING id`,
        [passwordHash, userId]
      );
      // The account disappeared or became a platform admin between the read
      // and the write: roll the token stamp back and answer generically.
      if (returnedRows(updated).length === 0) throw errors.recoveryInvalid();

      // A reset ends every open session: the old password may have been used
      // on a device the teacher no longer controls.
      const revoked = await tx.query(
        `UPDATE refresh_sessions
            SET revoked_at = now()
          WHERE user_id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [userId]
      );
      // Retire any other outstanding token for this account.
      await tx.query(
        `UPDATE teacher_recovery_tokens
            SET revoked_at = now()
          WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [userId]
      );
      return { sessionsRevoked: returnedRows(revoked).length };
    });

    if (!spent) return this.fail('replayed', meta);

    await this.audit.record({
      actorUserId: userId,
      action: 'auth.teacher.password.reset',
      entity: 'user',
      entityId: userId,
      metadata: { purpose: TEACHER_RECOVERY_PURPOSE, sessionsRevoked: spent.sessionsRevoked },
      ip: meta.ip || ''
    });
    await this.audit.record({
      actorUserId: null,
      action: 'admin.teacher.recovery.reset',
      entity: 'user',
      entityId: userId,
      metadata: { purpose: TEACHER_RECOVERY_PURPOSE },
      ip: meta.ip || ''
    });
    await this.audit.record({
      actorUserId: userId,
      action: 'auth.sessions.revoked',
      entity: 'user',
      entityId: userId,
      metadata: { reason: 'teacher.password.reset', count: spent.sessionsRevoked },
      ip: meta.ip || ''
    });
    // The account's own security history: a reset ended these sessions.
    await this.events.record({
      userId,
      eventType: 'session.revoked',
      outcome: 'success',
      reason: 'password.reset',
      ip: meta.ip || '',
      userAgent: meta.userAgent,
      metadata: { count: spent.sessionsRevoked }
    });

    return { ok: true };
  }

  /** Records a rejected attempt (never the token or password) and throws. */
  private async fail(reason: string, meta: Meta): Promise<never> {
    await this.audit.record({
      action: 'admin.teacher.recovery.failed',
      entity: 'user',
      entityId: '',
      metadata: { reason },
      ip: meta.ip || ''
    });
    throw errors.recoveryInvalid();
  }
}
