import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The exam report's per-question accuracy, end to end against real PostgreSQL.
 *
 * Proven here: the accuracy of a question is computed over the real answers it
 * received, never over every graded sheet. A question two students answered
 * correctly and one left blank stays at 100% (not 2/3), a question nobody
 * answered has no accuracy at all (null, never 0%), and «بیشترین خطا» lists
 * only questions somebody actually got wrong.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'report-accuracy-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'report-accuracy-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_report_accuracy_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** A connection URL with its password removed, safe to put in a failure message. */
function redacted(url: string): string {
  return url.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
}

/** The error as a short readable string for an actionable failure message. */
function describeError(error: any): string {
  const code = error && error.code ? String(error.code) + ': ' : '';
  return code + String((error && (error.message || error)) || 'unknown error');
}

test('exam report — accuracy counts real answers only', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  // The helpers read these when they load, so they must be set before the import.
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  // This test proves the report's arithmetic against real PostgreSQL, so it
  // must never pass without its own database.
  const admin = new Client({ connectionString: BASE_URL });
  try {
    await admin.connect();
  } catch (error: any) {
    await admin.end().catch(() => {});
    throw new Error(
      `cannot connect to the test PostgreSQL at ${redacted(BASE_URL)} (${describeError(error)}). ` +
        'Start the test database and re-run `npm test` from backend/.'
    );
  }
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    if (error?.code !== '42P04') {
      await admin.end().catch(() => {});
      throw new Error(
        `cannot create the isolated test database ${DB_NAME} on ${redacted(BASE_URL)} (${describeError(error)}). ` +
          'The role in DATABASE_URL_TEST must be allowed to CREATE DATABASE (the CI postgres superuser is); ' +
          'point the test at such a server instead of skipping it.'
      );
    }
    // A duplicate can only be a database left behind by an interrupted run.
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  // A working teacher and workspace, the same fixture the other suites use.
  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('report');
  const password = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'Report Teacher',
    email,
    password,
    workspaceName: 'Report workspace'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  const token = login.body.accessToken as string;
  const workspaceId = registered.body.workspace.id as string;

  const questionPath = `/workspaces/${workspaceId}/questions`;
  const makeQuestion = async (text: string): Promise<string> => {
    const created = await helpers.api(
      ctx,
      'POST',
      questionPath,
      { type: 'mcq', text, options: ['الف', 'ب'], correct: 0 },
      token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  };

  // Three questions: one everyone answers correctly, one somebody gets wrong,
  // and one nobody answers at all.
  const answeredRight = await makeQuestion('همه این سؤال را درست پاسخ می‌دهند.');
  const missed = await makeQuestion('یک دانش‌آموز این سؤال را نادرست پاسخ می‌دهد.');
  const neverAnswered = await makeQuestion('هیچ دانش‌آموزی این سؤال را پاسخ نمی‌دهد.');

  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${workspaceId}/exams`,
    {
      title: 'آزمون دقت',
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 20,
      // The three marks add up to the 20 points publishing requires; the
      // accuracy counts below are per answer, so the split does not change them.
      questions: [
        { questionId: answeredRight, points: 7 },
        { questionId: missed, points: 7 },
        { questionId: neverAnswered, points: 6 }
      ]
    },
    token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  const examId = exam.body.id as string;
  const published = await helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, token);
  assert.equal(published.status, 201, JSON.stringify(published.body));

  const classroom = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name: 'کلاس دقت' }, token);
  assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
  const assignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${workspaceId}/assignments`,
    { examId, classId: classroom.body.id },
    token
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

  // Student one: both questions right. Student two: the second one wrong.
  // Student three: leaves the first one blank and never touches the third.
  const plans: Array<{ seed: number; answers: Array<[string, number]> }> = [
    { seed: 990001, answers: [[answeredRight, 0], [missed, 0]] },
    { seed: 990002, answers: [[answeredRight, 0], [missed, 1]] },
    { seed: 990003, answers: [[missed, 0]] }
  ];
  for (const plan of plans) {
    const nationalCode = helpers.fixtureNationalCode(plan.seed);
    const studentPassword = 'Student123';
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${workspaceId}/students`,
      { fullName: 'دانش‌آموز ' + plan.seed, classId: classroom.body.id, nationalCode, password: studentPassword },
      token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: studentPassword });
    assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
    const studentToken = studentLogin.body.accessToken as string;
    const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const attemptId = start.body.attempt.id as string;
    for (const [questionId, answer] of plan.answers) {
      const saved = await helpers.api(
        ctx,
        'PUT',
        `/student/attempts/${attemptId}/answers/${questionId}`,
        { answer },
        studentToken
      );
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
    }
    const submitted = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  }

  const report = await helpers.api(ctx, 'GET', `/exams/${examId}/report`, undefined, token);
  assert.equal(report.status, 200, JSON.stringify(report.body));
  const row = (questionId: string) => report.body.questions.find((item: any) => item.questionId === questionId);

  const rightRow = row(answeredRight);
  assert.ok(rightRow, 'the question everyone answered appears in the analytics');
  assert.equal(rightRow.answered, 2, 'two students answered it');
  assert.equal(rightRow.correct, 2);
  assert.equal(rightRow.incorrect, 0);
  assert.equal(rightRow.accuracy, 100, 'the blank sheet never lowers the accuracy of the answered ones');

  const missedRow = row(missed);
  assert.ok(missedRow, 'the question somebody got wrong appears in the analytics');
  assert.equal(missedRow.answered, 3);
  assert.equal(missedRow.correct, 2);
  assert.equal(missedRow.incorrect, 1);
  assert.equal(missedRow.accuracy, 66.7);

  const neverRow = row(neverAnswered);
  assert.ok(neverRow, 'the question nobody answered appears in the analytics');
  assert.equal(neverRow.answered, 0);
  assert.equal(neverRow.correct, 0);
  assert.equal(neverRow.incorrect, 0);
  assert.equal(neverRow.accuracy, null, 'a question with no valid answer has no accuracy, never 0%');

  // «بیشترین خطا» is only what somebody actually missed, and the question
  // everyone answered correctly is never in it — whatever the blank sheets do.
  const missedIds = report.body.mostMissed.map((item: any) => item.questionId);
  assert.deepEqual(missedIds, [missed], 'only the question with a wrong answer is listed as most missed');
  assert.ok(!missedIds.includes(answeredRight), 'a question everyone answered correctly is not most missed');
  assert.ok(!missedIds.includes(neverAnswered), 'a question nobody answered is not most missed');

  const correctIds = report.body.mostCorrect.map((item: any) => item.questionId);
  assert.equal(correctIds[0], answeredRight, 'the fully correct question leads the most-correct list');
});
