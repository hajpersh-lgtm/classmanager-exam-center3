import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * R5 — Super Admin AI provider status, end to end against real PostgreSQL.
 *
 * Proves the authorization matrix (anonymous/teacher/student refused, super
 * admin allowed), every operational state (unconfigured, disabled, unverified,
 * failing, healthy), that the panel's data comes from the usage ledger rather
 * than a provider call, and that no credential, raw provider message, teacher
 * or student identity can appear in the response.
 */
process.env.NODE_ENV = 'test';
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'ai-status-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'ai-status-national-code-encryption-key-2026';
process.env.AI_PROVIDER = 'mock';
process.env.AI_MODEL = 'mock-model-1';
process.env.AI_API_KEY = 'sk-status-test-secret-value-123456';
process.env.AI_TIMEOUT_MS = '2000';
const BOOTSTRAP_SECRET = 'ai-status-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://postgres@localhost:55432/cmec_test';
const DB_NAME = `cmec_aistatus_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('AI provider status — authorization, states and secret hygiene', async (t) => {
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
  const state: { token: string; password: string; adminId: string } = {
    token: '',
    password: 'AiStatusAdminPassword123!',
    adminId: ''
  };

  async function bootstrapAdmin() {
    const created = await api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر وضعیت', email: helpers.uniqueEmail('ai-status-admin'), password: 'BootstrapSecret12345!' },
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
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'وضعیت', lastName: 'ارائه‌دهنده' });
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      id: registered.body.user.id as string,
      workspaceId: registered.body.workspace.id as string,
      email,
      token: login.body.accessToken as string
    };
  }

  async function createStudent(teacher: { token: string; workspaceId: string }) {
    const classroom = await api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/classes`, { name: 'کلاس وضعیت', grade: 'ششم' }, teacher.token);
    assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
    const nationalCode = helpers.uniqueNationalCode();
    const password = 'Student123';
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${teacher.workspaceId}/students`,
      { fullName: 'دانش‌آموز وضعیت', classId: classroom.body.id, nationalCode, password },
      teacher.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await api(ctx, 'POST', '/auth/student/login', { nationalCode, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { id: created.body.id as string, token: login.body.accessToken as string };
  }

  await bootstrapAdmin();
  const teacher = await createTeacher('ai-status');
  const student = await createStudent(teacher);

  await t.test('anonymous, teacher and student callers are refused', async () => {
    const anonymous = await api(ctx, 'GET', '/admin/ai/status');
    assert.equal(anonymous.status, 401);
    const teacherCall = await api(ctx, 'GET', '/admin/ai/status', undefined, teacher.token);
    assert.equal(teacherCall.status, 403, JSON.stringify(teacherCall.body));
    const studentCall = await api(ctx, 'GET', '/admin/ai/status', undefined, student.token);
    assert.equal(studentCall.status, 403, JSON.stringify(studentCall.body));
    const adminCall = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
    assert.equal(adminCall.status, 200, JSON.stringify(adminCall.body));
  });

  await t.test('with no telemetry the state is configured but unverified', async () => {
    const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body;
    assert.equal(body.configured, true);
    assert.equal(body.provider, 'mock');
    assert.equal(body.model, 'mock-model-1');
    assert.equal(body.timeoutMs, 2000);
    assert.equal(body.enabled.platform, true);
    assert.equal(body.enabled.feature, true);
    assert.equal(body.enabled.effective, true);
    assert.equal(body.state, 'unverified');
    assert.equal(body.lastSuccessAt, null);
    assert.equal(body.lastFailureAt, null);
    assert.equal(body.lastError, null);
    assert.equal(body.telemetry.available, true);
    assert.equal(body.telemetry.recentWindowHours, 24);
  });

  await t.test('a recent failure newer than the last success is reported as failing', async () => {
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, model, status, error_code, latency_ms, metadata, created_at)
       VALUES ($1, 'test.status', 'mock', 'mock-model-1', 'failed', 'AI_TIMEOUT', 5, '{}'::jsonb, now() - interval '5 minutes')`,
      [teacher.id]
    );
    const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.state, 'failing');
    assert.equal(response.body.lastError.code, 'AI_TIMEOUT');
    assert.match(response.body.lastError.label, /زمان پاسخ/);
    assert.ok(response.body.lastFailureAt);
  });

  await t.test('a newer success is reported as healthy, based on the ledger', async () => {
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, model, status, latency_ms, metadata)
       VALUES ($1, 'test.status', 'mock', 'mock-model-1', 'succeeded', 12, '{}'::jsonb)`,
      [teacher.id]
    );
    const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.state, 'healthy');
    assert.ok(response.body.lastSuccessAt);
  });

  await t.test('a disabled feature flag is reported as configured but disabled', async () => {
    const grant = await api(ctx, 'POST', '/admin/reauth', { password: state.password, scope: 'platform.settings' }, state.token);
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    const disabled = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/ai.generate',
      { enabled: false, reason: 'آزمون وضعیت ارائه‌دهنده' },
      state.token,
      { 'x-admin-reauth': grant.body.token }
    );
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.state, 'disabled');
    assert.equal(response.body.enabled.feature, false);
    assert.equal(response.body.enabled.effective, false);

    const enabled = await api(
      ctx,
      'PUT',
      '/admin/feature-flags/ai.generate',
      { enabled: true, reason: 'پایان آزمون وضعیت' },
      state.token,
      { 'x-admin-reauth': grant.body.token }
    );
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  });

  await t.test('an unconfigured provider reports not configured and still answers', async () => {
    const previousProvider = process.env.AI_PROVIDER;
    const previousModel = process.env.AI_MODEL;
    process.env.AI_PROVIDER = '';
    process.env.AI_MODEL = '';
    try {
      const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.configured, false);
      assert.equal(response.body.provider, null);
      assert.equal(response.body.model, null);
      assert.equal(response.body.state, 'not_configured');
      assert.equal(response.body.enabled.effective, false);
    } finally {
      process.env.AI_PROVIDER = previousProvider;
      process.env.AI_MODEL = previousModel;
    }
  });

  await t.test('the status endpoint makes no provider call', async () => {
    const previousProvider = process.env.AI_PROVIDER;
    const previousKey = process.env.AI_API_KEY;
    process.env.AI_PROVIDER = 'gemini';
    process.env.AI_API_KEY = 'bogus-key-that-would-fail-a-real-call';
    try {
      const startedAt = Date.now();
      const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
      const elapsed = Date.now() - startedAt;
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.provider, 'gemini');
      assert.ok(elapsed < 1500, `the endpoint answered in ${elapsed}ms without contacting the provider`);
    } finally {
      process.env.AI_PROVIDER = previousProvider;
      process.env.AI_API_KEY = previousKey;
    }
  });

  await t.test('no secret, raw error, teacher or student identity is ever returned', async () => {
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, model, status, error_code, latency_ms, metadata, created_at)
       VALUES ($1, 'test.status', 'mock', 'mock-model-1', 'failed', 'AI_UNAVAILABLE', 5, '{"message":"raw provider body"}'::jsonb, now() - interval '1 minute')`,
      [teacher.id]
    );
    const response = await api(ctx, 'GET', '/admin/ai/status', undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const serialized = JSON.stringify(response.body);
    assert.doesNotMatch(serialized, /sk-status-test-secret-value-123456/);
    assert.doesNotMatch(serialized, /bogus-key-that-would-fail-a-real-call/);
    assert.doesNotMatch(serialized, /apiKey|api_key|AI_API_KEY|authorization|x-goog-api-key/i);
    assert.doesNotMatch(serialized, /raw provider body|stack|prompt/i);
    assert.doesNotMatch(serialized, new RegExp(teacher.id));
    assert.doesNotMatch(serialized, new RegExp(student.id));
    assert.doesNotMatch(serialized, new RegExp(teacher.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  await t.test('observability is protected, aggregated and contains no identities or provider payloads', async () => {
    await ctx.dataSource.query(
      `INSERT INTO ai_usage_events (user_id, feature, provider, model, status, latency_ms, metadata)
       VALUES ($1, 'test.observability', 'mock', 'mock-model-1', 'succeeded', 120,
         '{"taskKey":"cmq.question_generation","routeMode":"automatic","attemptCount":2,"fallbackUsed":true,"cost":0.0012,"costCurrency":"USD","message":"must not leak"}'::jsonb)`,
      [teacher.id]
    );
    await ctx.dataSource.query(
      `INSERT INTO ai_provider_circuit_breakers
        (task_key, provider, model, state, failures, reopen_count, opened_until)
       VALUES ('cmq.question_generation', 'mock', 'mock-model-1', 'open', 5, 1, now() + interval '1 minute')`
    );
    await ctx.dataSource.query(
      `INSERT INTO ai_task_spend_budgets (task_key, daily_budget_usd, reason)
       VALUES ('cmq.question_generation', 1.0, 'observability test')`
    );
    await ctx.dataSource.query(
      `INSERT INTO ai_task_spend_daily (task_key, utc_day, spent_usd, reserved_usd)
       VALUES ('cmq.question_generation', (now() AT TIME ZONE 'UTC')::date, 0.25, 0.05)`
    );

    const anonymous = await api(ctx, 'GET', '/admin/ai/observability');
    assert.equal(anonymous.status, 401);
    const teacherCall = await api(ctx, 'GET', '/admin/ai/observability', undefined, teacher.token);
    assert.equal(teacherCall.status, 403);
    const response = await api(ctx, 'GET', '/admin/ai/observability', undefined, state.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body;
    assert.equal(body.windowHours, 24);
    const activity = body.activity.find((row: any) => row.taskKey === 'cmq.question_generation' && row.provider === 'mock');
    assert.ok(activity);
    assert.ok(activity.requests >= 1);
    assert.ok(activity.succeeded >= 1);
    assert.ok(activity.fallbackRequests >= 1);
    assert.equal(Number(activity.costUsd), 0.0012);
    const circuit = body.circuits.find((row: any) => row.taskKey === 'cmq.question_generation' && row.provider === 'mock');
    assert.ok(circuit);
    assert.equal(circuit.state, 'open');
    const budget = body.budgets.find((row: any) => row.taskKey === 'cmq.question_generation');
    assert.ok(budget);
    assert.equal(Number(budget.dailyBudgetUsd), 1);
    assert.equal(Number(budget.spentUsd), 0.25);
    assert.equal(Number(budget.reservedUsd), 0.05);
    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /must not leak|message|prompt|apiKey|authorization/i);
    assert.doesNotMatch(serialized, new RegExp(teacher.id));
    assert.doesNotMatch(serialized, new RegExp(student.id));
    assert.doesNotMatch(serialized, new RegExp(teacher.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

});
