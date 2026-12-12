import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Class/student management fixes, end to end against real PostgreSQL through
 * the real HTTP API:
 *
 *  - an administrative suspension can never be silently undone by a teacher
 *    (neither from the student edit form nor by approving an enrollment), while
 *    activating a non-suspended student keeps working;
 *  - an enrollment may only be approved from `pending`;
 *  - over-long names/codes are rejected as a 400 with a Persian message
 *    (single create, edit and the CSV import loop);
 *  - when the identity-owning teacher's membership is gone and exactly one
 *    active membership remains, that teacher may reset the credential.
 */
process.env.NATIONAL_CODE_HMAC_KEY = 'class-management-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = 'class-management-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_class_mgmt_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** Mirrors what the admin suspend service writes (student-admin.service.ts). */
async function suspend(ctx: any, studentId: string) {
  await ctx.dataSource.query(
    `UPDATE students SET status = 'inactive', suspended_at = now(), suspension_reason = 'تعلیق آزمایشی' WHERE id = $1`,
    [studentId]
  );
}

/** Mirrors what the admin reactivate service writes. */
async function unsuspend(ctx: any, studentId: string) {
  await ctx.dataSource.query(
    `UPDATE students SET status = 'active', suspended_at = NULL, suspended_by = NULL, suspension_reason = '' WHERE id = $1`,
    [studentId]
  );
}

async function studentStatus(ctx: any, studentId: string) {
  const rows = await ctx.dataSource.query('SELECT status, suspended_at FROM students WHERE id = $1', [studentId]);
  return rows[0];
}

