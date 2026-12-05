'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('./support/harness');

const admin = globalThis.CM.admin;

test('super admin role is detected from the server session shape', () => {
  assert.equal(admin.isSuperAdmin({ role: 'super_admin', kind: 'user' }), true);
  assert.equal(admin.isSuperAdmin({ kind: 'user', user: { isPlatformAdmin: true } }), true, 'legacy session shape still works');
  assert.equal(admin.isSuperAdmin({ role: 'teacher', kind: 'user' }), false);
  assert.equal(admin.isSuperAdmin({ role: 'student', kind: 'student' }), false);
  assert.equal(admin.isSuperAdmin(null), false);
});

test('permissions come from the session and never from a role name alone', () => {
  const session = { role: 'super_admin', permissions: ['admin.content.manage', 'admin.reports.manage'] };
  assert.equal(admin.can(session, 'admin.content.manage'), true);
  assert.equal(admin.can(session, 'admin.settings.manage'), false);
  assert.equal(admin.can({ role: 'super_admin' }, 'admin.content.manage'), false);
  assert.equal(admin.can({ role: 'teacher', permissions: [] }, 'admin.content.manage'), false);
});

test('forced password change is detected for the bootstrap account', () => {
  assert.equal(admin.mustChangePassword({ mustChangePassword: true }), true);
  assert.equal(admin.mustChangePassword({ user: { mustChangePassword: true } }), true);
  assert.equal(admin.mustChangePassword({ mustChangePassword: false }), false);
  assert.equal(admin.mustChangePassword({ role: 'super_admin' }), false);
});

test('every permission has a Persian label for the admin page', () => {
  for (const permission of Object.keys(admin.PERMISSION_LABELS)) {
    assert.match(permission, /^admin\./);
    assert.ok(admin.PERMISSION_LABELS[permission].length > 0);
  }
});
