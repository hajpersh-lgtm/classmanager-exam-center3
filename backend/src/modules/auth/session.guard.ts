import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { RefreshSession, Student, User } from '../../database/entities';
import { sha256 } from './password';
import { errors } from '../../common/errors';
import { roleForUser } from '../admin/permissions';

const ACCESS_COOKIE = 'cmec_at';
const CSRF_COOKIE = 'cmec_csrf';

export const ALLOW_PENDING_PASSWORD_CHANGE_KEY = 'allow_pending_password_change';

/**
 * Opens a route to an account that still has to replace its initial password.
 * Only the routes needed to do that (and to end the session) may carry it; every
 * other teacher or admin route stays closed until the flag is cleared.
 */
export const AllowPendingPasswordChange = () => SetMetadata(ALLOW_PENDING_PASSWORD_CHANGE_KEY, true);

/**
 * Resolves the caller from a bearer token or the httpOnly access cookie, then
 * verifies the session against the database. Role and identity always come from
 * the server — a role flag in the browser is never consulted.
 *
 * Only the DataSource is injected so the guard can be used by any module.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly dataSource: DataSource,
    private readonly reflector: Reflector
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header: string = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const cookieToken = req.cookies ? req.cookies[ACCESS_COOKIE] : '';
    const token = bearer || cookieToken;
    if (!token) throw errors.unauthorized();

    if (!bearer && this.isMutating(req)) {
      const headerCsrf = String(req.headers['x-csrf-token'] || '');
      const cookieCsrf = String(req.cookies ? req.cookies[CSRF_COOKIE] || '' : '');
      if (!headerCsrf || !cookieCsrf || headerCsrf !== cookieCsrf) {
        throw errors.forbidden('توکن محافظت CSRF معتبر نیست. صفحه را دوباره بارگذاری کنید.');
      }
    }

    const sessions = this.dataSource.getRepository(RefreshSession);
    const session = await sessions.findOne({ where: { accessHash: sha256(token) } });
    if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
      throw errors.unauthorized('نشست شما منقضی شده است. دوباره وارد شوید.');
    }

    if (session.userId) {
      const user = await this.dataSource.getRepository(User).findOne({ where: { id: session.userId } });
      if (!user || user.status !== 'active') throw errors.unauthorized('حساب کاربری فعال نیست.');
      // A provisioned teacher signs in once with the password the platform
      // administrator set and may do nothing else until it replaces it. The
      // check lives here, at the single session choke point, so no teacher
      // section can be reached by a client that ignores the UI. The platform
      // administrator keeps its own gate (PermissionsGuard), which already
      // refuses every admin route while the bootstrap password is unchanged.
      if (user.mustChangePassword === true && user.isPlatformAdmin !== true) {
        const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_PASSWORD_CHANGE_KEY, [
          context.getHandler(),
          context.getClass()
        ]);
        if (!allowed) {
          throw errors.passwordChangeRequired('پیش از استفاده از سامانه، گذرواژه اولیه خود را تغییر دهید.');
        }
      }
      req.principal = {
        kind: 'user',
        userId: user.id,
        sessionId: session.id,
        role: roleForUser(user),
        isPlatformAdmin: user.isPlatformAdmin === true
      };
    } else if (session.studentId) {
      const student = await this.dataSource.getRepository(Student).findOne({ where: { id: session.studentId } });
      if (!student || student.status !== 'active') throw errors.unauthorized('حساب دانش‌آموز فعال نیست.');
      req.principal = {
        kind: 'student',
        studentId: student.id,
        workspaceId: student.workspaceId || undefined,
        sessionId: session.id,
        role: 'student'
      };
    } else {
      throw errors.unauthorized();
    }

    await sessions.update({ id: session.id }, { lastUsedAt: new Date() });
    return true;
  }

  private isMutating(req: any): boolean {
    return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  }
}
