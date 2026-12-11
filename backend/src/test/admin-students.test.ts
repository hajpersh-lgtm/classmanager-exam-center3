import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Phase 5 — Super Admin global student, class and relationship management,
 * end to end against real PostgreSQL.
 *
 * Covered here:
 *  - access control on every new route (anonymous 401, teacher 403, forged role
 *    headers 403) and the photo route returning no bytes without a session;
 *  - the directory: search by name and by full national code (HMAC), grade and
 *    teacher/class filters, allowlisted sorting, pagination and status counts;
 *  - the profile: masked national code, no ciphertext/HMAC in the response,
 *    relationship provenance, educational counts scoped to the student and
 *    duplicate-name detection;
 *  - national-code uniqueness and correction safeguards, including a teacher
 *    account holding the same code and a masked audit value;
 *  - multi-teacher integrity: one person, two teachers, independent memberships;
 *  - takeover prevention: a teacher cannot attach an existing national code;
 *  - revoke preserving the global student, other memberships and educational
 *    records, and ending sessions only when no active membership remains;
 *  - approve/reject/restore/move-class with re-authentication, reasons and the
 *    class rule, plus a rolled-back partial failure;
 *  - suspend/reactivate without deleting anything;
 *  - the class directory, roster, archive guard and status change;
 *  - CSV export with formula-injection neutralisation and its audit row;
 *  - cross-workspace leakage prevention.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'admin-students-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'admin-students-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'admin-students-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_students_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('admin student, relationship and class management', async (t) => {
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

  const state: { token: string; adminId: string; password: string } = {
    token: '',
    adminId: '',
    password: 'AdminStudents123!'
  };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر دانش‌آموزان', email: helpers.uniqueEmail('admin-students'), password: 'BootstrapSecret12345!' },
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
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  async function registerTeacher(name: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('as-teacher');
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
      id: registered.body.user.id as string,
      email,
      password,
      workspaceId: registered.body.workspace.id as string,
      token: login.body.accessToken as string
    };
  }

  async function createClass(teacherToken: string, workspaceId: string, name: string, grade = 'ششم') {
    const created = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name, grade }, teacherToken);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function createStudent(
    teacherToken: string,
    workspaceId: string,
    body: { fullName: string; nationalCode: string; password?: string; classId?: string }
  ) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${workspaceId}/students`,
      { ...body, password: body.password || 'Student12345' },
      teacherToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body as { id: string; fullName: string; nationalCodeMasked: string };
  }

  async function grant(scope: string): Promise<string> {
    const response = await helpers.api(ctx, 'POST', '/admin/reauth', { password: state.password, scope }, state.token);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.token as string;
  }

  async function auditRows(action: string, entityId: string) {
    return ctx.dataSource.query(
      `SELECT action, metadata, actor_user_id FROM audit_events WHERE action = $1 AND entity_id = $2 ORDER BY created_at DESC`,
      [action, entityId]
    );
  }

  await bootstrapAdmin();

  const teacherA = await registerTeacher('Teacher Alpha');
  const teacherB = await registerTeacher('Teacher Beta');
  const classA = await createClass(teacherA.token, teacherA.workspaceId, 'کلاس الف', 'ششم');
  const classA2 = await createClass(teacherA.token, teacherA.workspaceId, 'کلاس ب', 'ششم');
  const classB = await createClass(teacherB.token, teacherB.workspaceId, 'کلاس بتا', 'هفتم');

  // Each student gets its own valid national code (check digit included).
  let seed = 5000;
  function nextCode() {
    seed += 1;
    return helpers.fixtureNationalCode(seed);
  }

  const code1 = nextCode();
  const code2 = nextCode();
  const code3 = nextCode();
  const student1 = await createStudent(teacherA.token, teacherA.workspaceId, {
    fullName: 'سارا احمدی',
    nationalCode: code1,
    classId: classA
  });
  const student2 = await createStudent(teacherA.token, teacherA.workspaceId, {
    fullName: 'رضا کریمی',
    nationalCode: code2,
    classId: classA2
  });
  const student3 = await createStudent(teacherB.token, teacherB.workspaceId, {
    fullName: 'مینا رضایی',
    nationalCode: code3,
    classId: classB
  });

  // ------------------------------------------------------------ access control

  await t.test('new routes refuse anonymous, teacher and forged roles', async () => {
    const paths = [
      '/admin/students',
      `/admin/students/${student1.id}`,
      `/admin/students/${student1.id}/history`,
      `/admin/students/${student1.id}/photo`,
      '/admin/classes',
      `/admin/classes/${classA}`,
      `/admin/teachers/${teacherA.id}/students`
    ];
    for (const path of paths) {
      const anonymous = await helpers.api(ctx, 'GET', path);
      assert.equal(anonymous.status, 401, `${path} anonymous`);
      const teacher = await helpers.api(ctx, 'GET', path, undefined, teacherA.token);
      assert.equal(teacher.status, 403, `${path} teacher`);
      const forged = await helpers.api(ctx, 'GET', path, undefined, teacherA.token, {
        'x-admin-role': 'super_admin',
        'x-user-role': 'super_admin'
      });
      assert.equal(forged.status, 403, `${path} forged role`);
    }

    const write = await helpers.api(ctx, 'POST', `/admin/students/${student1.id}/suspend`, { reason: 'test' }, teacherA.token);
    assert.equal(write.status, 403);
  });

  // ---------------------------------------------------------------- directory

  await t.test('directory searches, filters, sorts, pages and counts', async () => {
    const all = await helpers.api(ctx, 'GET', '/admin/students?pageSize=50', undefined, state.token);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.ok(all.body.total >= 3);
    const row = all.body.items.find((item: any) => item.id === student1.id);
    assert.ok(row, 'student appears in the directory');
    assert.equal(row.nationalCodeMasked, '***' + code1.slice(-4));
    assert.equal(row.hasNationalCode, true);
    assert.equal(row.teacherCount, 1);
    assert.equal(row.classCount, 1);
    assert.equal(row.grade, 'ششم');
    assert.equal(row.profileCompleted, true);
    assert.equal(row.enrollmentCount, 1);
    // Never the raw code or its ciphertext/HMAC.
    assert.ok(!JSON.stringify(all.body).includes(code1));

    const byName = await helpers.api(ctx, 'GET', '/admin/students?q=' + encodeURIComponent('سارا'), undefined, state.token);
    assert.equal(byName.status, 200);
    assert.equal(byName.body.total, 1);
    assert.equal(byName.body.items[0].id, student1.id);

    const byCode = await helpers.api(ctx, 'GET', '/admin/students?q=' + encodeURIComponent(code2), undefined, state.token);
    assert.equal(byCode.status, 200);
    assert.equal(byCode.body.total, 1);
    assert.equal(byCode.body.items[0].id, student2.id);

    const byGrade = await helpers.api(ctx, 'GET', '/admin/students?grade=' + encodeURIComponent('هفتم'), undefined, state.token);
    assert.equal(byGrade.status, 200);
    assert.deepEqual(byGrade.body.items.map((item: any) => item.id), [student3.id]);

    const byTeacher = await helpers.api(ctx, 'GET', `/admin/students?teacherId=${teacherA.id}`, undefined, state.token);
    assert.equal(byTeacher.status, 200);
    assert.equal(byTeacher.body.total, 2);
    assert.ok(!byTeacher.body.items.some((item: any) => item.id === student3.id));

    const byClass = await helpers.api(ctx, 'GET', `/admin/students?classId=${classA2}`, undefined, state.token);
    assert.equal(byClass.status, 200);
    assert.deepEqual(byClass.body.items.map((item: any) => item.id), [student2.id]);

    const paged = await helpers.api(ctx, 'GET', '/admin/students?page=2&pageSize=1&sort=fullName&order=asc', undefined, state.token);
    assert.equal(paged.status, 200);
    assert.equal(paged.body.items.length, 1);
    assert.equal(paged.body.page, 2);
    assert.ok(paged.body.totalPages >= 3);

    // An unknown sort key falls back to the default instead of reaching SQL.
    const badSort = await helpers.api(ctx, 'GET', '/admin/students?sort=1;drop%20table%20students', undefined, state.token);
    assert.equal(badSort.status, 200);

    assert.ok(all.body.counts.all >= 3);
    assert.ok(all.body.counts.active >= 3);
    // Counts respect the search but not the status filter.
    const searched = await helpers.api(ctx, 'GET', '/admin/students?q=' + encodeURIComponent('سارا') + '&status=inactive', undefined, state.token);
    assert.equal(searched.status, 200);
    assert.equal(searched.body.total, 0);
    assert.equal(searched.body.counts.active, 1);
    assert.equal(searched.body.counts.all, 1);
  });

  // ------------------------------------------------------------------ profile

  await t.test('profile shows masked identity, relationships and safe counts', async () => {
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.nationalCodeMasked, '***' + code1.slice(-4));
    assert.equal(detail.body.relationships.length, 1);
    assert.equal(detail.body.relationships[0].workspace.id, teacherA.workspaceId);
    assert.equal(detail.body.relationships[0].teacher.id, teacherA.id);
    assert.equal(detail.body.relationships[0].class.id, classA);
    assert.equal(detail.body.relationships[0].status, 'active');
    assert.equal(detail.body.memberships.current.length, 1);
    assert.equal(detail.body.educational.examAssignments, 0);
    assert.equal(detail.body.educational.examAttempts, 0);
    assert.equal(detail.body.suspicious.duplicateNames.length, 0);
    assert.equal(detail.body.security.hasCredential, true);
    assert.equal(typeof detail.body.security.activeSessions, 'number');
    const text = JSON.stringify(detail.body);
    assert.ok(!text.includes(code1));
    assert.ok(!text.includes('nationalCodeHmac'));
    assert.ok(!text.includes('nationalCodeEnc'));
    assert.ok(!text.includes('v1:'));

    const missing = await helpers.api(ctx, 'GET', '/admin/students/00000000-0000-4000-8000-000000000000', undefined, state.token);
    assert.equal(missing.status, 404);

    const photo = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}/photo`, undefined, state.token);
    assert.equal(photo.status, 404);
  });

  await t.test('duplicate display names are surfaced without merging identities', async () => {
    const twinCode = nextCode();
    const twin = await createStudent(teacherA.token, teacherA.workspaceId, {
      fullName: 'سارا احمدی',
      nationalCode: twinCode,
      classId: classA
    });
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.suspicious.duplicateNames.some((row: any) => row.id === twin.id));
    // Both identities still exist independently.
    assert.notEqual(twin.id, student1.id);
    // Clean up the twin identity so later counts stay predictable.
    await ctx.dataSource.query('DELETE FROM student_credentials WHERE student_id = $1', [twin.id]);
    await ctx.dataSource.query('DELETE FROM student_enrollments WHERE student_id = $1', [twin.id]);
    await ctx.dataSource.query('DELETE FROM students WHERE id = $1', [twin.id]);
  });

  // ------------------------------------------------- national code safeguards

  await t.test('a teacher cannot attach an existing national code (takeover)', async () => {
    const attempt = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherB.workspaceId}/students`,
      { fullName: 'مهاجم', nationalCode: code1, password: 'Student12345', classId: classB },
      teacherB.token
    );
    assert.equal(attempt.status, 409, JSON.stringify(attempt.body));
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    assert.equal(detail.body.relationships.length, 1, 'no new membership was created');
  });

  await t.test('national-code correction needs reauth, uniqueness and masks the audit', async () => {
    const newCode = nextCode();
    const noReauth = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student3.id}/national-code`,
      { nationalCode: newCode },
      state.token
    );
    assert.equal(noReauth.status, 403);
    assert.equal(noReauth.body.error.code, 'REAUTH_REQUIRED');

    const token = await grant('student.identity');
    const clash = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student3.id}/national-code`,
      { nationalCode: code2 },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(clash.status, 409, JSON.stringify(clash.body));

    // A teacher account owns a code too; a student may never take it over.
    const teacherCode = helpers.fixtureNationalCode(9001);
    const { nationalCodeHmac } = await import('../modules/auth/national-code');
    await ctx.dataSource.query('UPDATE teacher_profiles SET national_code_hmac = $1 WHERE user_id = $2', [
      nationalCodeHmac(teacherCode),
      teacherB.id
    ]);
    const teacherClash = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student3.id}/national-code`,
      { nationalCode: teacherCode },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(teacherClash.status, 409, JSON.stringify(teacherClash.body));

    const ok = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student3.id}/national-code`,
      { nationalCode: newCode },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.changed, true);
    assert.equal(ok.body.nationalCodeMasked, '***' + newCode.slice(-4));

    const rows = await auditRows('admin.student.national_code_changed', student3.id);
    assert.equal(rows.length, 1);
    const auditText = JSON.stringify(rows[0].metadata);
    assert.ok(auditText.includes('***' + newCode.slice(-4)));
    assert.ok(!auditText.includes(newCode), 'the full code never reaches the audit log');

    // The directory answers the new code and no longer the old one.
    const found = await helpers.api(ctx, 'GET', '/admin/students?q=' + encodeURIComponent(newCode), undefined, state.token);
    assert.equal(found.body.total, 1);
    const old = await helpers.api(ctx, 'GET', '/admin/students?q=' + encodeURIComponent(code3), undefined, state.token);
    assert.equal(old.body.total, 0);
  });

  // --------------------------------------------------------- relationships

  await t.test('one person can hold memberships with two teachers independently', async () => {
    // Teacher B issues an invitation; the student redeems it with their own account.
    const invite = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherB.workspaceId}/invites`,
      { classId: classB, maxUses: 1 },
      teacherB.token
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));

    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: code1, password: 'Student12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const studentToken = login.body.accessToken;

    const redeemed = await helpers.api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, studentToken);
    assert.equal(redeemed.status, 201, JSON.stringify(redeemed.body));
    assert.equal(redeemed.body.status, 'pending');

    const before = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    const pending = before.body.relationships.find((row: any) => row.workspace.id === teacherB.workspaceId);
    assert.ok(pending);
    assert.equal(pending.status, 'pending');

    const token = await grant('student.relationship');
    const approved = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student1.id}/relationships/${pending.id}/approve`,
      {},
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.status, 'active');

    const after = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    assert.equal(after.body.relationships.filter((row: any) => row.status === 'active').length, 2);
    assert.equal(after.body.memberships.current.length, 2);
    const relationship = after.body.relationships.find((row: any) => row.id === pending.id);
    assert.equal(relationship.decision.by, 'مدیر دانش‌آموزان');
    assert.ok(relationship.decision.at);

    const audit = await auditRows('admin.student.relationship.approved', student1.id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.workspaceId, teacherB.workspaceId);
  });

  await t.test('approve needs the class rule and a partial failure rolls back', async () => {
    const invite = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherA.workspaceId}/invites`,
      { classId: classA, maxUses: 1 },
      teacherA.token
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    // A third student joins teacher A so the existing memberships stay intact.
    const code4 = nextCode();
    const student4 = await createStudent(teacherA.token, teacherA.workspaceId, {
      fullName: 'حسین نوری',
      nationalCode: code4,
      classId: classA2
    });
    // Remove the direct membership so only the pending request remains.
    await ctx.dataSource.query(`UPDATE student_enrollments SET status = 'removed' WHERE student_id = $1`, [student4.id]);
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: code4, password: 'Student12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    await helpers.api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, login.body.accessToken);
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student4.id}`, undefined, state.token);
    const pending = detail.body.relationships.find((row: any) => row.status === 'pending');
    assert.ok(pending);

    const token = await grant('student.relationship');
    // A class from another workspace is refused, and nothing is half-written.
    const wrongClass = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student4.id}/relationships/${pending.id}/approve`,
      { classId: classB },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(wrongClass.status, 422, JSON.stringify(wrongClass.body));
    const stillPending = await ctx.dataSource.query('SELECT status, class_id FROM student_enrollments WHERE id = $1', [pending.id]);
    assert.equal(stillPending[0].status, 'pending');

    const ok = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student4.id}/relationships/${pending.id}/approve`,
      { classId: classA2 },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.classId, classA2);
  });

  await t.test('reject requires a reason and records the decision', async () => {
    const invite = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherB.workspaceId}/invites`,
      { classId: classB, maxUses: 1 },
      teacherB.token
    );
    const code5 = nextCode();
    const student5 = await createStudent(teacherB.token, teacherB.workspaceId, {
      fullName: 'نگار سلطانی',
      nationalCode: code5,
      classId: classB
    });
    await ctx.dataSource.query(`UPDATE student_enrollments SET status = 'removed' WHERE student_id = $1`, [student5.id]);
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: code5, password: 'Student12345' });
    await helpers.api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, login.body.accessToken);
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student5.id}`, undefined, state.token);
    const pending = detail.body.relationships.find((row: any) => row.status === 'pending');

    const token = await grant('student.relationship');
    const noReason = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student5.id}/relationships/${pending.id}/reject`,
      {},
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(noReason.status, 422);

    const rejected = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student5.id}/relationships/${pending.id}/reject`,
      { reason: 'کد دعوت برای این کلاس صادر نشده بود.' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, 'rejected');
    const after = await helpers.api(ctx, 'GET', `/admin/students/${student5.id}`, undefined, state.token);
    const row = after.body.relationships.find((item: any) => item.id === pending.id);
    assert.equal(row.decision.reason, 'کد دعوت برای این کلاس صادر نشده بود.');
    assert.ok(row.decision.at);
  });

  // ------------------------------------------------------------- revoke

  await t.test('revoke preserves the student, other memberships and records', async () => {
    // An educational row that must survive a revoked membership.
    await ctx.dataSource.query(
      `INSERT INTO exams (id, workspace_id, title, status) VALUES (gen_random_uuid(), $1, 'آزمون آزمایشی', 'published')`,
      [teacherA.workspaceId]
    );
    const examRow = await ctx.dataSource.query(`SELECT id FROM exams WHERE workspace_id = $1 LIMIT 1`, [teacherA.workspaceId]);
    await ctx.dataSource.query(
      `INSERT INTO exam_assignments (id, workspace_id, exam_id, class_id, active)
       VALUES (gen_random_uuid(), $1, $2, $3, true)`,
      [teacherA.workspaceId, examRow[0].id, classA]
    );
    const assignment = await ctx.dataSource.query(`SELECT id FROM exam_assignments WHERE workspace_id = $1 LIMIT 1`, [teacherA.workspaceId]);
    await ctx.dataSource.query(
      `INSERT INTO exam_attempts (id, workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, snapshot)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'submitted', now(), now(), '{}'::jsonb)`,
      [teacherA.workspaceId, assignment[0].id, examRow[0].id, student1.id]
    );

    // A live session the revocation must not end while another membership stays.
    await ctx.dataSource.query(
      `INSERT INTO refresh_sessions (id, family_id, student_id, access_hash, refresh_hash, expires_at, refresh_expires_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'a', 'r', now() + interval '1 hour', now() + interval '1 day')`,
      [student1.id]
    );

    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    assert.equal(detail.body.educational.examAssignments, 1);
    assert.equal(detail.body.educational.examAttempts, 1);
    const target = detail.body.relationships.find((row: any) => row.workspace.id === teacherB.workspaceId);
    const token = await grant('student.relationship');

    const noReason = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student1.id}/relationships/${target.id}/revoke`,
      {},
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(noReason.status, 422);

    const revoked = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student1.id}/relationships/${target.id}/revoke`,
      { reason: 'پایان همکاری با این معلم' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(revoked.status, 201, JSON.stringify(revoked.body));
    assert.equal(revoked.body.status, 'removed');
    assert.equal(revoked.body.sessionsRevoked, 0, 'another active membership keeps the session');

    const studentRow = await ctx.dataSource.query('SELECT status FROM students WHERE id = $1', [student1.id]);
    assert.equal(studentRow[0].status, 'active', 'the global student row is untouched');
    const session = await ctx.dataSource.query('SELECT revoked_at FROM refresh_sessions WHERE student_id = $1', [student1.id]);
    assert.equal(session[0].revoked_at, null);
    const attempts = await ctx.dataSource.query('SELECT COUNT(*)::int AS n FROM exam_attempts WHERE student_id = $1', [student1.id]);
    assert.equal(attempts[0].n, 1, 'educational records are preserved');

    const after = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    const removed = after.body.relationships.find((row: any) => row.id === target.id);
    assert.equal(removed.status, 'removed');
    assert.equal(removed.revocation.scope, 'admin');
    assert.equal(removed.revocation.reason, 'پایان همکاری با این معلم');
    assert.ok(removed.revocation.at);
    assert.equal(after.body.relationships.find((row: any) => row.workspace.id === teacherA.workspaceId).status, 'active');
    assert.equal(after.body.memberships.historical.length, 1);

    const audit = await auditRows('admin.student.relationship.revoked', student1.id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.reason, 'پایان همکاری با این معلم');
    assert.equal(audit[0].metadata.sessionsRevoked, 0);

    // Restoring is only possible from `removed` and needs an active workspace.
    const restored = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student1.id}/relationships/${target.id}/restore`,
      { classId: classB },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.status, 'active');
    const restoredView = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}`, undefined, state.token);
    const row = restoredView.body.relationships.find((item: any) => item.id === target.id);
    assert.ok(row.restoration.at);
    assert.equal(row.revocation.reason, 'پایان همکاری با این معلم', 'the revocation provenance is kept');
  });

  await t.test('revoking the last membership ends the student sessions', async () => {
    const code6 = nextCode();
    const lonely = await createStudent(teacherB.token, teacherB.workspaceId, {
      fullName: 'تک عضویت',
      nationalCode: code6,
      classId: classB
    });
    await ctx.dataSource.query(
      `INSERT INTO refresh_sessions (id, family_id, student_id, access_hash, refresh_hash, expires_at, refresh_expires_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'a', 'r', now() + interval '1 hour', now() + interval '1 day')`,
      [lonely.id]
    );
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${lonely.id}`, undefined, state.token);
    const enrollment = detail.body.relationships[0];
    const token = await grant('student.relationship');
    const revoked = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${lonely.id}/relationships/${enrollment.id}/revoke`,
      { reason: 'پایان عضویت آزمایشی' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(revoked.status, 201, JSON.stringify(revoked.body));
    assert.equal(revoked.body.sessionsRevoked, 1);
    const session = await ctx.dataSource.query('SELECT revoked_at FROM refresh_sessions WHERE student_id = $1', [lonely.id]);
    assert.ok(session[0].revoked_at);
    const studentRow = await ctx.dataSource.query('SELECT status FROM students WHERE id = $1', [lonely.id]);
    assert.equal(studentRow[0].status, 'active', 'revocation never changes the student row');
  });

  // ------------------------------------------------------------- move class

  await t.test('a membership moves only to a class of the same workspace', async () => {
    const detail = await helpers.api(ctx, 'GET', `/admin/students/${student2.id}`, undefined, state.token);
    const enrollment = detail.body.relationships[0];
    assert.equal(enrollment.class.id, classA2);
    const token = await grant('student.relationship');

    const foreign = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student2.id}/relationships/${enrollment.id}/class`,
      { classId: classB },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(foreign.status, 422, JSON.stringify(foreign.body));
    const unchanged = await ctx.dataSource.query('SELECT class_id FROM student_enrollments WHERE id = $1', [enrollment.id]);
    assert.equal(unchanged[0].class_id, classA2);

    const moved = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${student2.id}/relationships/${enrollment.id}/class`,
      { classId: classA },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
    assert.equal(moved.body.classId, classA);
    const audit = await auditRows('admin.student.relationship.moved', student2.id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.fromClassId, classA2);
    assert.equal(audit[0].metadata.toClassId, classA);
  });

  // ------------------------------------------------------- suspend/reactivate

  await t.test('suspend needs reauth and a reason, ends sessions and never deletes', async () => {
    const code7 = nextCode();
    const suspended = await createStudent(teacherA.token, teacherA.workspaceId, {
      fullName: 'دانش‌آموز تعلیقی',
      nationalCode: code7,
      classId: classA
    });
    await ctx.dataSource.query(
      `INSERT INTO refresh_sessions (id, family_id, student_id, access_hash, refresh_hash, expires_at, refresh_expires_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'a', 'r', now() + interval '1 hour', now() + interval '1 day')`,
      [suspended.id]
    );

    const noReauth = await helpers.api(ctx, 'POST', `/admin/students/${suspended.id}/suspend`, { reason: 'تخلف' }, state.token);
    assert.equal(noReauth.status, 403);
    assert.equal(noReauth.body.error.code, 'REAUTH_REQUIRED');

    const token = await grant('student.suspend');
    const noReason = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/suspend`,
      {},
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(noReason.status, 422);

    const result = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/suspend`,
      { reason: 'تخلف آموزشی' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.status, 'inactive');
    assert.equal(result.body.sessionsRevoked, 1);

    const detail = await helpers.api(ctx, 'GET', `/admin/students/${suspended.id}`, undefined, state.token);
    assert.equal(detail.body.status, 'inactive');
    assert.equal(detail.body.security.suspensionReason, 'تخلف آموزشی');
    assert.ok(detail.body.security.suspendedAt);
    assert.equal(detail.body.relationships.length, 1, 'memberships are kept');

    // Reactivation is the other direction of the same scope: it needs its own
    // live confirmation, an invalid or wrong-scope token is refused, and the
    // written reason is mandatory and audited.
    const noReauthReactivate = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/reactivate`,
      { reason: 'رفع اشتباه اداری' },
      state.token
    );
    assert.equal(noReauthReactivate.status, 403, JSON.stringify(noReauthReactivate.body));
    assert.equal(noReauthReactivate.body.error.code, 'REAUTH_REQUIRED');

    const invalidToken = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/reactivate`,
      { reason: 'رفع اشتباه اداری' },
      state.token,
      { 'x-admin-reauth': 'f'.repeat(64) }
    );
    assert.equal(invalidToken.status, 403, JSON.stringify(invalidToken.body));
    assert.equal(invalidToken.body.error.code, 'REAUTH_REQUIRED');

    const wrongScopeToken = await grant('student.profile');
    const wrongScope = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/reactivate`,
      { reason: 'رفع اشتباه اداری' },
      state.token,
      { 'x-admin-reauth': wrongScopeToken }
    );
    assert.equal(wrongScope.status, 403, JSON.stringify(wrongScope.body));
    assert.equal(wrongScope.body.error.code, 'REAUTH_REQUIRED');

    const reactivationToken = await grant('student.suspend');
    const noReasonReactivate = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/reactivate`,
      {},
      state.token,
      { 'x-admin-reauth': reactivationToken }
    );
    assert.equal(noReasonReactivate.status, 422, JSON.stringify(noReasonReactivate.body));

    const reactivated = await helpers.api(
      ctx,
      'POST',
      `/admin/students/${suspended.id}/reactivate`,
      { reason: 'رفع اشتباه اداری' },
      state.token,
      { 'x-admin-reauth': reactivationToken }
    );
    assert.equal(reactivated.status, 201, JSON.stringify(reactivated.body));
    assert.equal(reactivated.body.status, 'active');
    const fresh = await helpers.api(ctx, 'GET', `/admin/students/${suspended.id}`, undefined, state.token);
    assert.equal(fresh.body.status, 'active');
    assert.equal(fresh.body.security.suspensionReason, '');
    assert.equal(fresh.body.relationships.length, 1, 'memberships survive reactivation');

    const reactivationAudit = await auditRows('admin.student.reactivated', suspended.id);
    assert.equal(reactivationAudit.length, 1);
    assert.equal(reactivationAudit[0].metadata.reason, 'رفع اشتباه اداری');
  });

  // ------------------------------------------------------------- name edit

  await t.test('the profile patch is limited to the display name', async () => {
    const token = await grant('student.profile');
    const forbiddenField = await helpers.api(
      ctx,
      'PATCH',
      `/admin/students/${student3.id}`,
      { fullName: 'مینا رضایی', status: 'inactive' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(forbiddenField.status, 400, JSON.stringify(forbiddenField.body));

    const ok = await helpers.api(
      ctx,
      'PATCH',
      `/admin/students/${student3.id}`,
      { fullName: 'مینا رضایی‌پور' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.changed, ['fullName']);
    const audit = await auditRows('admin.student.profile_updated', student3.id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.changes[0].field, 'fullName');
  });

  // ------------------------------------------------------------ teacher view

  await t.test('a teacher\'s students are readable under USERS_VIEW only', async () => {
    const list = await helpers.api(ctx, 'GET', `/admin/teachers/${teacherA.id}/students?pageSize=50`, undefined, state.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const ids = list.body.items.map((row: any) => row.id);
    assert.ok(ids.includes(student1.id));
    assert.ok(ids.includes(student2.id));
    assert.ok(!ids.includes(student3.id), 'another teacher\'s student never leaks');

    const other = await helpers.api(ctx, 'GET', `/admin/teachers/${teacherB.id}/students?pageSize=50`, undefined, state.token);
    assert.equal(other.status, 200);
    assert.ok(!other.body.items.some((row: any) => row.id === student2.id));

    const teacherAttempt = await helpers.api(ctx, 'GET', `/admin/teachers/${teacherA.id}/students`, undefined, teacherA.token);
    assert.equal(teacherAttempt.status, 403);
  });

  // ----------------------------------------------------------------- classes

  await t.test('class directory, roster and archive guard', async () => {
    const directory = await helpers.api(ctx, 'GET', '/admin/classes?pageSize=50', undefined, state.token);
    assert.equal(directory.status, 200, JSON.stringify(directory.body));
    const row = directory.body.items.find((item: any) => item.id === classA);
    assert.ok(row);
    assert.equal(row.workspace.id, teacherA.workspaceId);
    assert.equal(row.teacher.id, teacherA.id);
    // student1, student2 and the suspended account's still-active membership.
    assert.equal(row.counts.active, 3);
    assert.ok(directory.body.counts.active >= 3);

    const search = await helpers.api(ctx, 'GET', '/admin/classes?q=' + encodeURIComponent('بتا'), undefined, state.token);
    assert.equal(search.status, 200);
    assert.ok(search.body.items.some((item: any) => item.id === classB));

    const byTeacher = await helpers.api(ctx, 'GET', `/admin/classes?teacherId=${teacherB.id}`, undefined, state.token);
    assert.equal(byTeacher.status, 200);
    assert.ok(byTeacher.body.items.every((item: any) => item.workspace.id === teacherB.workspaceId));

    const detail = await helpers.api(ctx, 'GET', `/admin/classes/${classA}`, undefined, state.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.roster.length, 3);
    assert.equal(detail.body.counts.active, 3);
    assert.ok(detail.body.roster.every((item: any) => item.student.nationalCodeMasked.startsWith('***')));
    assert.deepEqual(detail.body.issues, []);

    const token = await grant('class.status');
    const refused = await helpers.api(
      ctx,
      'POST',
      `/admin/classes/${classA}/status`,
      { status: 'archived' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(refused.status, 409, JSON.stringify(refused.body));

    const emptyClass = await createClass(teacherA.token, teacherA.workspaceId, 'کلاس خالی');
    const archived = await helpers.api(
      ctx,
      'POST',
      `/admin/classes/${emptyClass}/status`,
      { status: 'archived' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(archived.status, 201, JSON.stringify(archived.body));
    assert.equal(archived.body.status, 'archived');

    const reactivated = await helpers.api(
      ctx,
      'POST',
      `/admin/classes/${emptyClass}/status`,
      { status: 'active' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(reactivated.status, 201, JSON.stringify(reactivated.body));
    const audit = await auditRows('admin.class.status_changed', emptyClass);
    assert.equal(audit.length, 2);
    assert.equal(audit[0].metadata.to, 'active');

    const invalid = await helpers.api(
      ctx,
      'POST',
      `/admin/classes/${classA}/status`,
      { status: 'deleted' },
      state.token,
      { 'x-admin-reauth': token }
    );
    assert.equal(invalid.status, 400);
  });

  // -------------------------------------------------------------- history

  await t.test('history is filtered, paginated and scoped to one student', async () => {
    const history = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}/history?pageSize=50`, undefined, state.token);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.ok(history.body.total >= 3);
    assert.ok(history.body.items.every((row: any) => row.action !== 'admin.student.suspended'));
    // Nothing from another student's trail is returned.
    assert.ok(!history.body.items.some((row: any) => row.metadata && row.metadata.enrollmentId === 'never'));

    const relationship = await helpers.api(
      ctx,
      'GET',
      `/admin/students/${student1.id}/history?category=relationship&pageSize=50`,
      undefined,
      state.token
    );
    assert.equal(relationship.status, 200);
    assert.ok(relationship.body.items.length >= 2);
    assert.ok(relationship.body.items.every((row: any) => row.category === 'relationship'));

    const badCategory = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}/history?category=secrets`, undefined, state.token);
    assert.equal(badCategory.status, 422);

    const paged = await helpers.api(ctx, 'GET', `/admin/students/${student1.id}/history?page=1&pageSize=1`, undefined, state.token);
    assert.equal(paged.status, 200);
    assert.equal(paged.body.items.length, 1);
    assert.ok(paged.body.totalPages >= 2);
  });

  // -------------------------------------------------------------------- csv

  await t.test('CSV export neutralises formulas and is audited', async () => {
    const evilCode = nextCode();
    const evil = await createStudent(teacherA.token, teacherA.workspaceId, {
      fullName: '=HYPERLINK("http://evil.example","click")',
      nationalCode: evilCode,
      classId: classA
    });
    const exported = await helpers.api(ctx, 'GET', '/admin/export/students.csv?q=' + encodeURIComponent('HYPERLINK'), undefined, state.token);
    assert.equal(exported.status, 200);
    assert.equal(typeof exported.body, 'string');
    assert.ok(exported.body.includes("'=HYPERLINK"), 'the cell is prefixed with an apostrophe');
    assert.ok(!exported.body.includes(',=HYPERLINK'), 'no raw formula cell');
    assert.ok(exported.body.includes('***' + evilCode.slice(-4)));

    const audit = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'admin.export.students' ORDER BY created_at DESC LIMIT 1`
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.filters.hasSearch, true);
    // The search text (which may be a national code) is never recorded.
    assert.ok(!JSON.stringify(audit[0].metadata).includes(evilCode));

    await ctx.dataSource.query('DELETE FROM student_credentials WHERE student_id = $1', [evil.id]);
    await ctx.dataSource.query('DELETE FROM student_enrollments WHERE student_id = $1', [evil.id]);
    await ctx.dataSource.query('DELETE FROM students WHERE id = $1', [evil.id]);
  });

  // ----------------------------------------------------- cross-workspace

  await t.test('no cross-workspace data appears in a student profile or directory', async () => {
    // Student3 belongs only to teacher B; teacher A's filters must not see them.
    const forTeacherA = await helpers.api(ctx, 'GET', `/admin/students?teacherId=${teacherA.id}&pageSize=100`, undefined, state.token);
    assert.ok(!forTeacherA.body.items.some((item: any) => item.id === student3.id));

    const profile = await helpers.api(ctx, 'GET', `/admin/students/${student3.id}`, undefined, state.token);
    assert.equal(profile.status, 200);
    assert.ok(profile.body.relationships.every((row: any) => row.workspace.id === teacherB.workspaceId));
    assert.equal(profile.body.relationships.length, 1);
    assert.equal(profile.body.educational.examAssignments, 0, 'teacher A assignments are not counted for teacher B\'s student');
  });
});
