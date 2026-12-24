import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * R11 — the hot list endpoints must not issue one query per row.
 *
 * The regression these tests pin is shape, not a magic number: the cost of a
 * page must stay flat as the number of assignments or published exams grows.
 * The pre-R11 code ran four queries per assignment in the student portal and
 * two per published exam in the analytics trend, so the "growth" assertion
 * below failed by a wide margin before the batching change.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'perfq-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'perfq-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://localhost:55432/cmec_test';
const DB_NAME = `cmec_perfq_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('hot list endpoints keep a flat query cost as rows grow', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: withDatabase(BASE_URL, 'postgres') });
  (admin as any).__perfqAdmin = true;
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

  // Count every statement the application connection executes. The admin
  // client is excluded so fixture/setup traffic cannot skew a measurement.
  const pg = await import('pg');
  const counter = { count: 0 };
  const proto = (pg as any).Client.prototype;
  const originalQuery = proto.query;
  proto.query = function patched(this: any, ...args: any[]) {
    if (!this.__perfqAdmin) counter.count += 1;
    return originalQuery.apply(this, args);
  };
  t.after(() => { proto.query = originalQuery; });

  async function counted<T>(fn: () => Promise<T>): Promise<{ value: T; queries: number }> {
    counter.count = 0;
    const value = await fn();
    return { value, queries: counter.count };
  }

  // ---- fixture -------------------------------------------------------------
  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('perfq');
  const password = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'Perf Queries', email, password, workspaceName: 'Perf Queries workspace'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'Perf', lastName: 'Queries' });
  const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  const teacher = { token: login.body.accessToken as string, workspaceId: registered.body.workspace.id as string };

  const created = await helpers.api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/classes`, { name: 'کلاس سرعت' }, teacher.token);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const classId = created.body.id as string;

  const question = await helpers.api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/questions`, {
    type: 'mcq',
    text: '۲ + ۲ چند است؟',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
    points: 20,
    subject: 'ریاضی',
    grade: 'ششم'
  }, teacher.token);
  assert.equal(question.status, 201, JSON.stringify(question.body));

  const nationalCode = helpers.uniqueNationalCode();
  const studentPassword = 'Student123';
  const student = await helpers.api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/students`, {
    fullName: 'دانش‌آموز سرعت', classId, nationalCode, password: studentPassword
  }, teacher.token);
  assert.equal(student.status, 201, JSON.stringify(student.body));
  const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: studentPassword });
  assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
  const studentToken = studentLogin.body.accessToken as string;

  const examIds: string[] = [];
  async function publishAndAssign(title: string) {
    const exam = await helpers.api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/exams`, {
      title, grade: 'ششم', subject: 'ریاضی', durationMinutes: 30,
      // Every published exam must total exactly 20 points.
      questions: [{ questionId: question.body.id, points: 20 }]
    }, teacher.token);
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, teacher.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const assigned = await helpers.api(ctx, 'POST', `/workspaces/${teacher.workspaceId}/assignments`, {
      examId: exam.body.id, classId
    }, teacher.token);
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    examIds.push(exam.body.id as string);
  }

  async function measureStudentAssignments() {
    return counted(async () => {
      const response = await helpers.api(ctx, 'GET', '/student/assignments', undefined, studentToken);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body as any[];
    });
  }

  async function measureExamAnalytics() {
    return counted(async () => {
      const response = await helpers.api(ctx, 'GET', `/analytics/exams/${examIds[0]}`, undefined, teacher.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    });
  }

  // ---- small fixture: 3 exams ---------------------------------------------
  for (let i = 0; i < 3; i += 1) await publishAndAssign('آزمون سرعت ' + i);
  const smallAssignments = await measureStudentAssignments();
  assert.equal(smallAssignments.value.length, 3);
  const smallAnalytics = await measureExamAnalytics();

  // ---- larger fixture: 12 exams -------------------------------------------
  for (let i = 3; i < 12; i += 1) await publishAndAssign('آزمون سرعت ' + i);
  const largeAssignments = await measureStudentAssignments();
  assert.equal(largeAssignments.value.length, 12);
  const largeAnalytics = await measureExamAnalytics();

  // A per-row query shape would add ~4 queries per new assignment and ~2 per
  // new published exam. Batching keeps the growth within a couple of queries.
  t.diagnostic(
    `student assignments: ${smallAssignments.queries} queries for 3 rows → ${largeAssignments.queries} for 12 rows`
  );
  t.diagnostic(
    `exam analytics: ${smallAnalytics.queries} queries for 3 published exams → ${largeAnalytics.queries} for 12`
  );
  const assignmentGrowth = largeAssignments.queries - smallAssignments.queries;
  assert.ok(
    assignmentGrowth <= 3,
    `student assignment list grew by ${assignmentGrowth} queries for 9 extra rows (${smallAssignments.queries} → ${largeAssignments.queries}); it must stay flat`
  );
  const analyticsGrowth = largeAnalytics.queries - smallAnalytics.queries;
  assert.ok(
    analyticsGrowth <= 3,
    `exam analytics grew by ${analyticsGrowth} queries for 9 extra published exams (${smallAnalytics.queries} → ${largeAnalytics.queries}); it must stay flat`
  );

  // The rows still carry what the portal needs after batching.
  const first = largeAssignments.value[0];
  assert.ok(first.assignmentId && first.examId && typeof first.canStart === 'boolean');
  assert.ok(largeAnalytics.value.class && Array.isArray(largeAnalytics.value.class.trend.points));
});
