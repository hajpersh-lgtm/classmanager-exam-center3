/**
 * Platform (super admin) role and permission catalog.
 *
 * The role is deliberately independent of workspace membership: a super admin
 * owns the whole Xdars installation and does not need to belong to a workspace.
 * Permissions are defined here, in code, so the future central panel can add
 * routes without reworking authentication. The role itself is stored on the
 * server (`users.is_platform_admin`) and is never accepted from a client.
 */
export const SUPER_ADMIN_ROLE = 'super_admin';
export const TEACHER_ROLE = 'teacher';
export const STUDENT_ROLE = 'student';

export const PERMISSIONS = {
  /** Read the central overview (counts, health, role). */
  OVERVIEW_VIEW: 'admin.overview.view',
  /** Read platform-wide user information. */
  USERS_VIEW: 'admin.users.view',
  /** Suspend or reactivate teacher accounts. */
  TEACHERS_MANAGE: 'admin.teachers.manage',
  /** Suspend or reactivate student accounts. */
  STUDENTS_MANAGE: 'admin.students.manage',
  /** Manage workspaces and schools. */
  WORKSPACES_MANAGE: 'admin.workspaces.manage',
  /** Publish, reject, restore or remove shared content. */
  CONTENT_MANAGE: 'admin.content.manage',
  /** Review question reports and moderation queues. */
  REPORTS_MANAGE: 'admin.reports.manage',
  /** Read the authentication event log (sign-ins, failures, revocations). */
  AUTH_EVENTS_VIEW: 'admin.auth_events.view',
  /** Read the platform-wide administrative audit trail. */
  AUDIT_VIEW: 'admin.audit.view',
  /** List and revoke account sessions. */
  SESSIONS_MANAGE: 'admin.sessions.manage',
  /** Manage global taxonomy and platform settings. */
  SETTINGS_MANAGE: 'admin.settings.manage',
  /** Read, assign, reply to and resolve teacher support tickets. */
  SUPPORT_MANAGE: 'admin.support.manage',
  /** Publish platform-wide announcements to teachers or administrators. */
  ANNOUNCEMENTS_MANAGE: 'admin.announcements.manage',
  /** Read the operational health centre, its diagnostics and incidents. */
  HEALTH_VIEW: 'admin.health.view',
  /** Read the backup centre, its history and metadata. */
  BACKUP_VIEW: 'admin.backup.view',
  /** Create a new full backup. */
  BACKUP_CREATE: 'admin.backup.create',
  /** Run integrity verification on an existing backup. */
  BACKUP_VERIFY: 'admin.backup.verify',
  /** Issue a short-lived download link for a verified backup. */
  BACKUP_DOWNLOAD: 'admin.backup.download',
  /** Restore a verified backup (also needs scoped re-authentication). */
  BACKUP_RESTORE: 'admin.backup.restore',
  /** Delete a backup and its archive. */
  BACKUP_DELETE: 'admin.backup.delete',
  /** Change retention policy and the automatic backup schedule. */
  BACKUP_SETTINGS: 'admin.backup.settings'
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const SUPER_ADMIN_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

/** Human-readable labels for the admin UI (Persian, RTL). */
export const PERMISSION_LABELS: Record<Permission, string> = {
  [PERMISSIONS.OVERVIEW_VIEW]: 'مشاهده نمای کلی سامانه',
  [PERMISSIONS.USERS_VIEW]: 'مشاهده اطلاعات مدیریتی کاربران',
  [PERMISSIONS.TEACHERS_MANAGE]: 'مدیریت وضعیت حساب معلمان',
  [PERMISSIONS.STUDENTS_MANAGE]: 'مدیریت وضعیت حساب دانش‌آموزان',
  [PERMISSIONS.WORKSPACES_MANAGE]: 'مدیریت فضاهای کاری و مدارس',
  [PERMISSIONS.CONTENT_MANAGE]: 'مدیریت محتوای اشتراکی',
  [PERMISSIONS.REPORTS_MANAGE]: 'رسیدگی به گزارش‌ها و تخلفات',
  [PERMISSIONS.AUTH_EVENTS_VIEW]: 'مشاهدهٔ رویدادهای احراز هویت',
  [PERMISSIONS.AUDIT_VIEW]: 'مشاهدهٔ گزارش حسابرسی سامانه',
  [PERMISSIONS.SESSIONS_MANAGE]: 'مدیریت نشست‌های فعال کاربران',
  [PERMISSIONS.SETTINGS_MANAGE]: 'مدیریت تنظیمات عمومی سامانه',
  [PERMISSIONS.SUPPORT_MANAGE]: 'رسیدگی به درخواست‌های پشتیبانی معلمان',
  [PERMISSIONS.ANNOUNCEMENTS_MANAGE]: 'انتشار اطلاعیه‌های عمومی سامانه',
  [PERMISSIONS.HEALTH_VIEW]: 'مشاهدهٔ مرکز سلامت و رخدادهای عملیاتی',
  [PERMISSIONS.BACKUP_VIEW]: 'مشاهدهٔ پشتیبان‌ها و تاریخچهٔ بازیابی',
  [PERMISSIONS.BACKUP_CREATE]: 'ایجاد پشتیبان کامل',
  [PERMISSIONS.BACKUP_VERIFY]: 'بررسی صحت و یکپارچگی پشتیبان',
  [PERMISSIONS.BACKUP_DOWNLOAD]: 'دریافت پشتیبان از طریق پیوند کوتاه‌مدت',
  [PERMISSIONS.BACKUP_RESTORE]: 'بازیابی داده از پشتیبان',
  [PERMISSIONS.BACKUP_DELETE]: 'حذف پشتیبان',
  [PERMISSIONS.BACKUP_SETTINGS]: 'تنظیم نگهداری و زمان‌بندی پشتیبان‌گیری'
};

export function roleForUser(user: { isPlatformAdmin?: boolean } | null | undefined): string {
  return user && user.isPlatformAdmin === true ? SUPER_ADMIN_ROLE : TEACHER_ROLE;
}

export function permissionsForRole(role: string | null | undefined): Permission[] {
  return role === SUPER_ADMIN_ROLE ? SUPER_ADMIN_PERMISSIONS.slice() : [];
}

export function roleHasPermission(role: string | null | undefined, permission: Permission): boolean {
  return permissionsForRole(role).includes(permission);
}