test('class/student management — suspension, approval state, widths and credential reset', async (t) => {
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

  async function teacher(name: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('classmgmt');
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
      userId: registered.body.user.id as string,
      workspaceId: registered.body.workspace.id as string
    };
  }

  async function createClass(workspaceId: string, token: string, name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name }, token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function createStudent(workspaceId: string, token: string, fullName: string, nationalCode: string) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${workspaceId}/students`,
      { fullName, nationalCode, password: 'Student123' },
      token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { id: res.body.id as string, nationalCode, password: 'Student123' };
  }

  const owner = await teacher('مالک حساب');
  const colleague = await teacher('معلم دوم');
  const ownerClass = await createClass(owner.workspaceId, owner.token, 'کلاس اصلی');
  await createClass(colleague.workspaceId, colleague.token, 'کلاس همکار');

  const first = await createStudent(owner.workspaceId, owner.token, 'سارا محمدی', helpers.fixtureNationalCode(931001));
  const second = await createStudent(owner.workspaceId, owner.token, 'رضا کریمی', helpers.fixtureNationalCode(931002));

  // ------------------------------------------------------------- widths (400)

  await t.test('over-long values return 400 with a Persian message, never a 500', async () => {
    const longName = 'نام بلند'.repeat(30); // 240 characters
    const longSubject = 'x'.repeat(121);

    const badClass = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/classes`,
      { name: 'کلاس جدید', subject: longSubject },
      owner.token
    );
    assert.equal(badClass.status, 400, JSON.stringify(badClass.body));
    assert.match(badClass.body.error.message, /۱۲۰/);
    assert.match(badClass.body.error.message, /نویسه/);

    const badCreate = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: longName, nationalCode: helpers.fixtureNationalCode(931003), password: 'Student123' },
      owner.token
    );
    assert.equal(badCreate.status, 400, 'an over-long name is a validation failure, not a server fault');
    assert.match(badCreate.body.error.message, /۱۶۰/);
    assert.match(badCreate.body.error.message, /نویسه/);

    const badEdit = await helpers.api(
      ctx,
      'PATCH',
      `/students/${first.id}`,
      { fullName: longName },
      owner.token
    );
    assert.equal(badEdit.status, 400, JSON.stringify(badEdit.body));
    assert.match(badEdit.body.error.message, /۱۶۰/);

    // The CSV import reports the bad rows per row instead of crashing with a
    // 500 after the first row was already committed.
    const imported = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students/import`,
      {
        students: [
          { fullName: 'ورودی سالم', nationalCode: helpers.fixtureNationalCode(931004), password: 'Student123' },
          { fullName: longName, nationalCode: helpers.fixtureNationalCode(931005), password: 'Student123' },
          {
            fullName: 'کد بلند',
            code: 'C'.repeat(41),
            nationalCode: helpers.fixtureNationalCode(931006),
            password: 'Student123'
          }
        ]
      },
      owner.token
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1, 'the good row is still imported');
    assert.equal(imported.body.skipped, 2);
    assert.deepEqual(
      imported.body.errors.map((row: any) => row.row),
      [2, 3],
      'the offending rows are named'
    );
    assert.match(imported.body.errors[0].message, /۱۶۰/);
    assert.match(imported.body.errors[1].message, /۴۰/);
  });

  // ------------------------------------------------ teacher edit vs suspension

  await t.test('a teacher cannot reactivate a suspended student from the edit form', async () => {
    await suspend(ctx, first.id);
    assert.equal((await studentStatus(ctx, first.id)).status, 'inactive');

    const denied = await helpers.api(
      ctx,
      'PATCH',
      `/students/${first.id}`,
      { fullName: 'سارا محمدی', status: 'active' },
      owner.token
    );
    assert.equal(denied.status, 409, JSON.stringify(denied.body));
    assert.match(denied.body.error.message, /مدیر کل/);

    const after = await studentStatus(ctx, first.id);
    assert.equal(after.status, 'inactive', 'the suspension is not undone');
    assert.ok(after.suspended_at, 'suspended_at survives the refused edit');

    // A name-only edit of a suspended student is still allowed; only the
    // activation is the administrator's prerogative.
    const rename = await helpers.api(ctx, 'PATCH', `/students/${first.id}`, { fullName: 'سارا محمدی نژاد' }, owner.token);
    assert.equal(rename.status, 200, JSON.stringify(rename.body));
    assert.equal(rename.body.status, 'inactive');

    // Once the platform admin lifts the suspension, the teacher's normal
    // deactivate/activate cycle keeps working.
    await unsuspend(ctx, first.id);
    const activated = await helpers.api(
      ctx,
      'PATCH',
      `/students/${first.id}`,
      { fullName: 'سارا محمدی نژاد', status: 'active' },
      owner.token
    );
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(activated.body.status, 'active');
  });

  // ------------------------------------------------- enrollment approval rules

  await t.test('enrollment approval: only pending, and never for a suspended student', async () => {
    const invite = await helpers.api(ctx, 'POST', `/workspaces/${colleague.workspaceId}/invites`, {}, colleague.token);
    assert.equal(invite.status, 201, JSON.stringify(invite.body));

    await helpers.resetAuthLimits(ctx);
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: first.nationalCode,
      password: first.password
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const studentToken = login.body.accessToken as string;

    const redeemed = await helpers.api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, studentToken);
    assert.equal(redeemed.status, 201, JSON.stringify(redeemed.body));
    const pending = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${colleague.workspaceId}/enrollments?status=pending`,
      undefined,
      colleague.token
    );
    const enrollment = (pending.body as any[]).find((row) => row.studentId === first.id);
    assert.ok(enrollment, 'the pending request is visible');

    // The administrator suspends the student while the request waits.
    await suspend(ctx, first.id);

    const deniedApprove = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${colleague.workspaceId}/enrollments/${enrollment.id}/approve`,
      {},
      colleague.token
    );
    assert.equal(deniedApprove.status, 409, JSON.stringify(deniedApprove.body));
    assert.match(deniedApprove.body.error.message, /مدیر کل/);

    const enrollmentAfter = await ctx.dataSource.query('SELECT status FROM student_enrollments WHERE id = $1', [
      enrollment.id
    ]);
    assert.equal(enrollmentAfter[0].status, 'pending', 'the refused approval changed nothing');
    assert.equal((await studentStatus(ctx, first.id)).status, 'inactive');

    // Once the suspension is lifted by the administrator, the legitimate
    // approval keeps its exact response shape.
    await unsuspend(ctx, first.id);
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${colleague.workspaceId}/enrollments/${enrollment.id}/approve`,
      {},
      colleague.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.deepEqual(
      { ok: approved.body.ok, status: approved.body.status, classId: approved.body.classId },
      { ok: true, status: 'active', classId: approved.body.classId }
    );

    // An already-active membership is never re-approved.
    const reapprove = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${colleague.workspaceId}/enrollments/${enrollment.id}/approve`,
      {},
      colleague.token
    );
    assert.equal(reapprove.status, 409, JSON.stringify(reapprove.body));
    assert.match(reapprove.body.error.message, /در انتظار/);

    // A rejected request is never approved either.
    const secondInvite = await helpers.api(ctx, 'POST', `/workspaces/${colleague.workspaceId}/invites`, {}, colleague.token);
    assert.equal(secondInvite.status, 201, JSON.stringify(secondInvite.body));
    await helpers.resetAuthLimits(ctx);
    const secondLogin = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: second.nationalCode,
      password: second.password
    });
    assert.equal(secondLogin.status, 201, JSON.stringify(secondLogin.body));
    const secondRedeem = await helpers.api(
      ctx,
      'POST',
      '/student/enrollments/redeem',
      { code: secondInvite.body.code },
      secondLogin.body.accessToken
    );
    assert.equal(secondRedeem.status, 201, JSON.stringify(secondRedeem.body));
    const secondPending = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${colleague.workspaceId}/enrollments?status=pending`,
      undefined,
      colleague.token
    );
    const secondEnrollment = (secondPending.body as any[]).find((row) => row.studentId === second.id);
    assert.ok(secondEnrollment, 'the second request is visible');

    const rejected = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${colleague.workspaceId}/enrollments/${secondEnrollment.id}/reject`,
      {},
      colleague.token
    );
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));
    const approveRejected = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${colleague.workspaceId}/enrollments/${secondEnrollment.id}/approve`,
      {},
      colleague.token
    );
    assert.equal(approveRejected.status, 409, 'a rejected request can never be approved');
    assert.match(approveRejected.body.error.message, /در انتظار/);

    // The sharing teacher (an active membership in the second workspace) cannot
    // undo an administrative suspension from the edit form either.
    await suspend(ctx, first.id);
    const deniedEdit = await helpers.api(
      ctx,
      'PATCH',
      `/students/${first.id}`,
      { fullName: 'سارا محمدی نژاد', status: 'active' },
      colleague.token
    );
    assert.equal(deniedEdit.status, 409, JSON.stringify(deniedEdit.body));
    assert.match(deniedEdit.body.error.message, /مدیر کل/);
    assert.equal((await studentStatus(ctx, first.id)).status, 'inactive', 'the suspension survives');
    await unsuspend(ctx, first.id);
  });

  // ------------------------------------------------------ credential reset

  await t.test('the single remaining membership may reset the credential', async () => {
    // Two active memberships and a foreign teacher: the ownership rule holds.
    const denied = await helpers.api(
      ctx,
      'POST',
      `/students/${first.id}/credentials/reset`,
      { password: 'Hijacked12345' },
      colleague.token
    );
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.match(denied.body.error.message, /چند معلم/);

    // The identity-owning teacher removes their own membership; exactly one
    // active membership remains, so that teacher may hand over a new password.
    const removed = await helpers.api(ctx, 'DELETE', `/students/${first.id}`, undefined, owner.token);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.removedFromWorkspace, true);

    const reset = await helpers.api(
      ctx,
      'POST',
      `/students/${first.id}/credentials/reset`,
      { password: 'Recovered12345' },
      colleague.token
    );
    assert.equal(reset.status, 201, JSON.stringify(reset.body));
    assert.equal(reset.body.ok, true);

    await helpers.resetAuthLimits(ctx);
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: first.nationalCode,
      password: 'Recovered12345'
    });
    assert.equal(login.status, 201, 'the student can sign in with the reset password');
  });

  await t.test('a deactivated membership can never reset a credential it no longer owns', async () => {
    // A student whose identity belongs to the owner, shared with the colleague.
    const third = await createStudent(owner.workspaceId, owner.token, 'مینا رضایی', helpers.fixtureNationalCode(931003));

    const invite = await helpers.api(ctx, 'POST', `/workspaces/${colleague.workspaceId}/invites`, {}, colleague.token);
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    await helpers.resetAuthLimits(ctx);
    const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: third.nationalCode,
      password: third.password
    });
    assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
    const redeemed = await helpers.api(
      ctx,
      'POST',
      '/student/enrollments/redeem',
      { code: invite.body.code },
      studentLogin.body.accessToken
    );
    assert.equal(redeemed.status, 201, JSON.stringify(redeemed.body));
    const pending = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${colleague.workspaceId}/enrollments?status=pending`,
      undefined,
      colleague.token
    );
    const enrollment = (pending.body as any[]).find((row) => row.studentId === third.id);
    assert.ok(enrollment, 'the colleague sees the pending request');
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${colleague.workspaceId}/enrollments/${enrollment.id}/approve`,
      {},
      colleague.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    // The colleague turns the account off in their own workspace: that row
    // becomes `inactive` while the identity owner's membership stays active.
    const off = await helpers.api(
      ctx,
      'PATCH',
      `/students/${third.id}`,
      { fullName: 'مینا رضایی', status: 'inactive' },
      colleague.token
    );
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const rows = await ctx.dataSource.query(
      'SELECT status FROM student_enrollments WHERE student_id = $1 ORDER BY status',
      [third.id]
    );
    assert.deepEqual(
      rows.map((row: any) => row.status),
      ['active', 'inactive'],
      'exactly one active membership remains, and it is not the caller\'s'
    );

    // The deactivated teacher must not take the account over through the reset.
    const denied = await helpers.api(
      ctx,
      'POST',
      `/students/${third.id}/credentials/reset`,
      { password: 'Hijacked12345' },
      colleague.token
    );
    assert.equal(denied.status, 403, JSON.stringify(denied.body));

    // Nothing was written: the original password still signs in, the refused one does not.
    await helpers.resetAuthLimits(ctx);
    const still = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: third.nationalCode,
      password: third.password
    });
    assert.equal(still.status, 201, 'the refused reset changed no credential');
    const hijack = await helpers.api(ctx, 'POST', '/auth/student/login', {
      nationalCode: third.nationalCode,
      password: 'Hijacked12345'
    });
    assert.equal(hijack.status, 401);

    // The identity-owning teacher keeps the ability the reset exists for.
    const ownerReset = await helpers.api(
      ctx,
      'POST',
      `/students/${third.id}/credentials/reset`,
      { password: 'OwnerSet12345' },
      owner.token
    );
    assert.equal(ownerReset.status, 201, JSON.stringify(ownerReset.body));
  });
});
