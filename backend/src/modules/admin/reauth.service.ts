import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { sha256, verifySecret } from '../auth/password';
import { DbRateLimiter } from '../auth/rate-limit';
import crypto from 'node:crypto';

/**
 * Central re-authentication for sensitive administrator operations.
 *
 * A super admin signs in with a session like everyone else, but a destructive
 * operation (suspending or deleting an account) additionally requires the
 * current password. That proof is exchanged for a short-lived confirmation
 * token that is:
 *
 *  - bound to the administrator account and to one operation scope,
 *  - valid for a few minutes and revocable,
 *  - stored only as a SHA-256 hash (a leaked row cannot be replayed),
 *  - replaced when a newer confirmation for the same scope is issued,
 *  - rate-limited per account, so a stolen session cannot brute-force the
 *    password.
 *
 * The raw password and the raw token are never written to the audit log or any
 * other table; only the hash reaches the database.
 */
export const REAUTH_SCOPES = {
  TEACHER_SUSPEND: 'teacher.suspend',
  TEACHER_DELETE: 'teacher.delete',
  /** Editing a teacher's profile fields (name, email, school information). */
  TEACHER_PROFILE: 'teacher.profile',
  /** Issuing a one-time password-recovery token for a teacher account. */
  TEACHER_RECOVERY: 'teacher.recovery',
  /** Suspending or reactivating a global student account. */
  STUDENT_SUSPEND: 'student.suspend',
  /** Approving, rejecting, revoking, restoring or moving a membership. */
  STUDENT_RELATIONSHIP: 'student.relationship',
  /** Editing a student's display name. */
  STUDENT_PROFILE: 'student.profile',
  /** Correcting the global national-code identity of a student. */
  STUDENT_IDENTITY: 'student.identity',
  /** Archiving or reactivating a class. */
  CLASS_STATUS: 'class.status',
  /** Revoking or restoring a shared exam in the public bank. */
  EXAM_MODERATE: 'exam.moderate',
  /** Approving, rejecting, suspending, re-enabling or revoking a shared game. */
  GAME_MODERATE: 'game.moderate',
  /** Approving, rejecting, withdrawing or restoring a question-bank entry. */
  QUESTION_MODERATE: 'question.moderate',
  /** Reviewing a content report and deciding on the reported content. */
  REPORT_MANAGE: 'report.manage',
  /** Revoking an active session or every session of an account. */
  SESSION_REVOKE: 'session.revoke',
  /** Changing a teacher's AI quota limit, granting quota or issuing a refund. */
  AI_QUOTA: 'ai.quota',
  /** Changing AI task routing policies and provider credentials. */
  AI_ROUTING: 'ai.routing',
  AI_CREDENTIALS: 'ai.credentials',
  /** Changing a sensitive platform setting or a feature flag. */
  PLATFORM_SETTINGS: 'platform.settings',
  /** Deactivating a curriculum taxonomy entry. */
  TAXONOMY: 'taxonomy.manage',
  /** Publishing a platform-wide announcement to teachers or administrators. */
  ANNOUNCEMENT_PUBLISH: 'announcement.publish',
  /** Restoring application data from a verified backup. */
  BACKUP_RESTORE: 'backup.restore',
  /** Deleting a backup archive. */
  BACKUP_DELETE: 'backup.delete',
  /** Changing retention policy or the automatic backup schedule. */
  BACKUP_SETTINGS: 'backup.settings'
} as const;

export type ReauthScope = (typeof REAUTH_SCOPES)[keyof typeof REAUTH_SCOPES];

export const REAUTH_SCOPES_LIST: ReauthScope[] = Object.values(REAUTH_SCOPES);

/** How long one confirmation stays usable. */
export const REAUTH_TTL_MS = 10 * 60 * 1000;
/** Wrong-password attempts allowed per account inside the window. */
export const REAUTH_ATTEMPT_LIMIT = 5;
export const REAUTH_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export interface ReauthMeta {
  ip?: string;
}

export interface ReauthGrant {
  token: string;
  scope: ReauthScope;
  expiresAt: string;
  ttlSeconds: number;
}

@Injectable()
export class ReauthService {
  private readonly limiter: DbRateLimiter;

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {
    this.limiter = new DbRateLimiter(dataSource, REAUTH_ATTEMPT_LIMIT, REAUTH_ATTEMPT_WINDOW_MS);
  }

  /**
   * Validates the current password and returns a fresh confirmation token.
   * A wrong password is audited (action only — never the value) and leaves any
   * previous confirmation untouched.
   */
  async confirm(
    user: { id: string; passwordHash: string },
    scope: ReauthScope,
    password: unknown,
    meta: ReauthMeta = {}
  ): Promise<ReauthGrant> {
    const key = `reauth:${user.id}`;
    // Throws RATE_LIMITED once the account exceeds the attempt budget.
    await this.limiter.hit(key);

    if (!verifySecret(String(password || ''), user.passwordHash)) {
      await this.audit.record({
        actorUserId: user.id,
        action: 'admin.reauth.failed',
        entity: 'user',
        entityId: user.id,
        metadata: { scope },
        ip: meta.ip || ''
      });
      throw errors.reauthRequired('گذرواژه مدیر کل نادرست است.');
    }

    await this.limiter.reset(key);

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + REAUTH_TTL_MS);

    await this.dataSource.transaction(async (tx) => {
      // Only the newest confirmation per (user, scope) stays valid.
      await tx.query(
        `UPDATE admin_reauth_grants
            SET revoked_at = now()
          WHERE user_id = $1 AND scope = $2 AND revoked_at IS NULL`,
        [user.id, scope]
      );
      await tx.query(
        `INSERT INTO admin_reauth_grants (user_id, scope, token_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [user.id, scope, tokenHash, expiresAt]
      );
    });

    await this.audit.record({
      actorUserId: user.id,
      action: 'admin.reauth.granted',
      entity: 'user',
      entityId: user.id,
      metadata: { scope, expiresAt: expiresAt.toISOString() },
      ip: meta.ip || ''
    });

    return { token, scope, expiresAt: expiresAt.toISOString(), ttlSeconds: REAUTH_TTL_MS / 1000 };
  }

  /**
   * Throws REAUTH_REQUIRED unless the caller holds a live confirmation for this
   * exact account and scope. Used by every sensitive route before it acts.
   */
  async verify(userId: string, scope: ReauthScope, token: unknown): Promise<void> {
    const raw = String(token || '').trim();
    if (!TOKEN_PATTERN.test(raw)) throw errors.reauthRequired();
    const rows = await this.dataSource.query(
      `SELECT id FROM admin_reauth_grants
        WHERE user_id = $1 AND scope = $2 AND token_hash = $3
          AND revoked_at IS NULL AND expires_at > now()
        LIMIT 1`,
      [userId, scope, sha256(raw)]
    );
    if (!Array.isArray(rows) || rows.length === 0) throw errors.reauthRequired();
  }

  /** Invalidates every outstanding confirmation for an account. */
  async revokeAllForUser(userId: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE admin_reauth_grants SET revoked_at = now()
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
  }
}
