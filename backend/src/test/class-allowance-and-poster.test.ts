import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The class-count permission and the class exam poster — end to end against real
 * PostgreSQL through the real HTTP API, on its own throwaway database.
 *
 * Proven here, one subtest per behaviour:
 *  1. a new teacher creates exactly one class; the second creation is refused
 *     with a real conflict, so a direct API call cannot bypass the policy;
 *  2. two simultaneous first-class requests cannot both pass: one is created,
 *     the other is refused, and the workspace holds one class;
 *  3. the platform administrator grants the permission and the same teacher can
 *     then create a second class, while every other teacher stays limited;
 *  4. a teacher cannot grant the permission to itself — neither through the admin
 *     route nor by adding the field to its own profile edit — and every change
 *     the administrator makes is recorded in the account's administrative trail;
 *  5. turning the permission off stops new classes but deletes nothing: the
 *     existing classes, their students, assignments and the ability to keep
 *     managing them all survive;
 *  6. an account that already holds several classes keeps them (`legacyMultiClass`
 *     in the directory) and is only stopped from creating another one;
 *  7. the poster returns only the chosen class's current exams — a published
 *     exam of another class, a draft, an archived (cancelled) exam and an expired
 *     assignment are all absent — computes the end time, refuses another
 *     workspace's class and carries no student data at all.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'class-allowance-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'class-allowance-national-code-encryption-2026';
