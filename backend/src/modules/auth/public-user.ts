import { User } from '../../database/entities';
import { roleForUser } from '../admin/permissions';

/**
 * The only user shape that may leave the API. Password hashes, bootstrap
 * secrets and internal flags never appear here; the role is derived on the
 * server from the stored account, never from the request.
 */
export function publicUser(user: User) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    status: user.status,
    role: roleForUser(user),
    isPlatformAdmin: user.isPlatformAdmin === true,
    mustChangePassword: user.mustChangePassword === true
  };
}
