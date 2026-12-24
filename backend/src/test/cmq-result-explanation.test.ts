import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The student's released result never carries an extractor's own note.
 *
 * The auto-grade prompt asks the model to describe how it converted a question
 * «in explanation», so a CMQ question can arrive with review material in its
 * explanation field:
 *
 *   «پاسخ سؤال ۱۴ به جملهٔ ناقص تبدیل شده و عبارت پاسخ عیناً از متن جدول گرفته
 *   شده است.»
 *
 * That text is not feedback about the subject, and it used to be released to the
 * student verbatim. Proven here, end to end against real PostgreSQL through the
 * real HTTP API: a released result withholds such a note — both in the release
 * response and in the student's own result read — while a genuine explanation
 * the teacher authored is still released, and a result frozen before this rule
 * existed is filtered when it is read.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'result-explanation-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'result-explanation-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_result_explanation_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** A connection URL with its password removed, safe to put in a failure message. */
function redacted(url: string): string {
  return url.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
}

function describeError(error: any): string {
  const code = error && error.code ? String(error.code) + ': ' : '';
  return code + String((error && (error.message || error)) || 'unknown error');
}

const LEAKED_NOTE = 'پاسخ سؤال ۱۴ به جملهٔ ناقص تبدیل شده و عبارت پاسخ عیناً از متن جدول گرفته شده است.';
const REAL_EXPLANATION = 'نیروی وارد بر جسم برابر است با جرم ضرب در شتاب؛ پس با دو برابر شدن جرم، نیرو هم دو برابر می‌شود.';

test('a released result never carries an extraction note', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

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
          'The role in DATABASE_URL_TEST must be allowed to CREATE DATABASE.'
      );
    }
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

  // ------------------------------------------------------------------ fixtures

  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('result-explanation');
  const password = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'Result Explanation Teacher',
    email,
    password,
    workspaceName: 'Result explanation workspace'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  const owner = {
    token: login.body.accessToken as string,
    workspaceId: registered.body.workspace.id as string
  };

  const questionPath = `/workspaces/${owner.workspaceId}/questions`;

  /** A bank question carrying the explanation exactly as it is stored. */
  async function createQuestion(text: string, explanation: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      questionPath,
      {
        type: 'mcq',
        text,
        options: ['جرم × شتاب', 'جرم ÷ شتاب', 'شتاب ÷ جرم'],
        correct: 0,
        points: 2,
        grade: 'ششم',
        subject: 'ریاضی',
        difficulty: 'آسان',
        explanation
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  // A CMQ question imported before the note was separated: its explanation *is*
  // the extractor's note.
  const notedQuestion = await createQuestion('نیروی وارد بر جسم چگونه به دست می‌آید؟', LEAKED_NOTE);
  const explainedQuestion = await createQuestion('نیرو با دو برابر شدن جرم چه می‌شود؟', REAL_EXPLANATION);

  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/exams`,
    {
      title: 'آزمون توضیح نتیجه',
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 20,
      // Exactly 20 points: the publish gate refuses any other total.
      questions: [
        { questionId: notedQuestion, points: 10 },
        { questionId: explainedQuestion, points: 10 }
      ]
    },
    owner.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  const examId = exam.body.id as string;
  const published = await helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, owner.token);
  assert.equal(published.status, 201, JSON.stringify(published.body));

  const classroom = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/classes`,
    { name: 'کلاس توضیح نتیجه' },
    owner.token
  );
  assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
  const nationalCode = helpers.fixtureNationalCode(880301);
  const student = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'دانش‌آموز توضیح', classId: classroom.body.id, nationalCode, password: 'Student123' },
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
  const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
  assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
  const studentToken = studentLogin.body.accessToken as string;

  const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const attemptId = start.body.attempt.id as string;
  for (const questionId of [notedQuestion, explainedQuestion]) {
    const answered = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${questionId}`,
      { answer: 0 },
      studentToken
    );
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
  }
  const submitted = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const finalized = await helpers.api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, owner.token);
  assert.equal(finalized.status, 201, JSON.stringify(finalized.body));

  await t.test('the release itself withholds the note and keeps the real explanation', async () => {
    const released = await helpers.api(ctx, 'POST', `/submissions/${attemptId}/release`, {}, owner.token);
    assert.equal(released.status, 201, JSON.stringify(released.body));
    const answers = released.body.result.answers;
    assert.equal(answers[0].explanation, undefined, 'the extraction note is not released');
    assert.equal(answers[1].explanation, REAL_EXPLANATION, 'a genuine explanation is released');
  });

  await t.test('the student result read carries no note', async () => {
    const result = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}/result`, undefined, studentToken);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const answers = result.body.result.answers;
    assert.equal(answers[0].explanation, undefined, 'the note never reaches the student');
    assert.equal(answers[1].explanation, REAL_EXPLANATION);
    // The whole payload is checked, so a note can not hide in another field.
    assert.equal(JSON.stringify(result.body).includes('عیناً از متن جدول'), false);
  });

  await t.test('a result frozen before the rule is filtered when it is read', async () => {
    // A result released by the old code kept the note in its payload; the read
    // path applies the same rule, so the student still never sees it.
    await ctx.dataSource.query(
      `UPDATE published_results
          SET payload = jsonb_set(
            jsonb_set(payload, '{answers,0,explanation}', to_jsonb($2::text)),
            '{answers,1,explanation}', to_jsonb($3::text)
          )
        WHERE attempt_id = $1`,
      [attemptId, LEAKED_NOTE, REAL_EXPLANATION]
    );
    const result = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}/result`, undefined, studentToken);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const answers = result.body.result.answers;
    assert.equal(answers[0].explanation, undefined, 'the frozen note is filtered on read');
    assert.equal(answers[1].explanation, REAL_EXPLANATION, 'a genuine explanation is still shown');
  });
});
