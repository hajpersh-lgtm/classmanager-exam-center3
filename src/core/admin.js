/*
 * Client-side view of the platform role.
 *
 * This module only decides what the interface shows. It is NOT an access
 * control: every admin operation is authorised again by the API from the
 * stored account, so tampering with these values changes nothing server-side.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const SUPER_ADMIN_ROLE = 'super_admin';
  const TEACHER_ROLE = 'teacher';
  const STUDENT_ROLE = 'student';

  const PERMISSION_LABELS = {
    'admin.overview.view': 'مشاهده نمای کلی سامانه',
    'admin.users.view': 'مشاهده اطلاعات مدیریتی کاربران',
    'admin.teachers.manage': 'مدیریت وضعیت حساب معلمان',
    'admin.students.manage': 'مدیریت وضعیت حساب دانش‌آموزان',
    'admin.workspaces.manage': 'مدیریت فضاهای کاری و مدارس',
    'admin.content.manage': 'مدیریت محتوای اشتراکی',
    'admin.reports.manage': 'رسیدگی به گزارش‌ها و تخلفات',
    'admin.auth_events.view': 'مشاهدهٔ رویدادهای احراز هویت',
    'admin.settings.manage': 'مدیریت تنظیمات عمومی سامانه'
  };

  function roleOf(session) {
    if (!session) return null;
    if (session.role) return session.role;
    if (session.kind === 'student') return STUDENT_ROLE;
    const user = session.user || {};
    if (user.role) return user.role;
    if (user.isPlatformAdmin === true) return SUPER_ADMIN_ROLE;
    return session.kind === 'user' ? TEACHER_ROLE : null;
  }

  function isSuperAdmin(session) {
    return roleOf(session) === SUPER_ADMIN_ROLE;
  }

  function permissions(session) {
    return session && Array.isArray(session.permissions) ? session.permissions : [];
  }

  function can(session, permission) {
    return permissions(session).indexOf(permission) !== -1;
  }

  function mustChangePassword(session) {
    if (!session) return false;
    if (session.mustChangePassword === true) return true;
    return !!(session.user && session.user.mustChangePassword === true);
  }

  function roleLabel(role) {
    if (role === SUPER_ADMIN_ROLE) return 'مدیر کل سامانه';
    if (role === STUDENT_ROLE) return 'دانش‌آموز';
    return 'معلم';
  }

  CM.admin = {
    SUPER_ADMIN_ROLE,
    TEACHER_ROLE,
    STUDENT_ROLE,
    PERMISSION_LABELS,
    roleOf,
    isSuperAdmin,
    permissions,
    can,
    mustChangePassword,
    roleLabel
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.admin;
})(typeof window !== 'undefined' ? window : globalThis);
