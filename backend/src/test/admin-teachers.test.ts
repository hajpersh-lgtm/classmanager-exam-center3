import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Phase 4 — Super Admin teacher directory, profile, restricted edit and
 * administrative history, end to end against real PostgreSQL.
 *
 * Covered here:
 *  - access control for every new route (anonymous 401, teacher 403, forged
 *    role headers 403) and the platform-admin account being unreachable;
 *  - `GET /admin/teachers/:id`: real counts from existing tables, masked
 *    national code, and no hash/token/ciphertext in the response;
 *  - `PATCH /admin/teachers/:id`: scoped re-authentication first, then the
 *    field allowlist, uniqueness, before/after audit and no role change;
 *  - `GET /admin/teachers/:id/history`: pagination, category filter, only this
 *    account's events, and sanitised metadata;
 *  - mandatory reasons for suspend and soft delete, and data preservation;
 *  - directory search by username/school plus status counts;
 *  - CSV export honouring the search filter, with its audit row.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'admin-teachers-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'admin-teachers-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'admin-teachers-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec:cmec@localhost:55432/cmec_test';
const DB_NAME = `cmec_teachers_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('admin teacher directory — detail, edit, history and lifecycle', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
    return;
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  const state: { token: string; adminId: string; password: string } = {
    token: '',
    adminId: '',
    password: 'AdminTeachers123!'
  };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر معلمان', email: helpers.uniqueEmail('admin-teachers'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.adminId = created.body.user.id;
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  async function registerTeacher(name: string, options: { activate?: boolean } = {}) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('at-teacher');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    if (options.activate !== false) {
      await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    }
    return {
      id: registered.body.user.id as string,
      email,
      password,
      workspaceId: registered.body.workspace.id as string
    };
  }

  async function grant(scope: string): Promise<string> {
    const response = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.password, scope },
      state.token
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.token as string;
  }

  await bootstrapAdmin();

  // ------------------------------------------------------------ access control

  await t.test('new teacher routes refuse anonymous, teacher and forged roles', async () => {
    const teacher = await registerTeacher('Outsider Candidate');
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password });
    assert.equal(login.status, 201);
    const token = login.body.accessToken;

    for (const path of [
      `/admin/teachers/${teacher.id}`,
      `/admin/teachers/${teacher.id}/history`,
      `/admin/teachers/${teacher.id}`
    ]) {
      assert.equal((await helpers.api(ctx, 'GET', path)).status, 401, `anonymous GET ${path}`);
    }
    assert.equal((await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}`, undefined, token)).status, 403);
    assert.equal(
      (await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}`, undefined, token, { 'x-role': 'super_admin' })).status,
      403
    );
    assert.equal(
      (await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}`, undefined, token, { 'x-admin-role': 'super_admin' })).status,
      403
    );
    assert.equal(
      (await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}/history`, undefined, token, { 'x-role': 'super_admin' })).status,
      403
    );
    assert.equal(
      (await helpers.api(ctx, 'PATCH', `/admin/teachers/${teacher.id}`, { name: 'Hacked' }, token)).status,
      403
    );
  });

  await t.test('the platform-admin account is not addressable as a teacher', async () => {
    const detail = await helpers.api(ctx, 'GET', `/admin/teachers/${state.adminId}`, undefined, state.token);
    assert.equal(detail.status, 404, JSON.stringify(detail.body));
    const history = await helpers.api(ctx, 'GET', `/admin/teachers/${state.adminId}/history`, undefined, state.token);
    assert.equal(history.status, 404, JSON.stringify(history.body));
  });

  // -------------------------------------------------------------------- detail

  await t.test('detail returns real counts and never a secret', async () => {
    const teacher = await registerTeacher('Detail Owner');
    const workspaceId = teacher.workspaceId;

    const classroom = await ctx.dataSource.query(
      'INSERT INTO classes (workspace_id, name) VALUES ($1, $2) RETURNING id',
      [workspaceId, 'Detail Class']
    );
    for (let index = 0; index < 3; index += 1) {
      const student = await ctx.dataSource.query(
        'INSERT INTO students (workspace_id, class_id, full_name, status) VALUES ($1, $2, $3, $4) RETURNING id',
        [workspaceId, classroom[0].id, 'Detail Student ' + index, 'active']
      );
      await ctx.dataSource.query(
        'INSERT INTO student_enrollments (student_id, workspace_id, class_id, status) VALUES ($1, $2, $3, $4)',
        [student[0].id, workspaceId, classroom[0].id, 'active']
      );
    }
    await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
       VALUES ($1, 'mcq', $2::jsonb, 'active', 'shared', 'published')`,
      [workspaceId, JSON.stringify({ text: 'Shared detail question' })]
    );
    await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
       VALUES ($1, 'mcq', $2::jsonb, 'active', 'private', 'private')`,
      [workspaceId, JSON.stringify({ text: 'Private detail question' })]
    );
    await ctx.dataSource.query("INSERT INTO exams (workspace_id, title, status) VALUES ($1, 'Detail Exam', 'published')", [
      workspaceId
    ]);
    await ctx.dataSource.query(
      `INSERT INTO games (workspace_id, title, game_type, status, visibility)
       VALUES ($1, 'Detail Game', 'quiz', 'draft', 'private')`,
      [workspaceId]
    );
    await ctx.dataSource.query('UPDATE teacher_profiles SET username = $1, school_name = $2 WHERE user_id = $3', [
      'detail-owner',
      'دبیرستان نمونه',
      teacher.id
    ]);

    const response = await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}`, undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body;
    assert.equal(body.id, teacher.id);
    assert.equal(body.counts.classes, 1);
    assert.equal(body.counts.students, 3);
    assert.equal(body.counts.questions, 2);
    assert.equal(body.counts.sharedQuestions, 1);
    assert.equal(body.counts.exams, 1);
    assert.equal(body.counts.publishedExams, 1);
    assert.equal(body.counts.games, 1);
    assert.equal(body.counts.publishedGames, 0);
    assert.equal(body.profile.username, 'detail-owner');
    assert.equal(body.profile.schoolName, 'دبیرستان نمونه');
    assert.match(body.profile.nationalCodeMasked, /^\*{3}\d{4}$/);
    assert.equal(body.security.activeSessions, 0);

    const serialized = JSON.stringify(body);
    ['passwordHash', 'password_hash', 'nationalCodeEnc', 'national_code_enc', 'token_hash', 'accessHash', 'recovery'].forEach(
      (secret) => assert.equal(serialized.includes(secret), false, `the detail must not contain ${secret}`)
    );
  });

  // --------------------------------------------------------------- restricted edit

  await t.test('profile edit requires reauth, then enforces the allowlist and uniqueness', async () => {
    const teacher = await registerTeacher('Edit Candidate');
    const other = await registerTeacher('Edit Other');

    const noGrant = await helpers.api(ctx, 'PATCH', `/admin/teachers/${teacher.id}`, { name: 'نام تازه' }, state.token);
    assert.equal(noGrant.status, 403, JSON.stringify(noGrant.body));
    assert.equal(noGrant.body.error.code, 'REAUTH_REQUIRED');

    const token = await grant('teacher.profile');

    // Undeclared security fields never reach the handler.
    for (const payload of [{ isPlatformAdmin: true }, { status: 'active' }, { role: 'super_admin' }, { password: 'x' }]) {
      const rejected = await helpers.api(ctx, 'PATCH', `/admin/teachers/${teacher.id}`, payload, state.token, {
        'x-admin-reauth': token
      });
      assert.equal(rejected.status, 400, JSON.stringify(payload) + ' → ' + JSON.stringify(rejected.body));
    }

    // A duplicate email is a conflict, not a silent overwrite.
    const duplicate = await helpers.api(
      ctx,
      'PATCH',
      `/admin/teachers/${teacher.id}`,
      { email: other.email },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));

    const updated = await helpers.api(
      ctx,
      'PATCH',
      `/admin/teachers/${teacher.id}`,
      { name: 'نام ویرایش‌شده', schoolName: 'دبیرستان تازه', city: 'تهران' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.deepEqual(updated.body.changed.sort(), ['city', 'name', 'schoolName'].sort());

    const row = await ctx.dataSource.query('SELECT name, status, is_platform_admin FROM users WHERE id = $1', [teacher.id]);
    assert.equal(row[0].name, 'نام ویرایش‌شده');
    assert.equal(row[0].status, 'active', 'the edit never changes the account status');
    assert.equal(row[0].is_platform_admin, false, 'the edit never grants the platform role');
    const profile = await ctx.dataSource.query(
      'SELECT school_name, city FROM teacher_profiles WHERE user_id = $1',
      [teacher.id]
    );
    assert.equal(profile[0].school_name, 'دبیرستان تازه');
    assert.equal(profile[0].city, 'تهران');

    const audit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'admin.teacher.profile_updated' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1",
      [teacher.id]
    );
    assert.equal(audit.length, 1);
    const changes = audit[0].metadata.changes || [];
    const nameChange = changes.find((change: any) => change.field === 'name');
    assert.ok(nameChange, 'the audit row carries the before/after change');
    assert.equal(nameChange.to, 'نام ویرایش‌شده');
    assert.equal(JSON.stringify(audit[0].metadata).includes('password'), false);

    // Nothing changed → an explicit answer instead of a pointless audit row.
    const noop = await helpers.api(ctx, 'PATCH', `/admin/teachers/${teacher.id}`, { name: 'نام ویرایش‌شده' }, state.token, {
      'x-admin-reauth': token
    });
    assert.equal(noop.status, 200, JSON.stringify(noop.body));
    assert.deepEqual(noop.body.changed, []);
  });

  // --------------------------------------------------------------------- history

  await t.test('history is paginated, filtered and limited to this account', async () => {
    const teacher = await registerTeacher('History Candidate');
    const other = await registerTeacher('History Other');
    const profileGrant = await grant('teacher.profile');

    const approved = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/approve`, {}, state.token);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/admin/teachers/${teacher.id}`,
      { schoolName: 'مدرسهٔ تاریخچه' },
      state.token,
      { 'x-admin-reauth': profileGrant }
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const history = await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}/history?page=1&pageSize=10`, undefined, state.token);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    const actions = history.body.items.map((row: any) => row.action);
    assert.ok(actions.includes('auth.teacher.registered'));
    assert.ok(actions.includes('admin.teacher.approved'));
    assert.ok(actions.includes('admin.teacher.profile_updated'));
    assert.ok(history.body.total >= 3);
    assert.equal(history.body.pageSize, 10);
    assert.ok(history.body.items.every((row: any) => typeof row.label === 'string' && row.label.length > 0));
    const profileEvent = history.body.items.find((row: any) => row.action === 'admin.teacher.profile_updated');
    assert.deepEqual(profileEvent.metadata.fields, ['schoolName']);
    assert.equal(JSON.stringify(history.body).includes('password'), false);

    // The other account's events never appear in this history.
    assert.equal(actions.includes('admin.teacher.rejected'), false);
    const otherHistory = await helpers.api(ctx, 'GET', `/admin/teachers/${other.id}/history`, undefined, state.token);
    assert.equal(otherHistory.status, 200);
    const otherIds = otherHistory.body.items.map((row: any) => row.id);
    assert.equal(otherIds.some((id: string) => history.body.items.some((row: any) => row.id === id)), false);

    const securityOnly = await helpers.api(
      ctx,
      'GET',
      `/admin/teachers/${teacher.id}/history?category=security`,
      undefined,
      state.token
    );
    assert.equal(securityOnly.status, 200);
    assert.ok(securityOnly.body.items.every((row: any) => row.category === 'security'));

    const invalidCategory = await helpers.api(
      ctx,
      'GET',
      `/admin/teachers/${teacher.id}/history?category=everything`,
      undefined,
      state.token
    );
    assert.equal(invalidCategory.status, 422, JSON.stringify(invalidCategory.body));

    const paged = await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}/history?pageSize=1`, undefined, state.token);
    assert.equal(paged.body.items.length, 1);
    assert.ok(paged.body.totalPages >= 3);
    const capped = await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}/history?pageSize=9999`, undefined, state.token);
    assert.equal(capped.body.pageSize, 100);
  });

  // --------------------------------------------------------------- lifecycle

  await t.test('suspend and soft delete require a reason and preserve educational data', async () => {
    const teacher = await registerTeacher('Lifecycle Candidate');
    const workspaceId = teacher.workspaceId;
    const classroom = await ctx.dataSource.query(
      'INSERT INTO classes (workspace_id, name) VALUES ($1, $2) RETURNING id',
      [workspaceId, 'Kept Class']
    );
    const student = await ctx.dataSource.query(
      'INSERT INTO students (workspace_id, class_id, full_name, status) VALUES ($1, $2, $3, $4) RETURNING id',
      [workspaceId, classroom[0].id, 'Kept Student', 'active']
    );
    await ctx.dataSource.query(
      'INSERT INTO student_enrollments (student_id, workspace_id, class_id, status) VALUES ($1, $2, $3, $4)',
      [student[0].id, workspaceId, classroom[0].id, 'active']
    );

    const suspendGrant = await grant('teacher.suspend');
    const noReason = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/suspend`, {}, state.token, {
      'x-admin-reauth': suspendGrant
    });
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
    assert.equal(noReason.body.error.code, 'VALIDATION_FAILED');

    const suspended = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${teacher.id}/suspend`,
      { reason: 'تخلف آموزشی' },
      state.token,
      { 'x-admin-reauth': suspendGrant }
    );
    assert.equal(suspended.status, 201, JSON.stringify(suspended.body));
    const suspendAudit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'admin.teacher.suspended' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1",
      [teacher.id]
    );
    assert.equal(suspendAudit[0].metadata.reason, 'تخلف آموزشی');

    const reactivated = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/reactivate`, {}, state.token);
    assert.equal(reactivated.status, 201, JSON.stringify(reactivated.body));

    const deleteGrant = await grant('teacher.delete');
    const noDeleteReason = await helpers.api(ctx, 'DELETE', `/admin/teachers/${teacher.id}`, {}, state.token, {
      'x-admin-reauth': deleteGrant
    });
    assert.equal(noDeleteReason.status, 422, JSON.stringify(noDeleteReason.body));

    const removed = await helpers.api(
      ctx,
      'DELETE',
      `/admin/teachers/${teacher.id}`,
      { reason: 'درخواست خود معلم' },
      state.token,
      { 'x-admin-reauth': deleteGrant }
    );
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.status, 'deleted');
    assert.equal(removed.body.dataPreserved, true);

    const classes = await ctx.dataSource.query('SELECT count(*)::int AS n FROM classes WHERE workspace_id = $1', [workspaceId]);
    assert.equal(classes[0].n, 1, 'classes are preserved');
    const enrollments = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM student_enrollments WHERE workspace_id = $1',
      [workspaceId]
    );
    assert.equal(enrollments[0].n, 1, 'student memberships are preserved');

    const history = await helpers.api(ctx, 'GET', `/admin/teachers/${teacher.id}/history`, undefined, state.token);
    const actions = history.body.items.map((row: any) => row.action);
    assert.ok(actions.includes('admin.teacher.deleted'));
    const deletedEvent = history.body.items.find((row: any) => row.action === 'admin.teacher.deleted');
    assert.equal(deletedEvent.metadata.reason, 'درخواست خود معلم');
  });

  // ---------------------------------------------------------------- directory

  await t.test('directory search covers username and school, and counts every status', async () => {
    const teacher = await registerTeacher('Directory Search');
    await ctx.dataSource.query(
      'UPDATE teacher_profiles SET username = $1, school_name = $2 WHERE user_id = $3',
      ['searchable-teacher', 'دبیرستان جست‌وجو', teacher.id]
    );

    const byUsername = await helpers.api(ctx, 'GET', '/admin/teachers?q=searchable-teacher', undefined, state.token);
    assert.equal(byUsername.status, 200, JSON.stringify(byUsername.body));
    assert.equal(byUsername.body.items.length, 1);
    assert.equal(byUsername.body.items[0].id, teacher.id);
    assert.equal(byUsername.body.items[0].username, 'searchable-teacher');

    const bySchool = await helpers.api(ctx, 'GET', '/admin/teachers?q=' + encodeURIComponent('دبیرستان جست‌وجو'), undefined, state.token);
    assert.equal(bySchool.status, 200);
    assert.equal(bySchool.body.items.length, 1);

    const filtered = await helpers.api(ctx, 'GET', '/admin/teachers?status=pending&q=searchable-teacher', undefined, state.token);
    assert.equal(filtered.body.items.length, 0, 'the status filter still applies to the search result');
    assert.ok(filtered.body.counts.all >= 1, 'summary counts ignore the status filter but respect the search');
    assert.ok(typeof filtered.body.counts.pending === 'number');
    assert.ok(typeof filtered.body.counts.deleted === 'number');
  });

  await t.test('CSV export honours the search filter and records the export', async () => {
    const teacher = await registerTeacher('Csv Filter Target');
    await ctx.dataSource.query('UPDATE teacher_profiles SET username = $1 WHERE user_id = $2', ['csv-filter-target', teacher.id]);

    const response = await fetch(ctx.base + '/admin/export/teachers.csv?q=csv-filter-target', {
      headers: { authorization: `Bearer ${state.token}` }
    });
    assert.equal(response.status, 200);
    const csv = await response.text();
    assert.ok(csv.includes('csv-filter-target'), 'the matching teacher is exported');
    assert.ok(csv.includes('نام کاربری'), 'the username column is present');
    assert.equal(csv.includes('Directory Search'), false, 'non-matching teachers are excluded');

    const audit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'admin.export.teachers' ORDER BY created_at DESC LIMIT 1"
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.filters.hasSearch, true);
  });
});
