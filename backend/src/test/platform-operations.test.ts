import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Phase H — global AI operations, quotas, feature flags, platform settings and
 * taxonomy administration, end to end against real PostgreSQL.
 *
 * Covered here:
 *  - the authorization matrix for every new admin route (anonymous 401,
 *    teacher 403, super admin 200);
 *  - real AI usage aggregates (filters, pagination, cost only when stored) and
 *    the absence of invented cost;
 *  - quota list, limit change, controlled adjustment and idempotent refund,
 *    each requiring a scoped re-authentication, a reason and an audit row;
 *  - backend enforcement of a feature flag and of the AI availability setting;
 *  - registration policy enforcement (closed / open / approval);
 *  - maintenance mode refusing state-changing user requests while reads and
 *    admin routes stay available;
 *  - taxonomy writes being audited, renames preserving question references and
 *    deactivation requiring re-auth plus a reason;
 *  - the new migration rolling back and re-applying cleanly.
 */
process.env.NODE_ENV = 'test';
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'phase-h-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'phase-h-national-code-encryption-key-2026';
process.env.STUDENT_LEGACY_LOGIN = '1';
process.env.AI_PROVIDER = 'mock';
process.env.AI_MODEL = 'mock-model-1';
process.env.AI_API_KEY = '******';
process.env.AI_TIMEOUT_MS = '2000';
process.env.AI_DAILY_REQUEST_LIMIT = '50';
const BOOTSTRAP_SECRET = 'phase-h-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_phaseh_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('phase H — AI operations, quotas, flags, settings and taxonomy', async (t) => {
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

  const api = helpers.api;
  const today = new Date().toISOString().slice(0, 10);
  const state: { token: string; password: string; adminId: string } = {
    token: '',
    password: 'PhaseHAdminPassword123!',
    adminId: ''
  };

  async function bootstrapAdmin() {
    const created = await api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر فاز اچ', email: helpers.uniqueEmail('phaseh-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.adminId = created.body.user.id;
    const login = await api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  async function grant(scope: string): Promise<string> {
    const result = await api(ctx, 'POST', '/admin/reauth', { password: state.password, scope }, state.token);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.token;
  }

  async function createTeacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail(label);
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Teacher ' + label,
      email,
      password: 'Secret12345',
      workspaceName: 'Workspace ' + label
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      id: registered.body.user.id as string,
      workspaceId: registered.body.workspace.id as string,
      email,
      token: login.body.accessToken as string
    };
  }

  async function seedEvent(options: {
    userId: string;
    feature: string;
    status: 'succeeded' | 'failed' | 'rejected';
    tokens?: number | null;
    cost?: number;
    errorCode?: string;
  }): Promise<string> {
    const metadata = options.cost === undefined ? {} : { cost: options.cost, costCurrency: 'USD', costEstimated: true };
    const rows = await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, model, status, error_code, total_tokens, latency_ms, metadata)
       VALUES ($1, $2, 'mock', 'mock-model-1', $3, $4, $5, 12, $6::jsonb)
       RETURNING id`,
      [options.userId, options.feature, options.status, options.errorCode || null, options.tokens ?? null, JSON.stringify(metadata)]
    );
    return rows[0].id;
  }

  async function countAudit(action: string): Promise<number> {
    const rows = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = $1`, [action]);
    return Number(rows[0].n);
  }

  await bootstrapAdmin();
  const teacher = await createTeacher('phaseh');
  const secondTeacher = await createTeacher('phaseh-two');

  // ---------------------------------------------------------- authorization

  await t.test('every new admin route is closed to anonymous and teacher callers', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/admin/ai/usage'],
      ['GET', '/admin/ai/quotas'],
      ['GET', '/admin/platform-settings'],
      ['GET', '/admin/feature-flags'],
      ['GET', '/admin/taxonomy']
    ];
    for (const [method, path] of routes) {
      const anon = await api(ctx, method, path);
      assert.equal(anon.status, 401, `${method} ${path} anonymous`);
      const teacherCall = await api(ctx, method, path, undefined, teacher.token);
      assert.equal(teacherCall.status, 403, `${method} ${path} teacher`);
      const adminCall = await api(ctx, method, path, undefined, state.token);
      assert.equal(adminCall.status, 200, `${method} ${path} admin: ${JSON.stringify(adminCall.body)}`);
    }
  });

  // ------------------------------------------------------------- analytics

  const costEvent = await seedEvent({ userId: teacher.id, feature: 'test.analytics', status: 'succeeded', tokens: 100, cost: 0.002 });
  await seedEvent({ userId: teacher.id, feature: 'test.analytics', status: 'failed', errorCode: 'AI_TIMEOUT' });
  await seedEvent({ userId: teacher.id, feature: 'test.analytics', status: 'rejected', errorCode: 'AI_TEACHER_QUOTA_EXHAUSTED' });
  await seedEvent({ userId: teacher.id, feature: 'test.nocost', status: 'succeeded', tokens: 10 });
  await seedEvent({ userId: secondTeacher.id, feature: 'test.analytics', status: 'succeeded', tokens: 5 });

  await t.test('usage analytics aggregate real events, filter and paginate', async () => {
    const page = await api(ctx, 'GET', '/admin/ai/usage?feature=test.analytics&pageSize=2&page=1', undefined, state.token);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.items.length, 2);
    assert.ok(page.body.total >= 4, 'all four analytics events are counted');
    assert.ok(page.body.totalPages >= 2);
    assert.ok(page.body.items[0].teacherName, 'the teacher identity is attached');

    const all = await api(ctx, 'GET', '/admin/ai/usage?feature=test.analytics&pageSize=10', undefined, state.token);
    const costRow = all.body.items.find((item: any) => item.id === costEvent);
    assert.ok(costRow, 'the priced event is returned');
    assert.equal(costRow.cost, 0.002, 'a stored cost is returned as a number');
    assert.equal(costRow.costCurrency, 'USD');
    const unpriced = all.body.items.find((item: any) => item.id !== costEvent);
    assert.equal(unpriced.cost, null, 'an event without a stored price reports no cost');
    assert.equal('prompt' in page.body.items[0], false, 'the prompt text is never returned');
    assert.equal('metadata' in page.body.items[0], false, 'raw provider metadata is not echoed');

    const filtered = await api(ctx, 'GET', '/admin/ai/usage?status=failed&feature=test.analytics', undefined, state.token);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.ok(filtered.body.items.length >= 1);
    assert.ok(filtered.body.items.every((item: any) => item.status === 'failed'));

    const invalid = await api(ctx, 'GET', '/admin/ai/usage?status=unknown', undefined, state.token);
    assert.equal(invalid.status, 422, 'an unknown status is refused');
  });

  await t.test('summary reports real totals and never invents cost', async () => {
    const summary = await api(ctx, 'GET', '/admin/ai/usage/summary?feature=test.analytics', undefined, state.token);
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.ok(summary.body.totals.requests >= 4);
    assert.ok(summary.body.totals.succeeded >= 2);
    assert.ok(summary.body.totals.failed >= 1);
    assert.equal(summary.body.cost.available, true);
    assert.equal(summary.body.cost.total, 0.002);
    assert.equal(summary.body.cost.currency, 'USD');
    assert.ok(summary.body.byFeature.some((row: any) => row.feature === 'test.analytics'));
    assert.ok(summary.body.byDay.length >= 1);
    assert.ok(summary.body.topTeachers.length >= 1);

    const noCost = await api(ctx, 'GET', '/admin/ai/usage/summary?feature=test.nocost', undefined, state.token);
    assert.equal(noCost.status, 200, JSON.stringify(noCost.body));
    assert.equal(noCost.body.cost.available, false);
    assert.equal(noCost.body.cost.total, null, 'cost is null when no event carries a price');
    assert.equal(noCost.body.byFeature[0].cost, null);
  });

  // ----------------------------------------------------------------- quotas

  await ctx.dataSource.query(
    `INSERT INTO ai_usage_counters (user_id, period, used) VALUES ($1, $2, 2)
     ON CONFLICT (user_id, period) DO UPDATE SET used = 2`,
    [teacher.id, today]
  );

  await t.test('quota overview reports the effective limit and today consumption', async () => {
    const list = await api(ctx, 'GET', `/admin/ai/quotas?q=${encodeURIComponent(teacher.email)}`, undefined, state.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.items.length, 1);
    const row = list.body.items[0];
    assert.equal(row.userId, teacher.id);
    assert.equal(row.limit, 50);
    assert.equal(row.used, 2);
    assert.equal(row.remaining, 48);

    const detail = await api(ctx, 'GET', `/admin/ai/quotas/${teacher.id}`, undefined, state.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.limit, 50);
    assert.equal(detail.body.used, 2);
    assert.ok(detail.body.events.length >= 1);
  });

  const quotaGrant = await grant('ai.quota');

  await t.test('a quota change needs re-auth and a reason, then is audited', async () => {
    const noReauth = await api(ctx, 'PUT', `/admin/ai/quotas/${teacher.id}/limit`, { dailyLimit: 10, reason: 'تغییر' }, state.token);
    assert.equal(noReauth.status, 403);
    assert.equal(noReauth.body.error.code, 'REAUTH_REQUIRED');

    const noReason = await api(
      ctx,
      'PUT',
      `/admin/ai/quotas/${teacher.id}/limit`,
      { dailyLimit: 10 },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(noReason.status, 422, 'the reason is required after re-auth');

    const before = await countAudit('admin.ai_quota.updated');
    const set = await api(
      ctx,
      'PUT',
      `/admin/ai/quotas/${teacher.id}/limit`,
      { dailyLimit: 10, reason: 'افزایش موقت برای آزمون' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.previousLimit, 50);
    assert.equal(set.body.newLimit, 10);
    assert.equal(await countAudit('admin.ai_quota.updated'), before + 1, 'the change is audited');
  });

  await t.test('a controlled adjustment cannot drive the counter negative', async () => {
    const negative = await api(
      ctx,
      'POST',
      `/admin/ai/quotas/${teacher.id}/adjust`,
      { delta: -10, reason: 'کسر بیش از حد' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(negative.status, 422, JSON.stringify(negative.body));
    const counter = await ctx.dataSource.query(
      `SELECT used FROM ai_usage_counters WHERE user_id = $1 AND period = $2`,
      [teacher.id, today]
    );
    assert.equal(counter[0].used, 2, 'a rejected adjustment changes nothing');

    const credit = await api(
      ctx,
      'POST',
      `/admin/ai/quotas/${teacher.id}/adjust`,
      { delta: -2, reason: 'بازگردانی سهمیهٔ مصرف‌نشده' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(credit.status, 201, JSON.stringify(credit.body));
    assert.equal(credit.body.used, 0);

    const charge = await api(
      ctx,
      'POST',
      `/admin/ai/quotas/${teacher.id}/adjust`,
      { delta: 3, reason: 'ثبت مصرف دستی' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(charge.status, 201, JSON.stringify(charge.body));
    assert.equal(charge.body.used, 3);

    const rows = await ctx.dataSource.query(
      `SELECT delta, kind FROM ai_quota_adjustments WHERE user_id = $1 ORDER BY created_at ASC`,
      [teacher.id]
    );
    assert.deepEqual(rows.map((row: any) => [row.delta, row.kind]), [
      [-2, 'adjustment'],
      [3, 'adjustment']
    ]);
  });

  await t.test('a refund is idempotent and only applies to failed events', async () => {
    const failedId = await seedEvent({ userId: teacher.id, feature: 'test.refund', status: 'failed', errorCode: 'AI_UNAVAILABLE' });
    const first = await api(
      ctx,
      'POST',
      `/admin/ai/usage/${failedId}/refund`,
      { reason: 'خطای سرویس ارائه‌دهنده' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.used, 2);

    const duplicate = await api(
      ctx,
      'POST',
      `/admin/ai/usage/${failedId}/refund`,
      { reason: 'تکرار بازپرداخت' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(duplicate.status, 409, 'a duplicate refund is refused');
    const counter = await ctx.dataSource.query(
      `SELECT used FROM ai_usage_counters WHERE user_id = $1 AND period = $2`,
      [teacher.id, today]
    );
    assert.equal(counter[0].used, 2, 'the duplicate changes nothing');

    const notFailed = await api(
      ctx,
      'POST',
      `/admin/ai/usage/${costEvent}/refund`,
      { reason: 'درخواست موفق' },
      state.token,
      { 'x-admin-reauth': quotaGrant }
    );
    assert.equal(notFailed.status, 409, 'a successful event is not refundable');
    assert.equal(await countAudit('admin.ai_quota.refunded'), 1);
  });

  // ---------------------------------------------------------- feature flags

  const settingsGrant = await grant('platform.settings');

  await t.test('a disabled feature is refused by the backend', async () => {
    const listed = await api(ctx, 'GET', '/admin/feature-flags', undefined, state.token);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.items.some((item: any) => item.key === 'ai.generate' && item.enabled === true));

    const disable = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/ai.generate',
      { enabled: false, reason: 'توقف موقت تولید' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(disable.status, 200, JSON.stringify(disable.body));
    assert.equal(disable.body.enabled, false);

    const blocked = await api(
      ctx,
      'POST',
      '/ai/generate',
      { feature: 'test.flags', prompt: 'hello' },
      teacher.token
    );
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, 'AI_DISABLED');

    const enable = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/ai.generate',
      { enabled: true, reason: 'پایان توقف موقت' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(enable.status, 200);
    const allowed = await api(ctx, 'POST', '/ai/generate', { feature: 'test.flags', prompt: 'hello' }, teacher.token);
    assert.equal(allowed.status, 201, JSON.stringify(allowed.body));

    const unknown = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/not.a.flag',
      { enabled: false, reason: 'آزمون' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(unknown.status, 422);
    assert.ok((await countAudit('admin.feature_flag.updated')) >= 2);
  });

  await t.test('teacher registration is blocked when its flag is off', async () => {
    const disable = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/registration.teacher',
      { enabled: false, reason: 'بستن موقت ثبت‌نام' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(disable.status, 200);
    await helpers.resetAuthLimits(ctx);
    const blocked = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Blocked',
      email: helpers.uniqueEmail('blocked'),
      password: 'Secret12345'
    });
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));

    const enable = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/registration.teacher',
      { enabled: true, reason: 'بازگشایی ثبت‌نام' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(enable.status, 200);
  });

  // -------------------------------------------------------- platform settings

  await t.test('settings validate bounds and a sensitive change needs re-auth', async () => {
    const listed = await api(ctx, 'GET', '/admin/platform-settings', undefined, state.token);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.items.some((item: any) => item.key === 'maintenance.enabled' && item.value === false));

    const tooSmall = await api(ctx, 'PUT', '/admin/platform-settings/uploads.maxBytes', { value: 100 }, state.token);
    assert.equal(tooSmall.status, 422, 'a value below the safe minimum is refused');

    const safe = await api(ctx, 'PUT', '/admin/platform-settings/uploads.maxBytes', { value: 1048576 }, state.token);
    assert.equal(safe.status, 200, JSON.stringify(safe.body));
    assert.equal(safe.body.value, 1048576);

    const sensitiveWithoutReauth = await api(
      ctx,
      'PUT',
      '/admin/platform-settings/maintenance.enabled',
      { value: true, reason: 'به‌روزرسانی' },
      state.token
    );
    assert.equal(sensitiveWithoutReauth.status, 403);
    assert.equal(sensitiveWithoutReauth.body.error.code, 'REAUTH_REQUIRED');

    const before = await countAudit('admin.settings.updated');
    const enabled = await api(
      ctx,
      'PUT',
      '/admin/platform-settings/maintenance.enabled',
      { value: true, reason: 'به‌روزرسانی اضطراری' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.equal(enabled.body.value, true);
    assert.equal(await countAudit('admin.settings.updated'), before + 1);
  });

  await t.test('maintenance mode blocks user writes but keeps reads and admin routes', async () => {
    const write = await api(ctx, 'POST', '/ai/generate', { feature: 'test.maintenance', prompt: 'x' }, teacher.token);
    assert.equal(write.status, 503, JSON.stringify(write.body));
    assert.equal(write.body.error.code, 'MAINTENANCE_MODE');

    const read = await api(ctx, 'GET', '/ai/status', undefined, teacher.token);
    assert.equal(read.status, 200, 'reads stay available');

    const adminRead = await api(ctx, 'GET', '/admin/platform-settings', undefined, state.token);
    assert.equal(adminRead.status, 200, 'the admin panel stays reachable');

    const disabled = await api(
      ctx,
      'PUT',
      '/admin/platform-settings/maintenance.enabled',
      { value: false, reason: 'پایان به‌روزرسانی' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(disabled.status, 200);
  });

  await t.test('registration policy is enforced by the server', async () => {
    const closed = await api(
      ctx,
      'PUT',
      '/admin/platform-settings/registration.policy',
      { value: 'closed', reason: 'بستن ثبت‌نام' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(closed.status, 200);
    await helpers.resetAuthLimits(ctx);
    const blocked = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Closed',
      email: helpers.uniqueEmail('closed'),
      password: 'Secret12345'
    });
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));

    const open = await api(
      ctx,
      'PUT',
      '/admin/platform-settings/registration.policy',
      { value: 'open', reason: 'ثبت‌نام آزاد' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(open.status, 200);
    await helpers.resetAuthLimits(ctx);
    const accepted = await api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Open',
      email: helpers.uniqueEmail('open'),
      password: 'Secret12345'
    });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.approved, true);
    assert.equal(accepted.body.pending, false);
    const status = await ctx.dataSource.query(`SELECT status FROM users WHERE id = $1`, [accepted.body.user.id]);
    assert.equal(status[0].status, 'active', 'open policy activates the account immediately');

    const restore = await api(
      ctx,
      'PUT',
      '/admin/platform-settings/registration.policy',
      { value: 'approval', reason: 'بازگشت به روال عادی' },
      state.token,
      { 'x-admin-reauth': settingsGrant }
    );
    assert.equal(restore.status, 200);
  });

  // -------------------------------------------------------------- taxonomy

  const taxonomyGrant = await grant('taxonomy.manage');
  const gradeName = `پایهٔ آزمون ${Date.now()}`;
  const renamedGrade = gradeName + ' ویرایش‌شده';
  let gradeId = '';

  await t.test('taxonomy writes are audited and renames preserve question references', async () => {
    const created = await api(ctx, 'POST', '/admin/taxonomy/grades', { name: gradeName }, state.token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    gradeId = created.body.id;
    assert.equal(await countAudit('admin.taxonomy.grade_created'), 1);

    const question = await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, search_text, status, visibility)
       VALUES ($1, 'mcq', $2::jsonb, '', 'active', 'private')
       RETURNING id`,
      [teacher.workspaceId, JSON.stringify({ grade: gradeName, subject: 'ریاضی', text: 'نمونه' })]
    );

    const renamed = await api(
      ctx,
      'PATCH',
      `/admin/taxonomy/grades/${gradeId}`,
      { name: renamedGrade },
      state.token
    );
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.name, renamedGrade);
    const stored = await ctx.dataSource.query(`SELECT payload FROM questions WHERE id = $1`, [question[0].id]);
    assert.equal(stored[0].payload.grade, renamedGrade, 'the question reference follows the rename');
    assert.ok((await countAudit('admin.taxonomy.grade_updated')) >= 1);

    const deactivateNoReauth = await api(
      ctx,
      'PATCH',
      `/admin/taxonomy/grades/${gradeId}`,
      { active: false, reason: 'حذف از فرم‌ها' },
      state.token
    );
    assert.equal(deactivateNoReauth.status, 403);
    assert.equal(deactivateNoReauth.body.error.code, 'REAUTH_REQUIRED');

    const deactivateNoReason = await api(
      ctx,
      'PATCH',
      `/admin/taxonomy/grades/${gradeId}`,
      { active: false },
      state.token,
      { 'x-admin-reauth': taxonomyGrant }
    );
    assert.equal(deactivateNoReason.status, 422);

    const deactivated = await api(
      ctx,
      'PATCH',
      `/admin/taxonomy/grades/${gradeId}`,
      { active: false, reason: 'خروج از فرم‌های ثبت سؤال' },
      state.token,
      { 'x-admin-reauth': taxonomyGrant }
    );
    assert.equal(deactivated.status, 200, JSON.stringify(deactivated.body));
    assert.equal(deactivated.body.active, false);
  });

  await t.test('a new taxonomy entry cannot duplicate an existing name', async () => {
    const duplicate = await api(ctx, 'POST', '/admin/taxonomy/grades', { name: renamedGrade }, state.token);
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  });

  await t.test('the legacy taxonomy route enforces the same confirmation and audit as the admin screen', async () => {
    const legacyName = `پایهٔ مسیر قدیمی ${Date.now()}`;
    const created = await api(ctx, 'POST', '/taxonomy/grades', { name: legacyName }, state.token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const legacyId = created.body.id as string;
    assert.equal(await countAudit('admin.taxonomy.grade_created'), 2, 'the legacy create is audited too');

    // A teacher may not write the catalog through this route either.
    const teacherWrite = await api(ctx, 'POST', '/taxonomy/grades', { name: legacyName + ' teacher' }, teacher.token);
    assert.equal(teacherWrite.status, 403, 'a teacher cannot write the catalog');

    // Deactivating an entry removes it from every teacher form, so the legacy
    // route may not be a way around the confirmation the admin screen enforces.
    const noReauth = await api(
      ctx,
      'PATCH',
      `/taxonomy/grades/${legacyId}`,
      { active: false, reason: 'خروج از فرم‌ها' },
      state.token
    );
    assert.equal(noReauth.status, 403, JSON.stringify(noReauth.body));
    assert.equal(noReauth.body.error.code, 'REAUTH_REQUIRED');

    const noReason = await api(
      ctx,
      'PATCH',
      `/taxonomy/grades/${legacyId}`,
      { active: false },
      state.token,
      { 'x-admin-reauth': taxonomyGrant }
    );
    assert.equal(noReason.status, 422, 'deactivation through the legacy route needs a reason');

    const deactivated = await api(
      ctx,
      'PATCH',
      `/taxonomy/grades/${legacyId}`,
      { active: false, reason: 'خروج از فرم‌های ثبت سؤال' },
      state.token,
      { 'x-admin-reauth': taxonomyGrant }
    );
    assert.equal(deactivated.status, 200, JSON.stringify(deactivated.body));
    assert.equal(deactivated.body.active, false);

    const rows = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events
        WHERE action = 'admin.taxonomy.grade_updated' AND entity_id = $1
        ORDER BY created_at DESC`,
      [legacyId]
    );
    assert.ok(rows.length >= 1, 'the legacy update is audited');
    const metadata = typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
    assert.equal(metadata.source, 'legacy_taxonomy_route');
    assert.equal(metadata.active, false);
    assert.equal(metadata.reason, 'خروج از فرم‌های ثبت سؤال');
  });

  // ------------------------------------------------------- migration rollback

  await t.test('the platform operations migration rolls back and re-applies', async () => {
    const { PlatformOperations1700000003000 } = await import(
      '../database/migrations/1700000003000-PlatformOperations'
    );
    const migration = new PlatformOperations1700000003000();
    const runner = ctx.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await migration.down(runner);
      const dropped = await runner.query(`SELECT to_regclass('public.platform_settings') AS t`);
      assert.equal(dropped[0].t, null, 'the settings table is removed');
      await migration.up(runner);
      const restored = await runner.query(
        `SELECT to_regclass('public.platform_settings') AS a,
                to_regclass('public.feature_flags') AS b,
                to_regclass('public.ai_quota_adjustments') AS c`
      );
      assert.ok(restored[0].a && restored[0].b && restored[0].c, 'the migration re-applies cleanly');
    } finally {
      await runner.release();
    }
  });
});
