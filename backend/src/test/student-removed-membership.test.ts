import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Removed membership — the boundary suite for audit finding C2, end to end
 * against real PostgreSQL through the real HTTP API on its own throwaway
 * database.
 *
 * Proven here, one subtest per scenario:
 *  1. an account that never had a membership row (the legacy single-workspace
 *     shape) still reaches its workspace — the fallback is narrowed, not removed;
 *  2. before any removal, a global student acts in both of their workspaces:
 *     the assignment list, an exam start and the student's own info all see the
 *     two memberships;
 *  3. once one membership is removed, only that workspace closes: the pointer in
 *     `students.workspace_id` is dropped, a stale pointer left behind (the row a
 *     pre-fix deployment would have written) cannot re-open the removed
 *     workspace for the list, an exam start or the performance view, the teacher
 *     cannot target the student by id there any more, and the global account
 *     plus the other workspace keep working.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'student-removed-membership-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'student-removed-membership-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_removed_membership_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('removed membership — a deleted workspace membership closes exactly that workspace', async (t) => {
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

  type Owner = { token: string; workspaceId: string; userId: string };

  async function teacher(name: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('c2');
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

  async function createClass(owner: Owner, name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name }, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function createStudent(owner: Owner, fullName: string, classId: string, nationalCode: string) {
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
    return { token: res.body.accessToken as string, body: res.body };
  }

  async function createQuestion(owner: Owner, text: string, options: string[], correct: number, points: number) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text, options, correct, points, subject: 'ریاضی', grade: 'ششم' },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function publishExam(
    owner: Owner,
    title: string,
    durationMinutes: number,
    rows: Array<{ questionId: string; points: number }>
  ) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      { title, grade: 'ششم', subject: 'ریاضی', durationMinutes, questions: rows },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body.id as string;
  }

  async function assignExam(owner: Owner, examId: string, classId: string) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  const teacherA = await teacher('C2 Teacher A');
  const teacherB = await teacher('C2 Teacher B');
  const classA = await createClass(teacherA, 'کلاس الف');
  const classB = await createClass(teacherB, 'کلاس ب');

  // Publishing needs a 20-point score table in whole quarters, so each
  // single-question exam carries the whole exam mark on its question.
  const examA = await publishExam(teacherA, 'آزمون فضای الف', 30, [
    { questionId: await createQuestion(teacherA, 'حاصل ۲ + ۲ چند است؟', ['۳', '۴', '۵'], 1, 2), points: 20 }
  ]);
  const examB = await publishExam(teacherB, 'آزمون فضای ب', 30, [
    { questionId: await createQuestion(teacherB, 'حاصل ۳ + ۳ چند است؟', ['۵', '۶', '۷'], 1, 2), points: 20 }
  ]);
  const assignmentA = await assignExam(teacherA, examA, classA);
  const assignmentB = await assignExam(teacherB, examB, classB);

  const sharedCode = helpers.fixtureNationalCode(970001);
  const legacyCode = helpers.fixtureNationalCode(970002);
  // The shared student: created by teacher A (the legacy single-workspace
  // columns point at A) and holding a second, accepted membership in B.
  const sharedStudent = await createStudent(teacherA, 'سارا احمدی', classA, sharedCode);
  // The legacy student: never enrolled, only the single-workspace columns.
  const legacyStudent = await createStudent(teacherA, 'پویا رستمی', classA, legacyCode);

  await ctx.dataSource.query(
    `INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
     VALUES ($1, $2, $3, 'C2-1', 'active', now())`,
    [sharedStudent, teacherB.workspaceId, classB]
  );
  // The legacy shape the fallback exists for: no membership row at all.
  await ctx.dataSource.query('DELETE FROM student_enrollments WHERE student_id = $1', [legacyStudent]);

  // ------------------------------------------- 1. the legacy account keeps working

  await t.test('1. an account with no membership row still reaches its workspace', async () => {
    const { token } = await signInStudent(legacyCode);

    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(
      list.body.some((row: any) => row.assignmentId === assignmentA),
      'the legacy single-workspace account still sees its own workspace assignment'
    );

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, token);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.student.workspaceId, teacherA.workspaceId, 'the legacy pointer still names its workspace');
  });

  // -------------------------------------- 2. both memberships work before removal

  const { token: sharedToken } = await signInStudent(sharedCode);

  await t.test('2. a global student acts in both of their workspaces', async () => {
    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, sharedToken);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const workspaceIds = list.body.map((row: any) => row.workspaceId);
    assert.ok(workspaceIds.includes(teacherA.workspaceId), 'workspace A assignment is listed');
    assert.ok(workspaceIds.includes(teacherB.workspaceId), 'workspace B assignment is listed');

    const startedA = await helpers.api(
      ctx,
      'POST',
      `/student/assignments/${assignmentA}/start`,
      undefined,
      sharedToken
    );
    assert.equal(startedA.status, 201, JSON.stringify(startedA.body));
    const attempt = await ctx.dataSource.query('SELECT workspace_id FROM exam_attempts WHERE id = $1', [
      startedA.body.attempt.id
    ]);
    assert.equal(attempt[0].workspace_id, teacherA.workspaceId, 'the attempt belongs to workspace A');

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, sharedToken);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.student.workspaceId, teacherA.workspaceId);
    const enrolledIn = me.body.enrollments.map((row: any) => row.workspaceId).sort();
    assert.deepEqual(enrolledIn, [teacherA.workspaceId, teacherB.workspaceId].sort(), 'both memberships are reported');
  });

  // ------------------------------------------------ 3. removal closes one workspace

  await t.test('3. removing the membership closes that workspace and nothing else', async () => {
    const removed = await helpers.api(ctx, 'DELETE', `/students/${sharedStudent}`, undefined, teacherA.token);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.removedFromWorkspace, true);

    const enrollment = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2',
      [sharedStudent, teacherA.workspaceId]
    );
    assert.equal(enrollment[0].status, 'removed', 'the membership row is marked removed, never deleted');
    const pointer = await ctx.dataSource.query('SELECT workspace_id, class_id FROM students WHERE id = $1', [
      sharedStudent
    ]);
    const account = await ctx.dataSource.query('SELECT status FROM students WHERE id = $1', [sharedStudent]);
    assert.equal(account[0].status, 'active', 'the global account stays open for the other membership');

    // A row a pre-fix deployment would have left behind: the fallback itself
    // must not turn this pointer back into access.
    await ctx.dataSource.query('UPDATE students SET workspace_id = $2, class_id = $3 WHERE id = $1', [
      sharedStudent,
      teacherA.workspaceId,
      classA
    ]);

    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, sharedToken);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(
      !list.body.some((row: any) => row.workspaceId === teacherA.workspaceId),
      'the removed workspace assignment is no longer listed'
    );
    assert.ok(
      list.body.some((row: any) => row.assignmentId === assignmentB),
      'the other workspace assignment is still listed'
    );

    const startA = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentA}/start`, undefined, sharedToken);
    assert.equal(
      startA.status,
      404,
      `starting an exam in the removed workspace is refused as unknown, got ${startA.status} ${JSON.stringify(startA.body)}`
    );

    const startB = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentB}/start`, undefined, sharedToken);
    assert.equal(startB.status, 201, JSON.stringify(startB.body));

    const performanceA = await helpers.api(
      ctx,
      'GET',
      `/student/performance?workspaceId=${teacherA.workspaceId}`,
      undefined,
      sharedToken
    );
    assert.equal(performanceA.status, 404, JSON.stringify(performanceA.body));
    const performanceB = await helpers.api(
      ctx,
      'GET',
      `/student/performance?workspaceId=${teacherB.workspaceId}`,
      undefined,
      sharedToken
    );
    assert.equal(performanceB.status, 200, JSON.stringify(performanceB.body));

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, sharedToken);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.student.status, 'active');
    assert.equal(me.body.student.workspaceId, teacherB.workspaceId, 'the student info names the remaining workspace');
    assert.deepEqual(
      me.body.enrollments.map((row: any) => row.workspaceId),
      [teacherB.workspaceId],
      'the removed workspace is no longer among the student memberships'
    );

    // The account itself survives: it signs in again and lands in workspace B.
    const again = await signInStudent(sharedCode);
    assert.equal(again.body.student.workspaceId, teacherB.workspaceId);
    assert.deepEqual(again.body.enrollments.map((row: any) => row.workspaceId), [teacherB.workspaceId]);

    // A teacher in the removed workspace may not target the student by id: the
    // stale pointer does not make them a member of that workspace.
    const target = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherA.workspaceId}/assignments`,
      { examId: examA, studentId: sharedStudent },
      teacherA.token
    );
    assert.equal(
      target.status,
      422,
      `targeting the removed student must be refused, got ${target.status} ${JSON.stringify(target.body)}`
    );

    // The removal itself also drops the legacy pointer, so no later consumer of
    // `students.workspace_id` can name the workspace that was just removed.
    assert.equal(pointer[0].workspace_id, null, 'the legacy single-workspace pointer is dropped with the membership');
    assert.equal(pointer[0].class_id, null, 'the class of the removed workspace goes with it');
  });

  // ------------------- 4. a pending request never suspends the legacy workspace

  await t.test('4. a pending invitation does not suspend the workspace the account already reaches', async () => {
    // A second, accepted membership proves a pending request leaves every other
    // workspace untouched.
    await ctx.dataSource.query(
      `INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
       VALUES ($1, $2, $3, 'C2-2', 'active', now())`,
      [legacyStudent, teacherB.workspaceId, classB]
    );

    // The teacher invites the legacy account into the very workspace it already
    // reaches through the single-workspace column.
    const invite = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherA.workspaceId}/invites`,
      { classId: classA, expiresInHours: 2, maxUses: 1 },
      teacherA.token
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));

    const { token } = await signInStudent(legacyCode);
    const redeemed = await helpers.api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, token);
    assert.equal(redeemed.status, 201, JSON.stringify(redeemed.body));
    assert.equal(redeemed.body.status, 'pending', 'the request still waits for the teacher');

    const pendingRow = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2',
      [legacyStudent, teacherA.workspaceId]
    );
    assert.equal(pendingRow[0].status, 'pending');

    // The request is not a decision: the legacy workspace keeps working.
    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(
      list.body.some((row: any) => row.assignmentId === assignmentA),
      'the workspace reached through the legacy column is still listed while the request is pending'
    );
    const startA = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentA}/start`, undefined, token);
    assert.equal(startA.status, 201, JSON.stringify(startA.body));

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, token);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.student.status, 'active', 'a pending request never suspends the global account');
    const pointer = await ctx.dataSource.query('SELECT workspace_id FROM students WHERE id = $1', [legacyStudent]);
    assert.equal(pointer[0].workspace_id, teacherA.workspaceId, 'the legacy pointer still names its workspace');

    // The other membership is untouched.
    const startB = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentB}/start`, undefined, token);
    assert.equal(startB.status, 201, JSON.stringify(startB.body));

    // A decision closes the fallback: a rejected request denies the workspace.
    await ctx.dataSource.query(
      `UPDATE student_enrollments SET status = 'rejected' WHERE student_id = $1 AND workspace_id = $2`,
      [legacyStudent, teacherA.workspaceId]
    );
    const rejectedList = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(rejectedList.status, 200, JSON.stringify(rejectedList.body));
    assert.ok(
      !rejectedList.body.some((row: any) => row.assignmentId === assignmentA),
      'a rejected membership never re-opens the legacy workspace'
    );
    const rejectedStart = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentA}/start`, undefined, token);
    assert.equal(rejectedStart.status, 404, JSON.stringify(rejectedStart.body));

    // A removal denies it too, and the other workspace still works.
    await ctx.dataSource.query(
      `UPDATE student_enrollments SET status = 'removed' WHERE student_id = $1 AND workspace_id = $2`,
      [legacyStudent, teacherA.workspaceId]
    );
    const removedStart = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentA}/start`, undefined, token);
    assert.equal(removedStart.status, 404, JSON.stringify(removedStart.body));
    const stillB = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentB}/start`, undefined, token);
    assert.equal(stillB.status, 201, JSON.stringify(stillB.body));
  });
});