const BOOTSTRAP_SECRET = 'class-allowance-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_class_allowance_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('class allowance and the class exam poster', async (t) => {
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
    await admin.query('DROP DATABASE IF EXISTS ' + DB_NAME + ' WITH (FORCE)');
    await admin.end();
  });

  // ------------------------------------------------------------------ fixtures

  type Owner = { token: string; workspaceId: string; userId: string; email: string; password: string };

  async function teacher(name: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('classallow');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id, {
      allowMultipleClasses: false
    });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string,
      email,
      password
    };
  }

  async function createClass(owner: Owner, name: string) {
    return helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name, grade: 'ششم' }, owner.token);
  }

  async function createClassOk(owner: Owner, name: string): Promise<string> {
    const res = await createClass(owner, name);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  const state = { adminToken: '', adminPassword: 'AdminClasses123!', adminId: '' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر کلاس‌ها', email: helpers.uniqueEmail('admin-classes'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.adminId = created.body.user.id;
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.adminPassword },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.adminPassword
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.adminToken = fresh.body.accessToken as string;
  }

  async function setAllowance(owner: Owner, allowMultipleClasses: boolean) {
    return helpers.api(
      ctx,
      'PATCH',
      '/admin/teachers/' + owner.userId + '/class-allowance',
      { allowMultipleClasses },
      state.adminToken
    );
  }

  async function teacherDetail(owner: Owner) {
    const res = await helpers.api(ctx, 'GET', '/admin/teachers/' + owner.userId, undefined, state.adminToken);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function classAllowance(owner: Owner) {
    const res = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/class-allowance`, undefined, owner.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  let questionSeq = 0;
  async function createQuestion(owner: Owner): Promise<string> {
    questionSeq += 1;
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      {
        type: 'mcq',
        text: 'سؤال شمارهٔ ' + questionSeq + ' این آزمون آزمایشی است.',
        options: ['گزینهٔ الف', 'گزینهٔ ب', 'گزینهٔ ج', 'گزینهٔ د'],
        correct: 1,
        points: 10,
        subject: 'ریاضی',
        grade: 'ششم'
      },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function createExam(owner: Owner, title: string, durationMinutes = 45): Promise<string> {
    const questionId = await createQuestion(owner);
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title,
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes,
        questions: [{ questionId, points: 20 }]
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function publish(owner: Owner, examId: string) {
    const res = await helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  async function archive(owner: Owner, examId: string) {
    const res = await helpers.api(ctx, 'POST', `/exams/${examId}/archive`, {}, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }

  async function assign(owner: Owner, payload: Record<string, unknown>) {
    return helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/assignments`, payload, owner.token);
  }

  await bootstrapAdmin();

  // ------------------------------------------------ 1. the default one-class policy

  await t.test('1. a new teacher creates one class and the second creation is refused', async () => {
    const owner = await teacher('معلم تک‌کلاسه');
    const first = await createClassOk(owner, 'ششم الف');

    const second = await createClass(owner, 'ششم ب');
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.error.code, 'CONFLICT');
    assert.match(second.body.error.message, /یک کلاس فعال/);

    const rows = await ctx.dataSource.query(
      `SELECT name FROM classes WHERE workspace_id = $1 AND status = 'active' ORDER BY name`,
      [owner.workspaceId]
    );
    assert.deepEqual(rows.map((row: any) => row.name), ['ششم الف']);

    const allowance = await classAllowance(owner);
    assert.deepEqual(allowance, {
      allowMultipleClasses: false,
      activeClasses: 1,
      legacyMultiClass: false,
      canCreateClass: false
    });

    // The first class is still fully manageable: only creating another is stopped.
    const renamed = await helpers.api(
      ctx,
      'PATCH',
      '/classes/' + first,
      { name: 'ششم الف — ریاضی' },
      owner.token
    );
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.name, 'ششم الف — ریاضی');
  });

  // -------------------------------------------------------- 2. simultaneous requests

  await t.test('2. two simultaneous first-class requests create exactly one class', async () => {
    const owner = await teacher('معلم هم‌زمان');
    const [a, b] = await Promise.all([createClass(owner, 'کلاس الف'), createClass(owner, 'کلاس ب')]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409], JSON.stringify([a.body, b.body]));
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM classes WHERE workspace_id = $1 AND status = 'active'`,
      [owner.workspaceId]
    );
    assert.equal(rows[0].n, 1);
  });

  // --------------------------------------------------- 3. the administrator's grant

  await t.test('3. the grant lets that teacher create a second class, and no other teacher', async () => {
    const owner = await teacher('معلم مجاز');
    const other = await teacher('معلم بدون مجوز');
    await createClassOk(owner, 'کلاس اول');
    await createClassOk(other, 'کلاس اول');

    const granted = await setAllowance(owner, true);
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.equal(granted.body.changed, true);
    assert.equal(granted.body.classAllowance.allowMultipleClasses, true);
    assert.equal(granted.body.classAllowance.canCreateClass, true);

    await createClassOk(owner, 'کلاس دوم');
    await createClassOk(owner, 'کلاس سوم');

    // The permission belongs to one account: the other teacher is still limited.
    const refused = await createClass(other, 'کلاس دوم');
    assert.equal(refused.status, 409, JSON.stringify(refused.body));

    // The teacher sees the permission on its own route, and the directory on its own.
    const allowance = await classAllowance(owner);
    assert.equal(allowance.allowMultipleClasses, true);
    assert.equal(allowance.activeClasses, 3);
    assert.equal(allowance.canCreateClass, true);
    const detail = await teacherDetail(owner);
    assert.deepEqual(detail.classAllowance, {
      allowMultipleClasses: true,
      activeClasses: 3,
      legacyMultiClass: true,
      canCreateClass: true
    });
    const otherDetail = await teacherDetail(other);
    assert.equal(otherDetail.classAllowance.allowMultipleClasses, false);
    assert.equal(otherDetail.classAllowance.canCreateClass, false);
  });

  // ----------------------------------------------------- 4. only the administrator writes it

  await t.test('4. a teacher cannot grant itself the permission, and the change is audited', async () => {
    const owner = await teacher('معلم خودسر');
    await createClassOk(owner, 'کلاس تنها');

    // The admin route refuses a teacher token outright.
    const viaAdmin = await helpers.api(
      ctx,
      'PATCH',
      '/admin/teachers/' + owner.userId + '/class-allowance',
      { allowMultipleClasses: true },
      owner.token
    );
    assert.equal(viaAdmin.status, 403, JSON.stringify(viaAdmin.body));

    // The profile edit route does not carry the field at all.
    const viaProfile = await helpers.api(
      ctx,
      'PATCH',
      '/auth/me/profile',
      { allowMultipleClasses: true, schoolName: 'دبیرستان نمونه' },
      owner.token
    );
    assert.equal(viaProfile.status, 400, JSON.stringify(viaProfile.body));

    const stored = await ctx.dataSource.query(
      'SELECT allow_multiple_classes FROM teacher_profiles WHERE user_id = $1',
      [owner.userId]
    );
    assert.equal(stored[0].allow_multiple_classes, false);

    // A non-boolean value is refused instead of being read as "off".
    const bad = await helpers.api(
      ctx,
      'PATCH',
      '/admin/teachers/' + owner.userId + '/class-allowance',
      { allowMultipleClasses: 'yes' },
      state.adminToken
    );
    assert.equal(bad.status, 400, JSON.stringify(bad.body));

    // The administrator's change is in this account's own administrative trail.
    const turnedOn = await setAllowance(owner, true);
    assert.equal(turnedOn.status, 200, JSON.stringify(turnedOn.body));
    const history = await helpers.api(
      ctx,
      'GET',
      '/admin/teachers/' + owner.userId + '/history?pageSize=20',
      undefined,
      state.adminToken
    );
    assert.equal(history.status, 200, JSON.stringify(history.body));
    const entry = (history.body.items || []).find((row: any) => row.action === 'admin.teacher.class_allowance');
    assert.ok(entry, 'the permission change is in the administrative history');
    assert.deepEqual(entry.metadata.fields, ['allowMultipleClasses']);
    assert.equal(entry.actor.name, 'مدیر کلاس‌ها');
  });

  // ------------------------------------------------- 5. switching it off deletes nothing

  await t.test('5. switching the permission off keeps every existing class and its data', async () => {
    const owner = await teacher('معلم چندکلاسه');
    const granted = await setAllowance(owner, true);
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    const classA = await createClassOk(owner, 'کلاس الف');
    const classB = await createClassOk(owner, 'کلاس ب');

    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: 'دانش‌آموز آزمون', nationalCode: helpers.uniqueNationalCode(), password: 'Student123', classId: classA },
      owner.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));
    const examId = await createExam(owner, 'آزمون کلاس الف');
    await publish(owner, examId);
    const assigned = await assign(owner, { examId, classId: classA, durationMinutes: 30 });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));

    const revoked = await setAllowance(owner, false);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.classAllowance.allowMultipleClasses, false);
    assert.equal(revoked.body.classAllowance.activeClasses, 2);
    assert.equal(revoked.body.classAllowance.legacyMultiClass, true);
    assert.equal(revoked.body.classAllowance.canCreateClass, false);

    // Nothing was deleted, merged or reassigned.
    const classes = await ctx.dataSource.query(
      `SELECT id, name FROM classes WHERE workspace_id = $1 AND status = 'active' ORDER BY name`,
      [owner.workspaceId]
    );
    assert.deepEqual(classes.map((row: any) => row.name), ['کلاس الف', 'کلاس ب']);
    const enrollments = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM student_enrollments WHERE workspace_id = $1 AND status = $2',
      [owner.workspaceId, 'active']
    );
    assert.equal(enrollments[0].n, 1);
    const assignments = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM exam_assignments WHERE workspace_id = $1',
      [owner.workspaceId]
    );
    assert.equal(assignments[0].n, 1);

    // Both classes stay manageable.
    const list = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/classes`, undefined, owner.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.length, 2);
    const renamed = await helpers.api(ctx, 'PATCH', '/classes/' + classB, { name: 'کلاس ب — علوم' }, owner.token);
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));

    // Only the next creation is refused.
    const refused = await createClass(owner, 'کلاس سوم');
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
  });

  // --------------------------------------------------------------- 6. the poster

  await t.test('6. the poster carries only the chosen class’s current exams and no student data', async () => {
    const owner = await teacher('معلم پوستر');
    await setAllowance(owner, true);
    const classA = await createClassOk(owner, 'ششم الف');
    const classB = await createClassOk(owner, 'ششم ب');

    // A real student of class A, so a leaked name would be visible in the payload.
    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: 'زهرا محمدی', nationalCode: helpers.uniqueNationalCode(), password: 'Student123', classId: classA },
      owner.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));

    const now = Date.now();
    const inDays = (days: number) => new Date(now + days * 86400000).toISOString();

    // 1 — a published exam of class A with a future opening: on the poster.
    const upcoming = await createExam(owner, 'آزمون ریاضی فصل اول', 45);
    await publish(owner, upcoming);
    const upcomingAssignment = await assign(owner, {
      examId: upcoming,
      classId: classA,
      startsAt: inDays(2),
      dueAt: inDays(3),
      durationMinutes: 45
    });
    assert.equal(upcomingAssignment.status, 201, JSON.stringify(upcomingAssignment.body));

    // 2 — a published exam already running with a deadline still ahead: on it.
    const running = await createExam(owner, 'آزمون علوم در حال اجرا', 30);
    await publish(owner, running);
    const runningAssignment = await assign(owner, {
      examId: running,
      classId: classA,
      startsAt: new Date(now - 3600000).toISOString(),
      dueAt: inDays(1),
      durationMinutes: 30
    });
    assert.equal(runningAssignment.status, 201, JSON.stringify(runningAssignment.body));

    // 3 — an expired assignment: excluded.
    const expired = await createExam(owner, 'آزمون منقضی', 30);
    await publish(owner, expired);
    const expiredAssignment = await assign(owner, {
      examId: expired,
      classId: classA,
      startsAt: new Date(now - 5 * 86400000).toISOString(),
      dueAt: new Date(now - 4 * 86400000).toISOString(),
      durationMinutes: 30
    });
    assert.equal(expiredAssignment.status, 201, JSON.stringify(expiredAssignment.body));

    // 4 — an archived (cancelled) exam: assigned first, then cancelled, so the
    //     poster has to drop a row that was valid when it was created.
    const cancelled = await createExam(owner, 'آزمون لغوشده', 30);
    await publish(owner, cancelled);
    const cancelledAssignment = await assign(owner, { examId: cancelled, classId: classA, durationMinutes: 30 });
    assert.equal(cancelledAssignment.status, 201, JSON.stringify(cancelledAssignment.body));
    await archive(owner, cancelled);

    // 5 — an unpublished draft: it cannot even be assigned, so it is absent by
    //     construction; the poster query would drop it as well.
    const draft = await createExam(owner, 'آزمون پیش‌نویس', 30);
    const draftAssignment = await assign(owner, { examId: draft, classId: classA, durationMinutes: 30 });
    assert.equal(draftAssignment.status, 422, JSON.stringify(draftAssignment.body));

    // 6 — another class's published exam: never on this poster.
    const otherClassExam = await createExam(owner, 'آزمون کلاس دیگر', 30);
    await publish(owner, otherClassExam);
    const otherClassAssignment = await assign(owner, { examId: otherClassExam, classId: classB, durationMinutes: 30 });
    assert.equal(otherClassAssignment.status, 201, JSON.stringify(otherClassAssignment.body));

    // 7 — a switched-off assignment: excluded.
    const offExam = await createExam(owner, 'آزمون خاموش', 30);
    await publish(owner, offExam);
    const offAssignment = await assign(owner, { examId: offExam, classId: classA, durationMinutes: 30 });
    assert.equal(offAssignment.status, 201, JSON.stringify(offAssignment.body));
    const switchedOff = await helpers.api(
      ctx,
      'PATCH',
      '/assignments/' + offAssignment.body.id,
      { active: false },
      owner.token
    );
    assert.equal(switchedOff.status, 200, JSON.stringify(switchedOff.body));

    const poster = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/exam-poster?classId=` + classA,
      undefined,
      owner.token
    );
    assert.equal(poster.status, 200, JSON.stringify(poster.body));
    assert.equal(poster.body.className, 'ششم الف');
    assert.equal(poster.body.schoolName, '');
    assert.deepEqual(
      poster.body.exams.map((row: any) => row.title),
      ['آزمون علوم در حال اجرا', 'آزمون ریاضی فصل اول'],
      'only the running and upcoming exams of this class, oldest opening first'
    );
    const [runningRow, upcomingRow] = poster.body.exams;
    // The end time is computed from the opening and the duration.
    assert.equal(
      new Date(runningRow.endsAt).getTime() - new Date(runningRow.startsAt).getTime(),
      30 * 60000
    );
    assert.equal(
      new Date(upcomingRow.endsAt).getTime() - new Date(upcomingRow.startsAt).getTime(),
      45 * 60000
    );
    assert.equal(upcomingRow.durationMinutes, 45);

    // No student data travels with the poster at all.
    const serialised = JSON.stringify(poster.body);
    assert.doesNotMatch(serialised, /زهرا/);
    assert.doesNotMatch(serialised, /محمدی/);
    assert.doesNotMatch(serialised, /nationalCode/);
    assert.doesNotMatch(serialised, /studentId|studentName/);

    // The other class's poster holds its own exam and none of class A's.
    const posterB = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/exam-poster?classId=` + classB,
      undefined,
      owner.token
    );
    assert.equal(posterB.status, 200, JSON.stringify(posterB.body));
    assert.deepEqual(posterB.body.exams.map((row: any) => row.title), ['آزمون کلاس دیگر']);

    // A class with nothing current produces an empty list, never a made-up exam.
    const emptyClass = await createClassOk(owner, 'کلاس بدون آزمون');
    const emptyPoster = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/exam-poster?classId=` + emptyClass,
      undefined,
      owner.token
    );
    assert.equal(emptyPoster.status, 200, JSON.stringify(emptyPoster.body));
    assert.deepEqual(emptyPoster.body.exams, []);
  });

  await t.test('7. the poster refuses another teacher’s class and an anonymous caller', async () => {
    const owner = await teacher('معلم پوستر اول');
    await setAllowance(owner, true);
    const classA = await createClassOk(owner, 'کلاس من');
    const stranger = await teacher('معلم دیگر');

    // Another teacher's class id inside the caller's own workspace path: the
    // class does not belong to that workspace, so it is refused.
    const foreign = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${stranger.workspaceId}/exam-poster?classId=` + classA,
      undefined,
      stranger.token
    );
    assert.equal(foreign.status, 422, JSON.stringify(foreign.body));
    assert.equal(foreign.body.error.code, 'VALIDATION_FAILED');

    // Reaching for another workspace's poster directly is a workspace gate.
    const otherWorkspace = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/exam-poster?classId=` + classA,
      undefined,
      stranger.token
    );
    assert.equal(otherWorkspace.status, 403, JSON.stringify(otherWorkspace.body));

    // Anonymous callers get nothing at all.
    const anonymous = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/exam-poster?classId=` + classA
    );
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

    // A missing class id is a clear validation answer, not an empty poster.
    const missing = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/exam-poster`,
      undefined,
      owner.token
    );
    assert.equal(missing.status, 422, JSON.stringify(missing.body));
  });
});
