import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Attempt start — the concurrency and class-boundary suite, end to end against
 * real PostgreSQL through the real HTTP API on its own throwaway database.
 *
 * Proven here, one subtest per scenario:
 *  1. eight simultaneous `POST /student/assignments/:id/start` calls produce
 *     exactly one attempt row and no 5xx: the losing requests resolve on the
 *     existing row instead of surfacing the unique-constraint violation as an
 *     internal error (the regression test for the read-then-insert window in
 *     `AttemptsService.start`);
 *  2. a student whose membership carries no class — the legacy shape the
 *     create/update paths no longer produce — can neither see the assignment
 *     nor start it, even when the assignment targets that student directly;
 *  3. a student whose class is archived is refused the same way;
 *  4. a student in an active class still sees and starts the assignment, so the
 *     rule above is a boundary and not a blanket refusal;
 *  5. an attempt already in progress keeps working after the class is archived:
 *     the boundary stops new entries, it never destroys work in progress.
 *
 * The product rule under test is Xdars decision 7: a student without a valid
 * class must not reach the operational exam paths, and the rule is enforced by
 * the API rather than by hiding a button.
 *
 * Run it against the compose stack, from the api service:
 *   cd /workspace/backend
 *   DATABASE_URL_TEST="$(printf '%s' "$DATABASE_URL" | sed 's#/cmec$#/cmec_test#')" \
 *     node --test dist/test/attempt-start-race.test.js
 * The suite creates and drops its own database, so it never touches the one the
 * running stack uses.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'attempt-start-race-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'attempt-start-race-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_attempt_start_race_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('attempt start — single attempt under concurrency, and no entry without a valid class', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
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

  // ------------------------------------------------------------------ fixtures

  async function teacher(name: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('race');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  async function createClass(owner: { token: string; workspaceId: string }, name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name }, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function createStudent(
    owner: { token: string; workspaceId: string },
    fullName: string,
    classId: string,
    nationalCode: string
  ) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName, classId, nationalCode, password: 'Student123' },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function signInStudent(nationalCode: string) {
    await helpers.resetAuthLimits(ctx);
    const res = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.accessToken as string;
  }

  async function publishExam(owner: { token: string; workspaceId: string }, title: string) {
    const question = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text: 'حاصل ۲ + ۳ چند است؟', options: ['۴', '۵', '۶'], correct: 1, points: 20, subject: 'ریاضی', grade: 'ششم' },
      owner.token
    );
    assert.equal(question.status, 201, JSON.stringify(question.body));
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      // The single question carries the whole 20-point total: an exam is
      // publishable only when its questions add up to exactly 20 points.
      { title, grade: 'ششم', subject: 'ریاضی', durationMinutes: 30, questions: [{ questionId: question.body.id, points: 20 }] },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body.id as string;
  }

  async function assignExam(
    owner: { token: string; workspaceId: string },
    examId: string,
    target: { classId?: string; studentId?: string }
  ) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, ...target },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  const owner = await teacher('Race Teacher');
  const classA = await createClass(owner, 'کلاس الف');
  const classB = await createClass(owner, 'کلاس ب');

  // ------------------------------------------- 1. one attempt under concurrency

  await t.test('1. eight simultaneous starts create exactly one attempt and no 5xx', async () => {
    const examId = await publishExam(owner, 'آزمون هم‌زمانی');
    const code = helpers.fixtureNationalCode(970001);
    const studentId = await createStudent(owner, 'سارا احمدی', classA, code);
    const token = await signInStudent(code);
    const assignmentId = await assignExam(owner, examId, { classId: classA });

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, undefined, token)
      )
    );

    const statuses = responses.map((response) => response.status);
    const serverErrors = responses.filter((response) => response.status >= 500);
    assert.deepEqual(
      serverErrors.map((response) => response.body?.error?.code || response.status),
      [],
      `no request may fail with an internal error (statuses: ${statuses.join(',')})`
    );
    for (const response of responses) {
      assert.ok(
        response.status === 200 || response.status === 201,
        `a concurrent start answers 200/201, got ${response.status} ${JSON.stringify(response.body)}`
      );
    }

    const attemptIds = new Set(
      responses.map((response) => response.body?.attempt?.id || response.body?.attemptId).filter(Boolean)
    );
    assert.equal(attemptIds.size, 1, `every caller is answered about the same attempt (got ${attemptIds.size})`);

    const rows = await ctx.dataSource.query(
      'SELECT id FROM exam_attempts WHERE assignment_id = $1 AND student_id = $2',
      [assignmentId, studentId]
    );
    assert.equal(rows.length, 1, 'exactly one attempt row exists for the pair');

    // The id every caller received is the row the database holds.
    assert.equal(attemptIds.has(rows[0].id), true, 'the answered attempt is the stored attempt');
  });

  // ------------------------------------- 2. no class means no operational path

  await t.test('2. a membership without a class cannot list or start the assignment', async () => {
    const examId = await publishExam(owner, 'آزمون دانش‌آموز بدون کلاس');
    const code = helpers.fixtureNationalCode(970002);
    const studentId = await createStudent(owner, 'نگار موسوی', classA, code);
    const token = await signInStudent(code);
    // The assignment targets the student directly, the shape that reaches a
    // class-less membership. This is the legacy state the create/update paths
    // refuse to produce but old rows still carry.
    const assignmentId = await assignExam(owner, examId, { studentId });

    await ctx.dataSource.query('UPDATE students SET class_id = NULL WHERE id = $1', [studentId]);
    await ctx.dataSource.query('UPDATE student_enrollments SET class_id = NULL WHERE student_id = $1', [studentId]);

    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(
      list.body,
      [],
      'a student without a class sees no assignment, even one targeted at them directly'
    );

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, undefined, token);
    assert.equal(
      started.status,
      403,
      `starting without a valid class is refused, got ${started.status} ${JSON.stringify(started.body)}`
    );
    assert.equal(started.body?.error?.code, 'CLASS_REQUIRED');

    const rows = await ctx.dataSource.query('SELECT id FROM exam_attempts WHERE assignment_id = $1', [assignmentId]);
    assert.equal(rows.length, 0, 'the refused start created no attempt');
  });

  // ------------------------------------------- 3. an archived class is invalid

  await t.test('3. an archived class is not a valid class for the exam paths', async () => {
    const examId = await publishExam(owner, 'آزمون کلاس آرشیو‌شده');
    const code = helpers.fixtureNationalCode(970003);
    const studentId = await createStudent(owner, 'پویا رستمی', classB, code);
    const token = await signInStudent(code);
    const assignmentId = await assignExam(owner, examId, { classId: classB });

    // Archiving is normally refused while the class holds a student; this is
    // the legacy row an operator or an older build can leave behind.
    await ctx.dataSource.query(`UPDATE classes SET status = 'archived' WHERE id = $1`, [classB]);

    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body, [], 'an archived class yields no assignment');

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, undefined, token);
    assert.equal(started.status, 403, `an archived class cannot start an attempt, got ${started.status}`);
    assert.equal(started.body?.error?.code, 'CLASS_REQUIRED');

    await ctx.dataSource.query(`UPDATE classes SET status = 'active' WHERE id = $1`, [classB]);
  });

  // ---------------------------------- 4. an active class still reaches the exam

  await t.test('4. a student in an active class still sees and starts the assignment', async () => {
    const examId = await publishExam(owner, 'آزمون کلاس فعال');
    const classC = await createClass(owner, 'کلاس ج');
    const code = helpers.fixtureNationalCode(970004);
    await createStudent(owner, 'مینا کریمی', classC, code);
    const token = await signInStudent(code);
    const assignmentId = await assignExam(owner, examId, { classId: classC });

    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.length, 1, 'the assignment is listed for the class it targets');
    assert.equal(list.body[0].assignmentId, assignmentId);
    assert.equal(list.body[0].canStart, true);

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, undefined, token);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.ok(started.body.attempt?.id, 'the attempt was created');
  });

  // --------------------------- 5. work in progress survives an archived class

  await t.test('5. an attempt in progress keeps working after the class is archived', async () => {
    const examId = await publishExam(owner, 'آزمون ادامه پس از آرشیو');
    const code = helpers.fixtureNationalCode(970005);
    const studentId = await createStudent(owner, 'آرش نادری', classA, code);
    const token = await signInStudent(code);
    const assignmentId = await assignExam(owner, examId, { classId: classA });

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, undefined, token);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attemptId = started.body.attempt.id as string;

    await ctx.dataSource.query('UPDATE students SET class_id = NULL WHERE id = $1', [studentId]);
    await ctx.dataSource.query('UPDATE student_enrollments SET class_id = NULL WHERE student_id = $1', [studentId]);

    const resumed = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, token);
    assert.equal(resumed.status, 200, `an attempt already started stays readable (got ${resumed.status})`);

    const submitted = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, undefined, token);
    assert.ok(submitted.status === 200 || submitted.status === 201, JSON.stringify(submitted.body));
    assert.notEqual(submitted.body?.duplicate, undefined, 'the submit answers in its normal shape');
  });
});
