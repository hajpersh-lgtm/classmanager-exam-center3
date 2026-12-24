import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The class trend, end to end against real PostgreSQL.
 *
 * Proven here: when one exam is assigned to two classes, a class filter averages
 * only that class's own answer sheets — the other class's results never leak into
 * its trend. The unfiltered series stays a workspace-wide aggregate and says so,
 * an exam not assigned to the chosen class is not a point of its trend, and
 * switching the filter changes nothing that is stored.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'analytics-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'analytics-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_analytics_trend_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('exam analytics — class trend isolates each class of a shared exam', async (t) => {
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

  async function teacher(name: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('trend');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'آزمون', lastName: 'روند' });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  type Owner = { token: string; workspaceId: string; userId: string };

  async function createClass(owner: Owner, name: string) {
    const created = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name, grade: 'ششم' }, owner.token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function createQuestion(owner: Owner, payload: Record<string, unknown>) {
    const created = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/questions`, payload, owner.token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function createExam(owner: Owner, title: string, questionIds: string[], points: number) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title,
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes: 30,
        questions: questionIds.map((questionId) => ({ questionId, points }))
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body.id as string;
  }

  async function assign(owner: Owner, examId: string, classId: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function createStudent(owner: Owner, fullName: string, classId: string) {
    const nationalCode = helpers.uniqueNationalCode();
    const password = 'Student123';
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName, classId, nationalCode, password },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { id: created.body.id as string, token: login.body.accessToken as string };
  }

  async function runAttempt(student: { token: string }, assignmentId: string, answers: Record<string, unknown>) {
    const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, {}, student.token);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const attemptId = start.body.attempt.id as string;
    for (const [questionId, answer] of Object.entries(answers)) {
      const saved = await helpers.api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${questionId}`, { answer }, student.token);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
    }
    const done = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, student.token);
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return attemptId;
  }

  const mcq = (text: string, correct: number) => ({
    type: 'mcq',
    text,
    options: ['گزینه ۱', 'گزینه ۲', 'گزینه ۳', 'گزینه ۴'],
    correct,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'عدد',
    topic: 'محاسبه'
  });

  // ------------------------------------------------------- owner workspace

  const owner = await teacher('Trend Owner');
  const classA = await createClass(owner, 'ششم الف');
  const classB = await createClass(owner, 'ششم ب');

  // A historical exam shared by both classes, 4 × 5 = 20 points. A published
  // exam must total exactly 20, so the four questions share the total evenly
  // and every percentage below is the same as it would be on a 4-point exam.
  const historyQuestions = [
    await createQuestion(owner, mcq('سؤال تاریخی ۱', 0)),
    await createQuestion(owner, mcq('سؤال تاریخی ۲', 1)),
    await createQuestion(owner, mcq('سؤال تاریخی ۳', 2)),
    await createQuestion(owner, mcq('سؤال تاریخی ۴', 3))
  ];
  const historyExam = await createExam(owner, 'آزمون مشترک پایه', historyQuestions, 5);
  const historyForA = await assign(owner, historyExam, classA);
  const historyForB = await assign(owner, historyExam, classB);

  // The current exam belongs to class A only, 2 × 10 = 20 points.
  const currentQuestions = [await createQuestion(owner, mcq('سؤال جاری ۱', 0)), await createQuestion(owner, mcq('سؤال جاری ۲', 1))];
  const currentExam = await createExam(owner, 'آزمون جاری الف', currentQuestions, 10);
  const currentForA = await assign(owner, currentExam, classA);

  const a1 = await createStudent(owner, 'دانش‌آموز الف یک', classA);
  const a2 = await createStudent(owner, 'دانش‌آموز الف دو', classA);
  const b1 = await createStudent(owner, 'دانش‌آموز ب یک', classB);
  const b2 = await createStudent(owner, 'دانش‌آموز ب دو', classB);

  // Class A: half of the shared history (10 of 20 = 50%).
  const halfHistory = {
    [historyQuestions[0]]: 0,
    [historyQuestions[1]]: 1,
    [historyQuestions[2]]: 0,
    [historyQuestions[3]]: 0
  };
  // Class B: full marks on the shared history (20 of 20 = 100%).
  const fullHistory = {
    [historyQuestions[0]]: 0,
    [historyQuestions[1]]: 1,
    [historyQuestions[2]]: 2,
    [historyQuestions[3]]: 3
  };
  for (const student of [a1, a2]) await runAttempt(student, historyForA, halfHistory);
  for (const student of [b1, b2]) await runAttempt(student, historyForB, fullHistory);

  // Class A on the current exam: one full, one half → 75% average.
  await runAttempt(a1, currentForA, { [currentQuestions[0]]: 0, [currentQuestions[1]]: 1 });
  await runAttempt(a2, currentForA, { [currentQuestions[0]]: 0, [currentQuestions[1]]: 0 });

  // A second workspace, so workspace separation is exercised on real data.
  const outsider = await teacher('Trend Outsider');
  const outsiderClass = await createClass(outsider, 'کلاس دیگر');
  const outsiderQuestion = await createQuestion(outsider, mcq('سؤال فضای دیگر', 0));
  const outsiderExam = await createExam(outsider, 'آزمون فضای دیگر', [outsiderQuestion], 20);
  const outsiderAssignment = await assign(outsider, outsiderExam, outsiderClass);
  const outsiderStudent = await createStudent(outsider, 'دانش‌آموز فضای دیگر', outsiderClass);
  await runAttempt(outsiderStudent, outsiderAssignment, { [outsiderQuestion]: 0 });

  const storedBefore = await ctx.dataSource.query(
    `SELECT
       (SELECT count(*)::int FROM exam_attempts) AS attempts,
       (SELECT count(*)::int FROM grading_records) AS records,
       (SELECT coalesce(sum(total), 0)::text FROM grading_records) AS score_total,
       (SELECT coalesce(sum(max_score), 0)::text FROM grading_records) AS score_max,
       (SELECT md5(string_agg(published_snapshot::text, '|' ORDER BY id)) FROM exams WHERE published_snapshot IS NOT NULL) AS snapshots`
  );

  // ----------------------------------------------------- class A trend only

  const classAReport = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${currentExam}?classId=${classA}`,
    undefined,
    owner.token
  );
  assert.equal(classAReport.status, 200, JSON.stringify(classAReport.body));
  const trendA = classAReport.body.class.trend;
  assert.equal(trendA.scope, 'class');
  assert.equal(trendA.classId, classA);
  assert.equal(trendA.available, true);
  assert.equal(trendA.points.length, 2, 'class A sees its shared history and its own current exam');
  assert.equal(trendA.points[0].examId, historyExam);
  assert.equal(trendA.points[0].percentage, 50, 'class A averages only its own sheets, never class B full marks');
  assert.equal(trendA.points[0].attempts, 2, 'only two class A answer sheets feed the point');
  assert.equal(trendA.points[1].examId, currentExam);
  assert.equal(trendA.points[1].percentage, 75);
  assert.equal(trendA.points[1].attempts, 2);
  assert.equal(trendA.points[1].current, true);
  assert.equal(trendA.delta, 25);
  assert.equal(trendA.direction, 'up');

  // ----------------------------------------------------- class B trend only

  const classBReport = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${currentExam}?classId=${classB}`,
    undefined,
    owner.token
  );
  assert.equal(classBReport.status, 200, JSON.stringify(classBReport.body));
  const trendB = classBReport.body.class.trend;
  assert.equal(trendB.scope, 'class');
  assert.equal(trendB.points.length, 1, 'the current exam is not assigned to class B');
  assert.equal(trendB.points[0].examId, historyExam);
  assert.equal(trendB.points[0].percentage, 100, 'class B averages only its own full-mark sheets');
  assert.equal(trendB.points[0].attempts, 2);
  assert.ok(!trendB.points.some((point: any) => point.examId === currentExam), 'an exam not assigned to class B is not its trend point');
  assert.equal(trendB.available, false, 'one point cannot draw a trend line');
  assert.equal(classBReport.body.class.scores.count, 0, 'class B has no sheet in the current exam');

  // ------------------------------------------- unfiltered workspace aggregate

  const workspaceReport = await helpers.api(ctx, 'GET', `/analytics/exams/${currentExam}`, undefined, owner.token);
  assert.equal(workspaceReport.status, 200, JSON.stringify(workspaceReport.body));
  const trendAll = workspaceReport.body.class.trend;
  assert.equal(trendAll.scope, 'workspace', 'the unfiltered series says it spans the workspace');
  assert.equal(trendAll.classId, null);
  assert.equal(trendAll.points.length, 2);
  assert.equal(trendAll.points[0].examId, historyExam);
  assert.equal(trendAll.points[0].percentage, 75, 'the workspace history averages all four sheets');
  assert.equal(trendAll.points[0].attempts, 4);
  assert.equal(trendAll.points[1].examId, currentExam);
  assert.equal(trendAll.points[1].percentage, 75);
  assert.equal(trendAll.points[1].attempts, 2);
  assert.equal(trendAll.delta, 0);
  assert.equal(trendAll.direction, 'flat');

  // ------------------------------------------------- workspace separation

  assert.ok(
    !trendAll.points.some((point: any) => point.examId === outsiderExam),
    'another workspace exam never appears in this workspace trend'
  );
  const foreign = await helpers.api(ctx, 'GET', `/analytics/exams/${currentExam}`, undefined, outsider.token);
  assert.equal(foreign.status, 403, 'another workspace cannot read this exam trend');
  const foreignFilter = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${currentExam}?classId=${outsiderClass}`,
    undefined,
    outsider.token
  );
  assert.equal(foreignFilter.status, 403, 'another workspace class filter is refused too');

  // ------------------------------------- switching the filter never writes data

  const storedAfter = await ctx.dataSource.query(
    `SELECT
       (SELECT count(*)::int FROM exam_attempts) AS attempts,
       (SELECT count(*)::int FROM grading_records) AS records,
       (SELECT coalesce(sum(total), 0)::text FROM grading_records) AS score_total,
       (SELECT coalesce(sum(max_score), 0)::text FROM grading_records) AS score_max,
       (SELECT md5(string_agg(published_snapshot::text, '|' ORDER BY id)) FROM exams WHERE published_snapshot IS NOT NULL) AS snapshots`
  );
  assert.deepEqual(storedAfter, storedBefore, 'answer sheets, grading records and snapshots are untouched');
});
