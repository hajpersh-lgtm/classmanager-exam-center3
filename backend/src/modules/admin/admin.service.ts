import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Question, QuestionReport, Student, User, Workspace } from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { hashSecret } from '../auth/password';
import { publicUser } from '../auth/public-user';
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
    private readonly audit: AuditService
  ) {}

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

  /** Read-only status for the controlled admin landing page. */
  async overview(userId: string) {
    const user = await this.requireSuperAdmin(userId);
    const [teachers, students, workspaces, sharedQuestions, pendingReports] = await Promise.all([
      this.users.createQueryBuilder('u').where('u.is_platform_admin = false').getCount(),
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
      stats: { teachers, students, workspaces, sharedQuestions, pendingReports },
      serverTime: new Date().toISOString(),
      version: config.version
    };
  }
}
