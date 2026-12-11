import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { csvCell, buildCsv } from '../modules/admin/csv-export.service';

/**
 * PR #B — management-center foundation, end to end against real PostgreSQL on
 * its own throwaway database.
 *
 * Covered here:
 *  - requireReauth: wrong password, scope isolation, expiry, revocation by a
 *    newer grant, failed-attempt limiting, and that only a token hash is stored;
 *  - pagination / sorting / filtering for teachers, students and questions,
 *    including the row cap and an injection-shaped sort key;
 *  - CSV export: permission checks, audit record, masked national code, no
 *    ciphertext/HMAC leak, and formula-injection neutralisation;
 *  - the read-only dashboard aggregates and alerts, matching the database;
 *  - activity feed: allowlisted actions only, no metadata and no student PII;
 *  - users.last_login_at: NULL until a successful sign-in, untouched by a
 *    failed one, and the migration rolls back and re-applies.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'admin-foundation-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'admin-foundation-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'admin-foundation-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec:cmec@localhost:55432/cmec_test';
const DB_NAME = `cmec_admin_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('admin foundation — reauth, pagination, export, analytics and last login', async (t) => {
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

  const state: { token: string; adminId: string; password: string } = { token: '', adminId: '', password: 'AdminFoundation123!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر بنیاد', email: helpers.uniqueEmail('admin-foundation'), password: 'BootstrapSecret12345!' },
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
    const email = helpers.uniqueEmail('af-teacher');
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

  await t.test('bootstrap creates the single super admin', async () => {
    await bootstrapAdmin();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, state.token);
    assert.equal(me.status, 200);
    assert.equal(me.body.role, 'super_admin');
    assert.equal(me.body.mustChangePassword, false);
  });

  // ------------------------------------------------------------------ reauth

  await t.test('requireReauth: missing, wrong and cross-scope confirmations are refused', async () => {
    const teacher = await registerTeacher('Reauth Candidate');

    const missing = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/suspend`, {}, state.token);
    assert.equal(missing.status, 403, JSON.stringify(missing.body));
    assert.equal(missing.body.error.code, 'REAUTH_REQUIRED');

    const wrong = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: 'definitely-wrong-password', scope: 'teacher.suspend' },
      state.token
    );
    assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
    assert.equal(wrong.body.error.code, 'REAUTH_REQUIRED');
    // The wrong attempt is audited without the attempted value.
    const failed = await ctx.dataSource.query(
      "SELECT metadata::text AS metadata FROM audit_events WHERE action = 'admin.reauth.failed' ORDER BY created_at DESC LIMIT 1"
    );
    assert.equal(failed.length, 1);
    assert.equal(failed[0].metadata.includes('definitely-wrong-password'), false);

    const stillActive = await ctx.dataSource.query('SELECT status FROM users WHERE id = $1', [teacher.id]);
    assert.equal(stillActive[0].status, 'active', 'a refused confirmation changes nothing');

    const grant = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.password, scope: 'teacher.suspend' },
      state.token
    );
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    assert.match(grant.body.token, /^[a-f0-9]{64}$/);

    // The raw token is never stored — only its hash.
    const stored = await ctx.dataSource.query('SELECT token_hash FROM admin_reauth_grants ORDER BY created_at DESC LIMIT 1');
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].token_hash, grant.body.token);
    assert.match(stored[0].token_hash, /^[a-f0-9]{64}$/);
    const replay = await ctx.dataSource.query('SELECT id FROM admin_reauth_grants WHERE token_hash = $1', [grant.body.token]);
    assert.equal(replay.length, 0);

    // A suspend confirmation cannot delete.
    const wrongScope = await helpers.api(ctx, 'DELETE', `/admin/teachers/${teacher.id}`, undefined, state.token, {
      'x-admin-reauth': grant.body.token
    });
    assert.equal(wrongScope.status, 403, JSON.stringify(wrongScope.body));
    assert.equal(wrongScope.body.error.code, 'REAUTH_REQUIRED');
  });

  await t.test('requireReauth: expiry, replacement and failed-attempt limiting', async () => {
    const teacher = await registerTeacher('Reauth Expiry');

    const first = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.password, scope: 'teacher.suspend' },
      state.token
    );
    assert.equal(first.status, 201);

    // A newer confirmation for the same scope revokes the older one.
    const second = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.password, scope: 'teacher.suspend' },
      state.token
    );
    assert.equal(second.status, 201);
    const oldToken = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/suspend`, {}, state.token, {
      'x-admin-reauth': first.body.token
    });
    assert.equal(oldToken.status, 403, JSON.stringify(oldToken.body));

    // Expiry: a grant whose window has passed is refused.
    await ctx.dataSource.query(
      "UPDATE admin_reauth_grants SET expires_at = now() - interval '1 minute' WHERE user_id = $1 AND revoked_at IS NULL",
      [state.adminId]
    );
    const expired = await helpers.api(ctx, 'POST', `/admin/teachers/${teacher.id}/suspend`, {}, state.token, {
      'x-admin-reauth': second.body.token
    });
    assert.equal(expired.status, 403, JSON.stringify(expired.body));
    assert.equal(expired.body.error.code, 'REAUTH_REQUIRED');

    // Five wrong passwords exhaust the account's budget; the sixth is limited.
    await helpers.resetAuthLimits(ctx);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const wrong = await helpers.api(
        ctx,
        'POST',
        '/admin/reauth',
        { password: 'wrong-' + attempt, scope: 'teacher.suspend' },
        state.token
      );
      assert.equal(wrong.status, 403, `attempt ${attempt}: ${JSON.stringify(wrong.body)}`);
    }
    const limited = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: 'wrong-6', scope: 'teacher.suspend' },
      state.token
    );
    assert.equal(limited.status, 429, JSON.stringify(limited.body));
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    await helpers.resetAuthLimits(ctx);

    // A fresh, correct confirmation still works and suspends the account.
    const grant = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.password, scope: 'teacher.suspend' },
      state.token
    );
    assert.equal(grant.status, 201);
    const suspended = await helpers.api(
      ctx,
      'POST',
      `/admin/teachers/${teacher.id}/suspend`,
      { reason: 'دلیل آزمایشی تعلیق' },
      state.token,
      { 'x-admin-reauth': grant.body.token }
    );
    assert.equal(suspended.status, 201, JSON.stringify(suspended.body));
    assert.equal(suspended.body.status, 'suspended');
  });

  await t.test('requireReauth: anonymous and teacher callers are refused', async () => {
    const teacher = await registerTeacher('Reauth Outsider');
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password });
    assert.equal(login.status, 201);
    const asTeacher = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: teacher.password, scope: 'teacher.suspend' },
      login.body.accessToken
    );
    assert.equal(asTeacher.status, 403, JSON.stringify(asTeacher.body));
    assert.equal(
      (await helpers.api(ctx, 'POST', '/admin/reauth', { password: state.password, scope: 'teacher.suspend' })).status,
      401
    );
  });

  // -------------------------------------------------------------- pagination

  await t.test('teacher list paginates, sorts and caps the page size', async () => {
    const names = ['Paging A', 'Paging B', 'Paging C', 'Paging D', 'Paging E', 'Paging F', 'Paging G'];
    for (const name of names) await registerTeacher(name);

    const first = await helpers.api(
      ctx,
      'GET',
      '/admin/teachers?page=1&pageSize=3&sort=name&order=asc',
      undefined,
      state.token
    );
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.page, 1);
    assert.equal(first.body.pageSize, 3);
    assert.ok(first.body.total >= 7, 'total counts every matching teacher, not the page');
    assert.ok(first.body.totalPages >= 3);
    assert.equal(first.body.items.length, 3);
    const sorted = first.body.items.map((row: any) => row.name);
    assert.deepEqual(sorted, sorted.slice().sort((a: string, b: string) => a.localeCompare(b)));

    const second = await helpers.api(
      ctx,
      'GET',
      '/admin/teachers?page=2&pageSize=3&sort=name&order=asc',
      undefined,
      state.token
    );
    assert.equal(second.body.page, 2);
    assert.notEqual(second.body.items[0].id, first.body.items[0].id);

    // A sort key outside the allowlist is ignored instead of reaching SQL.
    const injection = await helpers.api(
      ctx,
      'GET',
      '/admin/teachers?sort=' + encodeURIComponent('name;DROP TABLE users') + '&pageSize=2',
      undefined,
      state.token
    );
    assert.equal(injection.status, 200, JSON.stringify(injection.body));
    assert.equal(injection.body.items.length, 2);

    // The requested page size is capped.
    const capped = await helpers.api(ctx, 'GET', '/admin/teachers?pageSize=9999', undefined, state.token);
    assert.equal(capped.status, 200);
    assert.equal(capped.body.pageSize, 100);
  });

  await t.test('student and question lists use the same envelope', async () => {
    const teacher = await registerTeacher('Directory Owner');
    const workspace = await ctx.dataSource.query(
      'INSERT INTO workspaces (name, slug, type, status) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Directory Workspace', 'directory-' + randomBytes(3).toString('hex'), 'teacher', 'active']
    );
    const workspaceId = workspace[0].id;
    for (let index = 0; index < 5; index += 1) {
      await ctx.dataSource.query(
        'INSERT INTO students (workspace_id, full_name, status) VALUES ($1, $2, $3)',
        [workspaceId, 'Directory Student ' + index, 'active']
      );
      await ctx.dataSource.query(
        `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
         VALUES ($1, 'mcq', $2::jsonb, 'active', 'private', 'private')`,
        [workspaceId, JSON.stringify({ text: 'Directory question ' + index })]
      );
    }

    const students = await helpers.api(ctx, 'GET', '/admin/students?page=1&pageSize=2&sort=fullName&order=asc', undefined, state.token);
    assert.equal(students.status, 200, JSON.stringify(students.body));
    assert.equal(students.body.items.length, 2);
    assert.ok(students.body.total >= 5);
    assert.ok(students.body.totalPages >= 3);

    const questions = await helpers.api(ctx, 'GET', '/admin/questions?page=1&pageSize=2&sort=updatedAt&order=desc', undefined, state.token);
    assert.equal(questions.status, 200, JSON.stringify(questions.body));
    assert.equal(questions.body.items.length, 2);
    assert.ok(questions.body.total >= 5);
    assert.ok(Array.isArray(questions.body.items));
    assert.ok(teacher.workspaceId);
  });

  // -------------------------------------------------------------------- csv

  await t.test('csv cell neutralises formula injection and quoting', () => {
    assert.equal(csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(csvCell('+1'), "'+1");
    assert.equal(csvCell('-1'), "'-1");
    assert.equal(csvCell('@cmd'), "'@cmd");
    assert.equal(csvCell('safe'), 'safe');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('a"b'), '"a""b"');
    const built = buildCsv([{ key: 'a', label: 'A' }], [{ a: '=1+1' }], 10);
    assert.ok(built.csv.startsWith('\uFEFF'), 'the CSV carries a UTF-8 BOM');
    assert.ok(built.csv.includes("'=1+1"));
    assert.equal(built.rowCount, 1);
  });

  await t.test('teacher export is authorised, audited and injection-safe', async () => {
    const target = await registerTeacher('Formula Target');
    await ctx.dataSource.query('UPDATE users SET name = $1 WHERE id = $2', ['=SUM(A1:A2)', target.id]);

    const response = await fetch(ctx.base + '/admin/export/teachers.csv', {
      headers: { authorization: `Bearer ${state.token}` }
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/csv/);
    assert.match(response.headers.get('content-disposition') || '', /teachers\.csv/);
    const csv = await response.text();
    assert.ok(csv.includes("'=SUM(A1:A2)"), 'the formula is prefixed and never executed');
    assert.equal(csv.includes('\r\n=SUM'), false);
    assert.equal(csv.includes(',=SUM'), false);

    const audit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'admin.export.teachers' ORDER BY created_at DESC LIMIT 1"
    );
    assert.equal(audit.length, 1);
    assert.ok(audit[0].metadata.rows >= 1);

    // Only a super admin may export.
    const teacherLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: target.email, password: target.password });
    assert.equal(teacherLogin.status, 201);
    assert.equal(
      (await helpers.api(ctx, 'GET', '/admin/export/teachers.csv', undefined, teacherLogin.body.accessToken)).status,
      403
    );
    assert.equal((await helpers.api(ctx, 'GET', '/admin/export/teachers.csv')).status, 401);
  });

  await t.test('student export masks the national code and never leaks ciphertext', async () => {
    const workspace = await ctx.dataSource.query(
      'INSERT INTO workspaces (name, slug, type, status) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Export Workspace', 'export-' + randomBytes(3).toString('hex'), 'teacher', 'active']
    );
    await ctx.dataSource.query(
      `INSERT INTO students (workspace_id, full_name, status, national_code_last4, national_code_enc, national_code_hmac)
       VALUES ($1, $2, 'active', '9876', 'ENC-SECRET-VALUE', 'HMAC-SECRET-VALUE')`,
      [workspace[0].id, 'Masked Student']
    );

    const response = await fetch(ctx.base + '/admin/export/students.csv', {
      headers: { authorization: `Bearer ${state.token}` }
    });
    assert.equal(response.status, 200);
    const csv = await response.text();
    assert.ok(csv.includes('9876'), 'the masked last four digits are present');
    assert.equal(csv.includes('ENC-SECRET-VALUE'), false);
    assert.equal(csv.includes('HMAC-SECRET-VALUE'), false);
    assert.equal(/\b\d{10}\b/.test(csv), false, 'no full national code appears');

    const audit = await ctx.dataSource.query(
      "SELECT metadata FROM audit_events WHERE action = 'admin.export.students' ORDER BY created_at DESC LIMIT 1"
    );
    assert.equal(audit.length, 1);
  });

  // -------------------------------------------------------------- dashboard

  await t.test('dashboard aggregates real counts and returns matching alerts', async () => {
    const teacher = await registerTeacher('Dashboard Owner');
    const pending = await registerTeacher('Dashboard Pending', { activate: false });
    const workspace = await ctx.dataSource.query(
      'INSERT INTO workspaces (name, slug, type, status) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Dashboard Workspace', 'dashboard-' + randomBytes(3).toString('hex'), 'teacher', 'active']
    );
    const workspaceId = workspace[0].id;
    const classroom = await ctx.dataSource.query(
      'INSERT INTO classes (workspace_id, name) VALUES ($1, $2) RETURNING id',
      [workspaceId, 'Dashboard Class']
    );
    const student = await ctx.dataSource.query(
      'INSERT INTO students (workspace_id, class_id, full_name, status) VALUES ($1, $2, $3, $4) RETURNING id',
      [workspaceId, classroom[0].id, 'Dashboard Student', 'active']
    );
    const studentId = student[0].id;

    // Two published shared questions, one private active, one archived.
    for (let index = 0; index < 2; index += 1) {
      await ctx.dataSource.query(
        `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
         VALUES ($1, 'mcq', $2::jsonb, 'active', 'shared', 'published')`,
        [workspaceId, JSON.stringify({ text: 'Published question ' + index })]
      );
    }
    await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
       VALUES ($1, 'mcq', $2::jsonb, 'active', 'private', 'private')`,
      [workspaceId, JSON.stringify({ text: 'Private question' })]
    );
    await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
       VALUES ($1, 'mcq', $2::jsonb, 'archived', 'private', 'private')`,
      [workspaceId, JSON.stringify({ text: 'Archived question' })]
    );

    const exam = await ctx.dataSource.query(
      "INSERT INTO exams (workspace_id, title, status) VALUES ($1, 'Dashboard Exam', 'published') RETURNING id",
      [workspaceId]
    );
    await ctx.dataSource.query("INSERT INTO exams (workspace_id, title, status) VALUES ($1, 'Draft Exam', 'draft')", [workspaceId]);
    const examId = exam[0].id;

    await ctx.dataSource.query(
      `INSERT INTO games (workspace_id, title, game_type, status, visibility, publication_state)
       VALUES ($1, 'Published Game', 'quiz', 'published', 'shared', 'active')`,
      [workspaceId]
    );
    await ctx.dataSource.query(
      `INSERT INTO games (workspace_id, title, game_type, status, visibility)
       VALUES ($1, 'Draft Game', 'quiz', 'draft', 'private')`,
      [workspaceId]
    );

    const assignment = await ctx.dataSource.query(
      'INSERT INTO exam_assignments (workspace_id, exam_id, class_id) VALUES ($1, $2, $3) RETURNING id',
      [workspaceId, examId, classroom[0].id]
    );
    const assignmentId = assignment[0].id;
    const attempt = await ctx.dataSource.query(
      `INSERT INTO exam_attempts (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, snapshot)
       VALUES ($1, $2, $3, $4, 'submitted', now(), now(), '{}'::jsonb) RETURNING id`,
      [workspaceId, assignmentId, examId, studentId]
    );
    const secondAssignment = await ctx.dataSource.query(
      'INSERT INTO exam_assignments (workspace_id, exam_id, class_id) VALUES ($1, $2, $3) RETURNING id',
      [workspaceId, examId, classroom[0].id]
    );
    await ctx.dataSource.query(
      `INSERT INTO exam_attempts (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, snapshot)
       VALUES ($1, $2, $3, $4, 'in_progress', now(), now(), '{}'::jsonb)`,
      [workspaceId, secondAssignment[0].id, examId, studentId]
    );
    await ctx.dataSource.query(
      `INSERT INTO published_results (attempt_id, workspace_id, exam_id, student_id, released_at, payload)
       VALUES ($1, $2, $3, $4, now(), '{}'::jsonb)`,
      [attempt[0].id, workspaceId, examId, studentId]
    );
    const thirdAssignment = await ctx.dataSource.query(
      'INSERT INTO exam_assignments (workspace_id, exam_id, class_id) VALUES ($1, $2, $3) RETURNING id',
      [workspaceId, examId, classroom[0].id]
    );
    const withdrawnAttempt = await ctx.dataSource.query(
      `INSERT INTO exam_attempts (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, submitted_at, snapshot)
       VALUES ($1, $2, $3, $4, 'submitted', now(), now(), now(), '{}'::jsonb) RETURNING id`,
      [workspaceId, thirdAssignment[0].id, examId, studentId]
    );
    await ctx.dataSource.query(
      `INSERT INTO published_results (attempt_id, workspace_id, exam_id, student_id, released_at, withdrawn_at, payload)
       VALUES ($1, $2, $3, $4, now(), now(), '{}'::jsonb)`,
      [withdrawnAttempt[0].id, workspaceId, examId, studentId]
    );

    const reportQuestion = await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status, visibility, publish_status)
       VALUES ($1, 'mcq', $2::jsonb, 'active', 'private', 'private') RETURNING id`,
      [workspaceId, JSON.stringify({ text: 'Reported question' })]
    );
    await ctx.dataSource.query(
      "INSERT INTO question_reports (question_id, reason, status) VALUES ($1, 'wrong', 'open')",
      [reportQuestion[0].id]
    );
    await ctx.dataSource.query(
      "INSERT INTO question_reports (question_id, reason, status) VALUES ($1, 'old', 'dismissed')",
      [reportQuestion[0].id]
    );

    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, status, created_at)
       VALUES ($1, 'generate', 'mock', 'succeeded', now())`,
      [teacher.id]
    );
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, status, created_at)
       VALUES ($1, 'generate', 'mock', 'failed', now())`,
      [teacher.id]
    );
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, status, created_at)
       VALUES ($1, 'generate', 'mock', 'failed', now() - interval '48 hours')`,
      [teacher.id]
    );

    await ctx.dataSource.query(
      `INSERT INTO content_duplicates (kind, canonical_id, duplicate_id, match_type, status, metric, score)
       VALUES ('question', $1, $2, 'similar', 'reported', 'title', 0.9)`,
      [randomUUID(), randomUUID()]
    );
    await ctx.dataSource.query(
      `INSERT INTO content_duplicates (kind, canonical_id, duplicate_id, match_type, status, metric, score)
       VALUES ('question', $1, $2, 'similar', 'dismissed', 'title', 0.9)`,
      [randomUUID(), randomUUID()]
    );

    const beforeAudit = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');
    const beforeUsers = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');

    const dashboard = await helpers.api(ctx, 'GET', '/admin/dashboard?range=day', undefined, state.token);
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
    const body = dashboard.body;

    // The API agrees with the database for the status breakdown.
    const dbTeachers = await ctx.dataSource.query(
      "SELECT status, count(*)::int AS n FROM users WHERE is_platform_admin = false AND status <> 'deleted' GROUP BY status"
    );
    const expected: Record<string, number> = {};
    for (const row of dbTeachers) expected[row.status] = row.n;
    assert.equal(body.users.teachers.pending, expected.pending || 0);
    assert.equal(body.users.teachers.active, expected.active || 0);
    assert.equal(body.users.teachers.total, dbTeachers.reduce((sum: number, row: any) => sum + row.n, 0));

    // Other subtests added students and private questions earlier; compare with
    // the database instead of assuming a virgin table.
    const dbStudents = await ctx.dataSource.query('SELECT count(*)::int AS n FROM students');
    const dbActiveQuestions = await ctx.dataSource.query("SELECT count(*)::int AS n FROM questions WHERE status = 'active'");
    const dbPublishedQuestions = await ctx.dataSource.query(
      "SELECT count(*)::int AS n FROM questions WHERE status = 'active' AND visibility = 'shared' AND publish_status = 'published'"
    );
    assert.equal(body.users.students.total, dbStudents[0].n);
    assert.ok(body.users.students.total >= 6);
    assert.equal(body.content.questions.published, dbPublishedQuestions[0].n);
    assert.equal(body.content.questions.published, 2);
    assert.equal(body.content.questions.active, dbActiveQuestions[0].n);
    assert.equal(body.content.exams.published, 1);
    assert.equal(body.content.games.published, 1);
    assert.equal(body.content.games.shared, 1);
    assert.equal(body.attempts.total, 3);
    assert.equal(body.attempts.submitted, 2);
    assert.equal(body.attempts.inProgress, 1);
    assert.equal(body.answerSheets.released, 1);
    assert.equal(body.reports.open, 1);
    assert.equal(body.ai.requests24h, 2);
    assert.equal(body.ai.errors24h, 1);
    assert.equal(body.duplicates.pending, 1);
    assert.equal(body.health.database, 'ok');

    // Trends are real buckets, never fabricated points.
    assert.equal(body.trends.range, 'day');
    assert.equal(body.trends.buckets.length, 14);
    assert.ok(body.trends.totals.signups >= 2);
    assert.ok(body.trends.totals.attempts >= 3);
    assert.ok(body.trends.totals.questions >= 4);
    assert.ok(body.trends.buckets.every((bucket: any) => typeof bucket.start === 'string'));

    const weekly = await helpers.api(ctx, 'GET', '/admin/dashboard?range=week', undefined, state.token);
    assert.equal(weekly.body.trends.buckets.length, 12);
    const monthly = await helpers.api(ctx, 'GET', '/admin/dashboard?range=month', undefined, state.token);
    assert.equal(monthly.body.trends.buckets.length, 6);

    const alertKeys = (body.alerts || []).map((alert: any) => alert.key);
    assert.ok(alertKeys.includes('pending-teachers'));
    assert.ok(alertKeys.includes('open-reports'));
    assert.ok(alertKeys.includes('ai-errors'));
    assert.ok(alertKeys.includes('duplicates'));
    const pendingAlert = body.alerts.find((alert: any) => alert.key === 'pending-teachers');
    assert.equal(pendingAlert.target, 'teachers:pending');
    assert.ok(pendingAlert.count >= 1);

    // The dashboard is read-only.
    const afterAudit = await ctx.dataSource.query('SELECT count(*)::int AS n FROM audit_events');
    const afterUsers = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');
    assert.equal(afterAudit[0].n, beforeAudit[0].n, 'reading the dashboard writes no audit row');
    assert.equal(afterUsers[0].n, beforeUsers[0].n);
  });

  await t.test('dashboard and activity reject anonymous, teacher and forged roles', async () => {
    const teacher = await registerTeacher('Dashboard Outsider');
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password });
    const token = login.body.accessToken;

    assert.equal((await helpers.api(ctx, 'GET', '/admin/dashboard')).status, 401);
    assert.equal((await helpers.api(ctx, 'GET', '/admin/dashboard', undefined, token)).status, 403);
    assert.equal((await helpers.api(ctx, 'GET', '/admin/activity', undefined, token)).status, 403);
    assert.equal(
      (await helpers.api(ctx, 'GET', '/admin/dashboard', undefined, token, { 'x-role': 'super_admin' })).status,
      403
    );
    assert.equal(
      (await helpers.api(ctx, 'GET', '/admin/dashboard?role=super_admin', undefined, token)).status,
      403
    );
    assert.equal(
      (await helpers.api(ctx, 'GET', '/admin/dashboard', undefined, token, { 'x-admin-role': 'super_admin' })).status,
      403
    );
  });

  await t.test('activity feed is allowlisted and carries no metadata or student PII', async () => {
    await ctx.dataSource.query(
      `INSERT INTO audit_events (actor_user_id, action, entity, entity_id, metadata)
       VALUES ($1, 'admin.teacher.suspended', 'user', $2, $3::jsonb)`,
      [state.adminId, randomUUID(), JSON.stringify({ reason: 'secret-note-should-not-leak' })]
    );
    await ctx.dataSource.query(
      `INSERT INTO audit_events (action, entity, entity_id, metadata)
       VALUES ('auth.student.login', 'student', $1, $2::jsonb)`,
      [randomUUID(), JSON.stringify({ studentName: 'Hidden Student Name' })]
    );

    const feed = await helpers.api(ctx, 'GET', '/admin/activity?limit=50', undefined, state.token);
    assert.equal(feed.status, 200, JSON.stringify(feed.body));
    const items = feed.body.items || [];
    assert.ok(items.length >= 1);
    const serialized = JSON.stringify(items);
    assert.equal(serialized.includes('secret-note-should-not-leak'), false, 'metadata never leaves the API');
    assert.equal(serialized.includes('Hidden Student Name'), false);
    assert.equal(items.some((item: any) => item.action === 'auth.student.login'), false, 'student login is not an admin activity');
    const suspended = items.find((item: any) => item.action === 'admin.teacher.suspended');
    assert.ok(suspended, 'the allowlisted admin action is present');
    assert.equal(suspended.metadata, undefined);
    assert.equal(typeof suspended.label, 'string');
  });

  // ------------------------------------------------------------- last login

  await t.test('last_login_at stays NULL until a successful sign-in', async () => {
    const teacher = await registerTeacher('Last Login Candidate', { activate: false });
    const initial = await ctx.dataSource.query('SELECT last_login_at FROM users WHERE id = $1', [teacher.id]);
    assert.equal(initial[0].last_login_at, null, 'a new account has no recorded sign-in');

    // A refused sign-in (pending account) must not touch the column.
    const refused = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password });
    assert.equal(refused.status, 403);
    const afterRefused = await ctx.dataSource.query('SELECT last_login_at FROM users WHERE id = $1', [teacher.id]);
    assert.equal(afterRefused[0].last_login_at, null);

    // A wrong password must not touch it either.
    const wrong = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: 'WrongPassword123' });
    assert.equal(wrong.status, 401);
    const afterWrong = await ctx.dataSource.query('SELECT last_login_at FROM users WHERE id = $1', [teacher.id]);
    assert.equal(afterWrong[0].last_login_at, null);

    await helpers.activateTeacherFixture(ctx, teacher.id, teacher.workspaceId);
    const success = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: teacher.email, password: teacher.password });
    assert.equal(success.status, 201, JSON.stringify(success.body));
    const afterSuccess = await ctx.dataSource.query('SELECT last_login_at FROM users WHERE id = $1', [teacher.id]);
    assert.ok(afterSuccess[0].last_login_at instanceof Date);
    const diff = Date.now() - afterSuccess[0].last_login_at.getTime();
    assert.ok(diff >= 0 && diff < 60_000, 'the timestamp is the successful sign-in time');
  });

  // --------------------------------------------------------------- rollback

  await t.test('the AdminFoundation migration rolls back and re-applies', async () => {
    const column = () =>
      ctx.dataSource.query(
        "SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'last_login_at'"
      );
    const reauthTable = () =>
      ctx.dataSource.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'admin_reauth_grants'"
      );

    const before = await column();
    assert.equal(before.length, 1);
    assert.equal(before[0].is_nullable, 'YES', 'existing accounts may keep NULL');
    assert.equal((await reauthTable()).length, 1);

    const usersBefore = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');

    // Newer migrations are registered after this one, so reaching this
    // migration's `down` means rolling the newer ones back first. The helper
    // walks the chain instead of hardcoding how many migrations were added
    // after AdminFoundation, so a new migration never breaks this test.
    await helpers.undoMigrationsNewerThan(ctx.dataSource, 'AdminFoundation1700000002300');
    await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    assert.equal((await column()).length, 0, 'down drops last_login_at');
    assert.equal((await reauthTable()).length, 0, 'down drops the reauth grants table');
    const usersAfterDown = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');
    assert.equal(usersAfterDown[0].n, usersBefore[0].n, 'rollback never deletes user rows');

    await ctx.dataSource.runMigrations({ transaction: 'each' });
    assert.equal((await column()).length, 1, 'the migration re-applies');
    assert.equal((await reauthTable()).length, 1);
    const usersAfterUp = await ctx.dataSource.query('SELECT count(*)::int AS n FROM users');
    assert.equal(usersAfterUp[0].n, usersBefore[0].n);
  });
});
