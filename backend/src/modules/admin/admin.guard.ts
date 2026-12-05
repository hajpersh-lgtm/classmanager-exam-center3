import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { User } from '../../database/entities';
import { errors } from '../../common/errors';
import { Permission, SUPER_ADMIN_ROLE, roleHasPermission } from './permissions';

export const ADMIN_PERMISSIONS_KEY = 'admin_permissions';

/** Declares the platform permissions a route requires. */
export const RequirePermissions = (...permissions: Permission[]) => SetMetadata(ADMIN_PERMISSIONS_KEY, permissions);

/**
 * Server-side gate for every `/admin` route.
 *
 * The caller must already be authenticated by SessionGuard. The role and its
 * permissions are resolved from the database on each request — a role, header
 * or body value sent by the browser is never consulted.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly dataSource: DataSource,
    private readonly reflector: Reflector
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const principal = req.principal;
    if (!principal || principal.kind !== 'user' || !principal.userId) {
      throw errors.forbidden('این بخش فقط برای مدیر کل سامانه در دسترس است.');
    }

    const user = await this.dataSource.getRepository(User).findOne({ where: { id: principal.userId } });
    if (!user || user.status !== 'active' || user.isPlatformAdmin !== true) {
      throw errors.forbidden('این بخش فقط برای مدیر کل سامانه در دسترس است.');
    }
    // The bootstrap account must replace its initial password first. This is a
    // server-side rule, so an API client that ignores the browser's forced
    // change screen still cannot use the role.
    if (user.mustChangePassword === true) throw errors.passwordChangeRequired();

    const required =
      this.reflector.getAllAndOverride<Permission[]>(ADMIN_PERMISSIONS_KEY, [context.getHandler(), context.getClass()]) || [];
    for (const permission of required) {
      if (!roleHasPermission(SUPER_ADMIN_ROLE, permission)) {
        throw errors.forbidden('مجوز لازم برای این عملیات را ندارید.');
      }
    }

    req.adminUser = user;
    return true;
  }
}
