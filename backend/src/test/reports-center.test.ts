import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { buildDataSource } from '../database/data-source';
import { CentralReports1700000002800 } from '../database/migrations/1700000002800-CentralReports';
import { backfillQuestionReports } from '../database/backfills/central-reports';

/**
 * Super Admin — central reports & moderation centre.
 *
 * Proven end to end against real PostgreSQL on its own throwaway database:
 *
 *  - the permission matrix on every new route (anonymous 401, teacher 403,
 *    forged role headers 403);
 *  - the unified directory (search, filters, sorting, pagination) and detail;
 *  - the legacy question-report API keeps working and its new mirror is written
 *    exactly once, in the same transaction as the legacy row;
 *  - reporter privacy (an anonymous report never reveals its identity);
 *  - assignment and the full state machine, including rejected duplicate and
 *    out-of-order transitions;
 *  - scoped re-authentication and the mandatory written reason;
 *  - accepting a report can moderate the content through the existing service,
 *    atomically, while rejecting it never touches the content;
 *  - the backfill is idempotent and the migration rollback refuses to erase
 *    reports that were created or decided in the centre.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'reports-center-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'reports-center-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'reports-center-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_reports_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

async function createDatabase(admin: Client, name: string): Promise<boolean> {
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    return true;
  } catch (error: any) {
    if (error?.code === '42P04') return true;
    if (error?.code === '42501') return false;
    throw error;
  }
}

test('super-admin reports & moderation centre', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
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

  const state = { token: '', adminId: '', password: 'ReportsAdmin12345!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر گزارش‌ها', email: helpers.uniqueEmail('reports-admin'), password: 'BootstrapSecret12345!' },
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
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: created.body.user.email, password: state.password });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  type Owner = { token: string; workspaceId: string; userId: string };

  async function teacher(name: string, firstName: string, lastName: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('reports-teacher');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName, lastName });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { token: login.body.accessToken, workspaceId: registered.body.workspace.id, userId: registered.body.user.id };
  }

  async function adminApi(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
    return helpers.api(ctx, method, path, body, state.token, extraHeaders);
  }

  async function grant(scope: string): Promise<string> {
    const granted = await adminApi('POST', '/admin/reauth', { password: state.password, scope });
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    return granted.body.token as string;
  }

  await bootstrapAdmin();
  const designer = await teacher('Designer', 'سارا', 'کریمی');
  const other = await teacher('Other', 'رضا', 'احمدی');

  // ---------------------------------------------------------------- fixtures

  const created = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/questions`,
    { type: 'mcq', text: 'حاصل ۲ + ۲ چند است؟', options: ['۳', '۴'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی', chapter: 'عدد', topic: 'جمع' },
    designer.token
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const questionId = created.body.id as string;
  const published = await helpers.api(ctx, 'POST', `/questions/${questionId}/publish`, {}, designer.token);
  assert.equal(published.status, 201, JSON.stringify(published.body));

  const reported = await helpers.api(
    ctx,
    'POST',
    `/questions/${questionId}/report`,
    { reason: 'wrong_answer', note: 'پاسخ صحیح اشتباه است' },
    other.token
  );
  assert.equal(reported.status, 201, JSON.stringify(reported.body));
  assert.equal(reported.body.alreadyReported, false);

  const mirrored = await ctx.dataSource.query(
    `SELECT id, entity_type, status, legacy_source FROM content_reports WHERE entity_id = $1`,
    [questionId]
  );
  assert.equal(mirrored.length, 1, 'the legacy report is mirrored exactly once');
  assert.equal(mirrored[0].entity_type, 'question');
  assert.equal(mirrored[0].status, 'open');
  const reportId = mirrored[0].id as string;

  const questionSnapshot = await ctx.dataSource.query(`SELECT payload::text AS payload, publish_status FROM questions WHERE id = $1`, [questionId]);

  // ------------------------------------------------------------ access control

  await t.test('anonymous requests are rejected on every reports route', async () => {
    for (const [method, route] of [
      ['GET', '/admin/reports'],
      ['GET', '/admin/reports/assignees'],
      ['GET', `/admin/reports/${reportId}`],
      ['GET', `/admin/reports/${reportId}/timeline`],
      ['POST', `/admin/reports/${reportId}/assign`],
      ['POST', `/admin/reports/${reportId}/review`],
      ['POST', `/admin/reports/${reportId}/accept`],
      ['POST', `/admin/reports/${reportId}/reject`],
      ['POST', `/admin/reports/${reportId}/refer`],
      ['POST', `/admin/reports/${reportId}/resolve`],
      ['POST', `/admin/reports/${reportId}/reopen`],
      ['POST', `/admin/reports/${reportId}/content-action`]
    ] as const) {
      const result = await helpers.api(ctx, method, route, method === 'POST' ? { reason: 'دلیل' } : undefined);
      assert.equal(result.status, 401, `${method} ${route} -> ${result.status}`);
    }
  });

  await t.test('a teacher and forged role headers are rejected', async () => {
    const forged = {
      'x-role': 'super_admin',
      'x-user-role': 'super_admin',
      'x-platform-admin': 'true',
      'x-admin-permissions': 'admin.reports.manage',
      'x-user-id': state.adminId,
      'x-admin-reauth': 'a'.repeat(64)
    };
    for (const route of ['/admin/reports', `/admin/reports/${reportId}`]) {
      const result = await helpers.api(ctx, 'GET', route, undefined, designer.token, forged);
      assert.equal(result.status, 403, `${route} -> ${result.status}`);
    }
    const write = await helpers.api(
      ctx,
      'POST',
      `/admin/reports/${reportId}/reject`,
      { reason: 'تلاش جعلی' },
      designer.token,
      forged
    );
    assert.equal(write.status, 403);
    const anon = await helpers.api(ctx, 'GET', '/admin/reports', undefined, undefined, forged);
    assert.equal(anon.status, 401);
  });

  // ---------------------------------------------------------------- directory

  await t.test('the legacy queue still returns the report', async () => {
    const legacy = await adminApi('GET', '/questions/reports');
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    assert.ok(Array.isArray(legacy.body));
    assert.ok(legacy.body.some((row: any) => row.questionId === questionId));
  });

  await t.test('the directory filters, searches and paginates', async () => {
    const list = await adminApi('GET', `/admin/reports?status=open&entityType=question&severity=medium&sort=createdAt&order=desc&page=1&pageSize=10`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.total, 1);
    assert.equal(list.body.items[0].id, reportId);
    assert.equal(list.body.items[0].entity.title, 'حاصل ۲ + ۲ چند است؟');
    assert.equal(list.body.items[0].entity.owner.name, 'سارا کریمی');
    assert.equal(list.body.counts.open, 1, 'counts=' + JSON.stringify(list.body.counts));
    assert.equal(typeof list.body.totalPages, 'number');

    const search = await adminApi('GET', `/admin/reports?q=${encodeURIComponent('پاسخ صحیح')}`);
    assert.equal(search.body.total, 1, 'search=' + JSON.stringify(search));
    const miss = await adminApi('GET', `/admin/reports?q=${encodeURIComponent('هیچ‌چیز')}`);
    assert.equal(miss.body.total, 0);
    // A sort value outside the allowlist is ignored, never concatenated.
    const injected = await adminApi('GET', `/admin/reports?sort=${encodeURIComponent('created_at; DROP TABLE content_reports')}`);
    assert.equal(injected.status, 200);
    assert.equal(injected.body.total, 1);
  });

  await t.test('detail shows the reporter to the admin and the timeline', async () => {
    const detail = await adminApi('GET', `/admin/reports/${reportId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.reporter.anonymous, false);
    assert.equal(detail.body.reporter.name, 'رضا احمدی');
    assert.deepEqual(detail.body.availableActions, ['start_review', 'accept', 'reject', 'refer']);
    assert.ok(Array.isArray(detail.body.timeline));
  });

  await t.test('an anonymous report never reveals the reporter identity', async () => {
    const inserted = await ctx.dataSource.query(
      `INSERT INTO content_reports
         (entity_type, entity_id, category, severity, description, reporter_user_id, reporter_anonymous, status)
       VALUES ('question', $1, 'spam', 'high', 'گزارش ناشناس', $2, true, 'open')
       RETURNING id`,
      [questionId, other.userId]
    );
    const anonId = inserted[0].id as string;
    try {
      const detail = await adminApi('GET', `/admin/reports/${anonId}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.reporter.anonymous, true);
      assert.equal(detail.body.reporter.email, undefined);
      assert.equal(detail.body.reporter.name, undefined);
    } finally {
      await ctx.dataSource.query(`DELETE FROM content_reports WHERE id = $1`, [anonId]);
    }
  });

  // -------------------------------------------------------------- assignment

  await t.test('a report can be assigned, and repeating it is rejected', async () => {
    const assignees = await adminApi('GET', '/admin/reports/assignees');
    assert.equal(assignees.status, 200);
    assert.ok(assignees.body.items.some((row: any) => row.id === state.adminId));

    const assigned = await adminApi('POST', `/admin/reports/${reportId}/assign`, {
      assigneeId: state.adminId,
      reason: 'بررسی توسط مدیر'
    });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    assert.equal(assigned.body.assignedTo, state.adminId);

    const again = await adminApi('POST', `/admin/reports/${reportId}/assign`, { assigneeId: state.adminId });
    assert.equal(again.status, 409);

    const events = await ctx.dataSource.query(
      `SELECT action FROM content_report_events WHERE report_id = $1 AND action = 'assigned'`,
      [reportId]
    );
    assert.equal(events.length, 1);
  });

  // -------------------------------------------------------------- transitions

  await t.test('a decision needs a scoped re-authentication and a written reason', async () => {
    const missingToken = await adminApi('POST', `/admin/reports/${reportId}/accept`, { reason: 'دلیل معتبر' });
    assert.equal(missingToken.status, 403);
    assert.equal(missingToken.body.error.code, 'REAUTH_REQUIRED');

    const wrongScope = await grant('teacher.suspend');
    const wrong = await adminApi('POST', `/admin/reports/${reportId}/accept`, { reason: 'دلیل معتبر' }, { 'x-admin-reauth': wrongScope });
    assert.equal(wrong.status, 403);

    const token = await grant('report.manage');
    const noReason = await adminApi('POST', `/admin/reports/${reportId}/accept`, { reason: ' ' }, { 'x-admin-reauth': token });
    assert.equal(noReason.status, 422);
    assert.equal(noReason.body.error.code, 'VALIDATION_FAILED');
  });

  await t.test('accepting a valid report moderates the content atomically', async () => {
    const token = await grant('report.manage');
    const accepted = await adminApi(
      'POST',
      `/admin/reports/${reportId}/accept`,
      { reason: 'پاسخ نادرست تأیید شد', moderationAction: 'reject', moderationReason: 'پاسخ نادرست تأیید شد' },
      { 'x-admin-reauth': token }
    );
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.status, 'accepted');
    assert.equal(accepted.body.decision, 'accepted');

    const question = await ctx.dataSource.query(`SELECT publish_status, payload::text AS payload FROM questions WHERE id = $1`, [questionId]);
    assert.equal(question[0].publish_status, 'rejected');
    // The question is not deleted and its payload is byte-identical.
    assert.equal(question[0].payload, questionSnapshot[0].payload);

    const legacy = await ctx.dataSource.query(`SELECT status FROM question_reports WHERE question_id = $1`, [questionId]);
    assert.equal(legacy[0].status, 'resolved');

    const duplicate = await adminApi(
      'POST',
      `/admin/reports/${reportId}/accept`,
      { reason: 'تکرار' },
      { 'x-admin-reauth': token }
    );
    assert.equal(duplicate.status, 409);
  });

  await t.test('rejecting a report never alters the reported content', async () => {
    // A second report on the same question, rejected without a moderation action.
    const second = await ctx.dataSource.query(
      `INSERT INTO content_reports (entity_type, entity_id, category, severity, description, status)
       VALUES ('question', $1, 'content', 'low', 'گزارش دوم', 'open') RETURNING id`,
      [questionId]
    );
    const secondId = second[0].id as string;
    const before = await ctx.dataSource.query(`SELECT publish_status, payload::text AS payload FROM questions WHERE id = $1`, [questionId]);
    const token = await grant('report.manage');
    const rejected = await adminApi(
      'POST',
      `/admin/reports/${secondId}/reject`,
      { reason: 'گزارش وارد نیست' },
      { 'x-admin-reauth': token }
    );
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, 'rejected');
    const after = await ctx.dataSource.query(`SELECT publish_status, payload::text AS payload FROM questions WHERE id = $1`, [questionId]);
    assert.deepEqual(after[0], before[0], 'rejecting a report must not touch the content');
  });

  await t.test('the state machine rejects out-of-order transitions', async () => {
    const token = await grant('report.manage');
    const resolved = await adminApi(
      'POST',
      `/admin/reports/${reportId}/resolve`,
      { reason: 'رسیدگی کامل شد' },
      { 'x-admin-reauth': token }
    );
    assert.equal(resolved.status, 201, JSON.stringify(resolved.body));
    assert.equal(resolved.body.status, 'resolved');
    assert.ok(resolved.body.resolvedAt);

    const rejectAfterResolve = await adminApi(
      'POST',
      `/admin/reports/${reportId}/reject`,
      { reason: 'نامعتبر' },
      { 'x-admin-reauth': token }
    );
    assert.equal(rejectAfterResolve.status, 409);

    const reopened = await adminApi(
      'POST',
      `/admin/reports/${reportId}/reopen`,
      { reason: 'شکایت جدید رسید' },
      { 'x-admin-reauth': token }
    );
    assert.equal(reopened.status, 201, JSON.stringify(reopened.body));
    assert.equal(reopened.body.status, 'open');
  });

  await t.test('a moderation action on the reported content is audited', async () => {
    const token = await grant('report.manage');
    const revoked = await adminApi(
      'POST',
      `/admin/reports/${reportId}/content-action`,
      { action: 'revoke', reason: 'محتوای نامناسب' },
      { 'x-admin-reauth': token }
    );
    assert.equal(revoked.status, 201, JSON.stringify(revoked.body));
    const question = await ctx.dataSource.query(`SELECT visibility, publish_status FROM questions WHERE id = $1`, [questionId]);
    assert.equal(question[0].visibility, 'private');
    assert.equal(question[0].publish_status, 'private');
    const event = await ctx.dataSource.query(
      `SELECT metadata FROM content_report_events WHERE report_id = $1 AND action = 'content_action'`,
      [reportId]
    );
    assert.equal(event.length, 1);
    assert.equal(event[0].metadata.moderationAction, 'revoke');
  });

  // ---------------------------------------------------------------- backfill

  await t.test('the legacy backfill is idempotent', async () => {
    const legacy = await ctx.dataSource.query(
      `INSERT INTO question_reports (question_id, reporter_user_id, reason, note, status)
       VALUES ($1, $2, 'legacy', 'گزارش قدیمی', 'open') RETURNING id`,
      [questionId, designer.userId]
    );
    const legacyId = legacy[0].id as string;
    const runner = ctx.dataSource.createQueryRunner();
    await runner.connect();
    try {
      const first = await backfillQuestionReports(runner);
      const second = await backfillQuestionReports(runner);
      assert.ok(first >= 1, 'the first backfill inserts the missing legacy report');
      assert.equal(second, 0, 'a repeated backfill inserts nothing');
      const rows = await ctx.dataSource.query(`SELECT id FROM content_reports WHERE legacy_id = $1`, [legacyId]);
      assert.equal(rows.length, 1, 'the legacy report is unified exactly once');
    } finally {
      await runner.release();
    }
  });
});

test('the central reports migration refuses a destructive rollback', async (t) => {
  const database = `cmec_reports_rollback_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, database))) {
    await admin.end();
    t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
    return;
  }

  const dataSource = buildDataSource(withDatabase(BASE_URL, database));
  await dataSource.initialize();
  try {
    await dataSource.runMigrations({ transaction: 'each' });
    // A report created in the centre is not derived from a legacy row.
    await dataSource.query(
      `INSERT INTO content_reports (entity_type, entity_id, category, severity, status)
       VALUES ('game', gen_random_uuid(), 'content', 'medium', 'open')`
    );
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    try {
      const migration = new CentralReports1700000002800();
      await assert.rejects(() => migration.down(runner), /Refusing to roll back CentralReports/);

      await runner.query(`DELETE FROM content_reports`);
      await migration.down(runner);
      const tables = await runner.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name LIKE 'content_report%'`
      );
      assert.equal(tables.length, 0, 'a clean rollback drops both tables');
    } finally {
      await runner.release();
    }
  } finally {
    await dataSource.destroy();
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
});
