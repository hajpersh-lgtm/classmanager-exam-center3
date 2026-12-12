import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Participation titles — the student's encouraging title, derived only from the
 * exams whose final answer sheet they actually delivered, end to end against
 * real PostgreSQL through the real HTTP API.
 *
 * Proven here: an opened (in-progress) exam never counts; delivering a sheet
 * counts exactly one; a repeated submit counts nothing; a zero score still
 * counts; the counter is global across the student's teachers and classes
 * without double counting; the ladder turns over at every tenth exam and stays
 * at its last title from 80 upward; a deleted exam stops counting; the identity
 * always comes from the session (a smuggled `studentId` is ignored), another
 * student's number is never disclosed, a teacher is refused and the route is
 * read-only.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'student-titles-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'student-titles-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_student_titles_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:password@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** The published snapshot an exam needs before a student can sit it. */
const SNAPSHOT = JSON.stringify({
  questions: [],
  totalScore: 0,
  gradingSettings: {},
  publishedAt: '2026-01-01T00:00:00.000Z'
});

test('participation titles — delivered exams only, global and counted once', async (t) => {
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
    const email = helpers.uniqueEmail('titles');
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
      workspaceId: registered.body.workspace.id as string
    };
  }

  async function createClass(workspaceId: string, token: string, name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name }, token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  const owner = await teacher('Titles owner');
  const colleague = await teacher('Titles colleague');
  const ownerClass = await createClass(owner.workspaceId, owner.token, 'کلاس اول');
  const ownerSecondClass = await createClass(owner.workspaceId, owner.token, 'کلاس دوم');
  const colleagueClass = await createClass(colleague.workspaceId, colleague.token, 'کلاس همکار');

  const studentCode = helpers.fixtureNationalCode(930001);
  const otherCode = helpers.fixtureNationalCode(930002);
  const created = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'مریم رضایی', classId: ownerClass, nationalCode: studentCode, password: 'Student123' },
    owner.token
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const studentId = created.body.id as string;

  const other = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'علی کریمی', classId: ownerClass, nationalCode: otherCode, password: 'Student123' },
    owner.token
  );
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const otherStudentId = other.body.id as string;

  async function signIn(nationalCode: string) {
    await helpers.resetAuthLimits(ctx);
    const res = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.accessToken as string;
  }

  const token = await signIn(studentCode);

  async function titles(extra = '') {
    const res = await helpers.api(ctx, 'GET', '/student/titles' + extra, undefined, token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  // ------------------------------------------------------------------ seeding

  async function seedExam(workspaceId: string, title: string) {
    const rows = await ctx.dataSource.query(
      `INSERT INTO exams (workspace_id, title, status, published_at, published_snapshot)
       VALUES ($1, $2, 'published', now(), $3::jsonb) RETURNING id`,
      [workspaceId, title, SNAPSHOT]
    );
    return rows[0].id as string;
  }

  async function seedAssignment(workspaceId: string, examId: string, classId: string) {
    const rows = await ctx.dataSource.query(
      'INSERT INTO exam_assignments (workspace_id, exam_id, class_id) VALUES ($1, $2, $3) RETURNING id',
      [workspaceId, examId, classId]
    );
    return rows[0].id as string;
  }

  async function seedAttempt(
    workspaceId: string,
    assignmentId: string,
    examId: string,
    status: string,
    who = studentId
  ) {
    const rows = await ctx.dataSource.query(
      `INSERT INTO exam_attempts
         (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, submitted_at, snapshot)
       VALUES ($1, $2, $3, $4, $5, now(), now(), $6, '{}'::jsonb) RETURNING id`,
      [workspaceId, assignmentId, examId, who, status, status === 'in_progress' ? null : new Date()]
    );
    return rows[0].id as string;
  }

  /** Delivers one more exam the way history looks: a submitted attempt. */
  async function seedDelivered(workspaceId = owner.workspaceId, classId = ownerClass) {
    const examId = await seedExam(workspaceId, 'آزمون تحویل‌شده');
    const assignmentId = await seedAssignment(workspaceId, examId, classId);
    const attemptId = await seedAttempt(workspaceId, assignmentId, examId, 'submitted');
    return { examId, assignmentId, attemptId };
  }

  // ------------------------------------------------------- 1. the fresh start

  let state = await titles();
  assert.equal(state.deliveredExams, 0);
  assert.equal(state.title.label, 'تازه‌وارد');
  assert.deepEqual(state.next, { label: 'جوینده', at: 10, remaining: 10 });

  // --------------------------- 2. an opened exam is not a delivered exam

  const openedExam = await seedExam(owner.workspaceId, 'آزمون بازشده');
  const openedAssignment = await seedAssignment(owner.workspaceId, openedExam, ownerClass);
  const started = await helpers.api(
    ctx,
    'POST',
    `/student/assignments/${openedAssignment}/start`,
    undefined,
    token
  );
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(started.body.attempt.status, 'in_progress');
  state = await titles();
  assert.equal(state.deliveredExams, 0, 'merely opening an exam must not raise the counter');
  assert.equal(state.title.label, 'تازه‌وارد');

  // ------------------------- 3. the real submit counts exactly once

  const submitted = await helpers.api(
    ctx,
    'POST',
    `/student/attempts/${started.body.attempt.id}/submit`,
    undefined,
    token
  );
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  assert.equal(submitted.body.status, 'graded');
  const grading = await ctx.dataSource.query('SELECT total FROM grading_records WHERE attempt_id = $1', [
    started.body.attempt.id
  ]);
  assert.equal(Number(grading[0].total), 0, 'a zero score is still a delivered sheet');

  state = await titles();
  assert.equal(state.deliveredExams, 1, 'delivering the sheet raises the counter by exactly one');
  assert.equal(state.title.label, 'تازه‌وارد');
  assert.deepEqual(state.next, { label: 'جوینده', at: 10, remaining: 9 });

  // A second submit of the same attempt is a duplicate, not a second delivery.
  const repeated = await helpers.api(
    ctx,
    'POST',
    `/student/attempts/${started.body.attempt.id}/submit`,
    undefined,
    token
  );
  assert.equal(repeated.status, 201, JSON.stringify(repeated.body));
  assert.equal(repeated.body.duplicate, true);
  state = await titles();
  assert.equal(state.deliveredExams, 1, 'a repeated submit must never count twice');

  // ------------------------------------------- 4. what is not a delivery

  // An expired sheet: the deadline closed it, the student never delivered it.
  const expiredExam = await seedExam(owner.workspaceId, 'آزمون منقضی');
  const expiredAssignment = await seedAssignment(owner.workspaceId, expiredExam, ownerClass);
  await seedAttempt(owner.workspaceId, expiredAssignment, expiredExam, 'expired');
  // A half-finished attempt that is still open.
  const halfExam = await seedExam(owner.workspaceId, 'آزمون نیمه‌کاره');
  const halfAssignment = await seedAssignment(owner.workspaceId, halfExam, ownerClass);
  await seedAttempt(owner.workspaceId, halfAssignment, halfExam, 'in_progress');
  // An assignment nobody has touched: it has no attempt row at all.
  const untouchedExam = await seedExam(owner.workspaceId, 'آزمون بدون تلاش');
  await seedAssignment(owner.workspaceId, untouchedExam, ownerClass);

  state = await titles();
  assert.equal(state.deliveredExams, 1, 'opened, expired and untouched assignments are not participations');

  // A server-recorded final delivery (status `submitted`, no student gesture)
  // is a participation like any other.
  await seedDelivered();
  state = await titles();
  assert.equal(state.deliveredExams, 2, 'a system-recorded final submission counts once');
  assert.equal(state.title.label, 'تازه‌وارد');
  assert.deepEqual(state.next, { label: 'جوینده', at: 10, remaining: 8 });

  // ----------------------------------------- 5. the ladder, boundary by boundary

  const boundaries: Array<[number, string, string | null, number | null]> = [
    [9, 'تازه‌وارد', 'جوینده', 10],
    [10, 'جوینده', 'کاشف', 20],
    [19, 'جوینده', 'کاشف', 20],
    [20, 'کاشف', 'ماجراجو', 30],
    [29, 'کاشف', 'ماجراجو', 30],
    [30, 'ماجراجو', 'راه‌بلد', 40],
    [39, 'ماجراجو', 'راه‌بلد', 40],
    [40, 'راه‌بلد', 'فاتح', 50],
    [49, 'راه‌بلد', 'فاتح', 50],
    [50, 'فاتح', 'قهرمان', 60],
    [59, 'فاتح', 'قهرمان', 60],
    [60, 'قهرمان', 'افسانه‌ای', 70],
    [69, 'قهرمان', 'افسانه‌ای', 70],
    [70, 'افسانه‌ای', 'جاودانه', 80],
    [79, 'افسانه‌ای', 'جاودانه', 80],
    [80, 'جاودانه', null, null]
  ];
  let delivered = 2;
  for (const [target, label, nextLabel, nextAt] of boundaries) {
    while (delivered < target) {
      await seedDelivered();
      delivered += 1;
    }
    state = await titles();
    assert.equal(state.deliveredExams, target, `counter at ${target}`);
    assert.equal(state.title.label, label, `title at ${target} delivered exams`);
    if (nextLabel && nextAt != null) {
      assert.equal(state.next.label, nextLabel);
      assert.equal(state.next.at, nextAt);
      assert.equal(state.next.remaining, nextAt - target, `remaining to the next title at ${target}`);
    } else {
      assert.equal(state.next, null, 'the last title has no next title');
    }
  }

  // From 80 upward the title never changes again.
  for (let i = 0; i < 3; i += 1) {
    await seedDelivered();
  }
  state = await titles();
  assert.equal(state.deliveredExams, 83);
  assert.equal(state.title.label, 'جاودانه');
  assert.equal(state.next, null);

  // ------------------------------- 6. several classes and teachers, one counter

  const before = state.deliveredExams;
  // The same account now belongs to a second teacher as well.
  await ctx.dataSource.query(
    `INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
     VALUES ($1, $2, $3, 'T-1', 'active', now())`,
    [studentId, colleague.workspaceId, colleagueClass]
  );
  await seedDelivered(owner.workspaceId, ownerSecondClass);
  const colleagueFirst = await seedDelivered(colleague.workspaceId, colleagueClass);
  await seedDelivered(colleague.workspaceId, colleagueClass);
  state = await titles();
  assert.equal(state.deliveredExams, before + 3, 'every teacher and class adds one, and each only once');
  assert.equal(state.title.label, 'جاودانه');

  // A second sitting of the same assignment cannot exist twice: the database
  // itself refuses it, so the counter can never be inflated that way.
  const duplicate = await ctx.dataSource
    .query(
      `INSERT INTO exam_attempts
         (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, submitted_at, snapshot)
       VALUES ($1, $2, $3, $4, 'submitted', now(), now(), now(), '{}'::jsonb)`,
      [colleague.workspaceId, colleagueFirst.assignmentId, colleagueFirst.examId, studentId]
    )
    .then(() => null)
    .catch((error: any) => error);
  assert.equal(duplicate?.code, '23505', 'one assignment holds one attempt per student');
  state = await titles();
  assert.equal(state.deliveredExams, before + 3);

  // ------------------------------------------- 7. a deleted exam stops counting

  const deletedExam = await seedExam(owner.workspaceId, 'آزمون حذف‌شدنی');
  const deletedAssignment = await seedAssignment(owner.workspaceId, deletedExam, ownerClass);
  await seedAttempt(owner.workspaceId, deletedAssignment, deletedExam, 'submitted');
  state = await titles();
  assert.equal(state.deliveredExams, before + 4);
  await ctx.dataSource.query('DELETE FROM exams WHERE id = $1', [deletedExam]);
  state = await titles();
  assert.equal(state.deliveredExams, before + 3, 'a deleted exam is not a participation');

  // ------------------------------------------------- 8. identity and isolation

  // A smuggled studentId is ignored: the answer is always the session's own.
  const smuggled = await titles('?studentId=' + otherStudentId);
  assert.equal(smuggled.studentId, studentId);
  assert.equal(smuggled.deliveredExams, before + 3);

  // The other student never inherits this counter.
  const otherToken = await signIn(otherCode);
  const otherRes = await helpers.api(ctx, 'GET', '/student/titles', undefined, otherToken);
  assert.equal(otherRes.status, 200);
  assert.equal(otherRes.body.studentId, otherStudentId);
  assert.equal(otherRes.body.deliveredExams, 0);

  // A teacher has no participation title, and the route writes nothing.
  const asTeacher = await helpers.api(ctx, 'GET', '/student/titles', undefined, owner.token);
  assert.equal(asTeacher.status, 403);
  const anonymous = await helpers.api(ctx, 'GET', '/student/titles');
  assert.equal(anonymous.status, 401);
  const write = await helpers.api(ctx, 'POST', '/student/titles', { deliveredExams: 999 }, token);
  assert.equal(write.status, 404, 'the route is read-only: there is no way to post a counter');
  const put = await helpers.api(ctx, 'PUT', '/student/titles', { title: 'جاودانه' }, token);
  assert.equal(put.status, 404);
  state = await titles();
  assert.equal(state.deliveredExams, before + 3, 'nothing the client sent changed the counter');
  assert.equal(state.title.label, 'جاودانه');
});
