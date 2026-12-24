import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * R1 — offline LaTeX formulas, end to end against real PostgreSQL.
 *
 * Proven here: a formula array survives create, edit, duplicate and retrieval;
 * the API bounds and normalizes it instead of trusting the client; a published
 * exam freezes the formulas it was published with; a student attempt keeps its
 * own snapshot after the bank question changes; and the shared exam bank shows
 * the same sources to its readers.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'formulas-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'formulas-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_formulas_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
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

test('question formulas — persistence, snapshots and student attempts', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  // The helpers read these when they load, so they must be set before the import.
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  // This test proves formula persistence against real PostgreSQL, so it must
  // never pass without its own database. A failure here is a test failure with
  // the reason and the fix, never a skip and never an early success.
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
    // 42P04 duplicate_database: this exact pid+random name can only be a
    // database left behind by an interrupted run. Replace it, so the test never
    // runs on stale schema or rows and never passes on a duplicate.
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${DB_NAME}`);
    } catch (retryError: any) {
      await admin.end().catch(() => {});
      throw new Error(
        `a leftover test database ${DB_NAME} exists and could not be replaced (${describeError(retryError)}). ` +
          `Drop it manually (DROP DATABASE ${DB_NAME} WITH (FORCE)) and re-run the test.`
      );
    }
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  async function teacher() {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('formula');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Formula Teacher',
      email,
      password,
      workspaceName: 'Formula workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'نگار', lastName: 'فرمولی' });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  const owner = await teacher();
  const questionPath = `/workspaces/${owner.workspaceId}/questions`;
  const formulas = ['\\frac{1}{2}', 'x^{2}+y^{2}=z^{2}', '\\sqrt[3]{27}'];

  let questionId = '';
  let examId = '';
  let entryId = '';
  let studentToken = '';
  let attemptId = '';

  await t.test('a question is created with its formulas and read back unchanged', async () => {
    const created = await helpers.api(
      ctx,
      'POST',
      questionPath,
      { type: 'mcq', text: 'حاصل عبارت زیر را حساب کنید.', options: ['۱', '۲'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی', formulas },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.formulas, formulas);
    questionId = created.body.id;

    const read = await helpers.api(ctx, 'GET', `/questions/${questionId}`, undefined, owner.token);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.formulas, formulas);

    const list = await helpers.api(ctx, 'GET', questionPath, undefined, owner.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.find((item: any) => item.id === questionId) || list.body.items?.find((item: any) => item.id === questionId);
    assert.ok(row, 'the question is listed');
    assert.deepEqual(row.formulas, formulas);
  });

  await t.test('the API bounds and normalizes the formula array instead of trusting it', async () => {
    const many = Array.from({ length: 25 }, (_, index) => `x^{${index}}`);
    const created = await helpers.api(
      ctx,
      'POST',
      questionPath,
      {
        type: 'mcq',
        text: 'سؤال با فرمول‌های زیاد.',
        options: ['۱', '۲'],
        correct: 0,
        grade: 'ششم',
        subject: 'ریاضی',
        formulas: (many as unknown[]).concat([42, null, { latex: '\\pi' }, 'a'.repeat(900)])
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.formulas.length, 20, 'at most twenty formulas are kept');
    assert.equal(created.body.formulas[19], 'x^{19}', 'the order is preserved');
  });

  await t.test('editing the text keeps the formulas; editing the formulas replaces them', async () => {
    const edited = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { text: 'متن تازه سؤال.' }, owner.token);
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.formulas, formulas, 'a text edit never drops the formula sources');

    const replaced = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { formulas: ['\\pi r^{2}'] }, owner.token);
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.deepEqual(replaced.body.formulas, ['\\pi r^{2}']);

    const restored = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { formulas }, owner.token);
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.deepEqual(restored.body.formulas, formulas);
  });

  await t.test('a duplicate keeps the formula sources', async () => {
    const copy = await helpers.api(ctx, 'POST', `/questions/${questionId}/duplicate`, {}, owner.token);
    assert.equal(copy.status, 201, JSON.stringify(copy.body));
    assert.deepEqual(copy.body.formulas, formulas);
  });

  await t.test('the published exam freezes the formulas it was published with', async () => {
    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      // The publish rule needs a 20-point score table in whole quarters, so the
      // single question carries the whole exam mark.
      { title: 'آزمون فرمول', grade: 'ششم', subject: 'ریاضی', durationMinutes: 20, questions: [{ questionId, points: 20 }] },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    examId = exam.body.id;

    const published = await helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));

    const stored = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [examId]);
    assert.deepEqual(stored[0].published_snapshot.questions[0].formulas, formulas);

    const preview = await helpers.api(ctx, 'GET', `/exams/${examId}/preview`, undefined, owner.token);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.exam.questions[0].formulas, formulas, 'the teacher preview typesets the frozen sources');
  });

  await t.test('a student attempt keeps its own formula snapshot after the bank question changes', async () => {
    const classroom = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'کلاس فرمول' }, owner.token);
    assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
    const nationalCode = helpers.fixtureNationalCode(880001);
    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: 'دانش‌آموز فرمول', classId: classroom.body.id, nationalCode, password: 'Student123' },
      owner.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));
    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom.body.id },
      owner.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    studentToken = login.body.accessToken;

    const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    attemptId = start.body.attempt.id;
    assert.deepEqual(start.body.attempt.exam.questions[0].formulas, formulas, 'the student reads the same formulas');

    // The bank question changes after publication; neither the exam nor the
    // attempt may follow it.
    const changed = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { formulas: ['\\text{changed}'] }, owner.token);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    const attempt = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, studentToken);
    assert.equal(attempt.status, 200, JSON.stringify(attempt.body));
    assert.deepEqual(attempt.body.exam.questions[0].formulas, formulas, 'the attempt keeps its frozen formulas');
    const frozen = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [examId]);
    assert.deepEqual(frozen[0].published_snapshot.questions[0].formulas, formulas);
  });

  await t.test('grading, submission and the released result all carry the formulas', async () => {
    const answered = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${questionId}`,
      { answer: 1 },
      studentToken
    );
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    const submitted = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));

    const teacherView = await helpers.api(ctx, 'GET', `/submissions/${attemptId}`, undefined, owner.token);
    assert.equal(teacherView.status, 200, JSON.stringify(teacherView.body));
    assert.deepEqual(teacherView.body.questions[0].formulas, formulas, 'teacher grading reads the frozen sources');

    const finalized = await helpers.api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, owner.token);
    assert.equal(finalized.status, 201, JSON.stringify(finalized.body));
    const released = await helpers.api(ctx, 'POST', `/submissions/${attemptId}/release`, {}, owner.token);
    assert.equal(released.status, 201, JSON.stringify(released.body));

    const result = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}/result`, undefined, studentToken);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.result.answers[0].formulas, formulas, 'the student result carries the frozen sources');
    assert.ok(result.body.result.answers[0].correctAnswer, 'the answer key is released by default');
  });

  await t.test('formulas never bypass the answer-release setting', async () => {
    const secretQuestion = await helpers.api(
      ctx,
      'POST',
      questionPath,
      {
        type: 'mcq',
        text: 'سؤال با فرمول و کلید محرمانه.',
        options: ['۱', '۲'],
        correct: 1,
        points: 2,
        grade: 'ششم',
        subject: 'ریاضی',
        formulas: ['\\sqrt{9}']
      },
      owner.token
    );
    assert.equal(secretQuestion.status, 201, JSON.stringify(secretQuestion.body));
    const secretExam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title: 'آزمون کلید محرمانه',
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes: 20,
        settings: { releaseAnswers: false },
        questions: [{ questionId: secretQuestion.body.id, points: 20 }]
      },
      owner.token
    );
    assert.equal(secretExam.status, 201, JSON.stringify(secretExam.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${secretExam.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const classroom = await ctx.dataSource.query(
      `SELECT id FROM classes WHERE workspace_id = $1 ORDER BY created_at LIMIT 1`,
      [owner.workspaceId]
    );
    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId: secretExam.body.id, classId: classroom[0].id },
      owner.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
    const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const secretAttempt = start.body.attempt.id as string;
    await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${secretAttempt}/answers/${secretQuestion.body.id}`,
      { answer: 1 },
      studentToken
    );
    const submitted = await helpers.api(ctx, 'POST', `/student/attempts/${secretAttempt}/submit`, {}, studentToken);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const finalized = await helpers.api(ctx, 'POST', `/submissions/${secretAttempt}/finalize`, {}, owner.token);
    assert.equal(finalized.status, 201, JSON.stringify(finalized.body));
    const released = await helpers.api(ctx, 'POST', `/submissions/${secretAttempt}/release`, {}, owner.token);
    assert.equal(released.status, 201, JSON.stringify(released.body));

    const result = await helpers.api(ctx, 'GET', `/student/attempts/${secretAttempt}/result`, undefined, studentToken);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const answer = result.body.result.answers[0];
    assert.deepEqual(answer.formulas, ['\\sqrt{9}'], 'the formula the student saw is still released');
    assert.equal(answer.correctAnswer, undefined, 'the answer key stays private when releaseAnswers is off');
    assert.equal(answer.explanation, undefined);
  });

  await t.test('the shared exam bank exposes the same formula sources', async () => {
    // The previous subtest changed the bank question; restore the sources the
    // shared entry is expected to freeze.
    const restored = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { formulas }, owner.token);
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    const published = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/shared-exams`,
      { examId },
      owner.token
    );
    assert.equal(published.status, 201, JSON.stringify(published.body));
    entryId = published.body.id;

    const detail = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}`, undefined, owner.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.exam.questions[0].formulas, formulas);
    assert.deepEqual(detail.body.keys[0].formulas, formulas);
  });

  await t.test('a formula is stored as text, never as markup', async () => {
    const hostile = '<script>alert(1)</script>\\href{javascript:alert(1)}{x}';
    const created = await helpers.api(
      ctx,
      'POST',
      questionPath,
      { type: 'essay', text: 'سؤال امنیتی.', grade: 'ششم', subject: 'ریاضی', formulas: [hostile] },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.formulas, [hostile], 'the source is preserved as data');
    const read = await helpers.api(ctx, 'GET', `/questions/${created.body.id}`, undefined, owner.token);
    assert.deepEqual(read.body.formulas, [hostile], 'the API returns the source as data, not markup');
    assert.equal(typeof read.body.formulas[0], 'string');
  });
});
