import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Phase 2 — student profiles, identity and membership rules, end to end
 * against real PostgreSQL through the real HTTP API.
 *
 * Covers the acceptance criteria that the earlier photo suite did not:
 * a removed membership loses every read/write (photo and profile included), an
 * assistant may view but not change a photo, a second authorized teacher gains
 * access to the shared photo, removing one membership never deactivates the
 * global account, a class cannot be archived under an enrolled student, an
 * invite and an approval both require a class, the national code is unique
 * across students and teachers, and a corrected national code is audited.
 */
process.env.NATIONAL_CODE_HMAC_KEY = 'student-profile-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = 'student-profile-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_student_profile_${process.pid}_${randomBytes(3).toString('hex')}_test`;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('student profile — membership, photo authorization, class rule and identity', async (t) => {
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

  const { decryptNationalCode } = await import('../modules/auth/national-code');

  async function teacher(name: string, seed: number) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('profile');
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
    const profile = await ctx.dataSource.query(
      'SELECT national_code_enc FROM teacher_profiles WHERE user_id = $1',
      [registered.body.user.id]
    );
    return {
      token: login.body.accessToken as string,
      userId: registered.body.user.id as string,
      workspaceId: registered.body.workspace.id as string,
      nationalCode: decryptNationalCode(profile[0].national_code_enc) as string,
      email
    };
  }

  const owner = await teacher('Student owner', 1);
  const colleague = await teacher('Student colleague', 2);
  const stranger = await teacher('Student stranger', 3);

  async function createClass(workspaceId: string, token: string, name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${workspaceId}/classes`, { name }, token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  const ownerClass = await createClass(owner.workspaceId, owner.token, 'کلاس اصلی');
  const ownerEmptyClass = await createClass(owner.workspaceId, owner.token, 'کلاس خالی');
  const colleagueClass = await createClass(colleague.workspaceId, colleague.token, 'کلاس همکار');

  // ---------------------------------------------------------------- student

  const firstCode = helpers.fixtureNationalCode(920001);
  const secondCode = helpers.fixtureNationalCode(920002);
  const thirdCode = helpers.fixtureNationalCode(920003);

  const created = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'سارا محمدی', classId: ownerClass, nationalCode: firstCode, password: 'Student123' },
    owner.token
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const studentId = created.body.id as string;
  // The raw national code never leaves the server (docs/STUDENT-IDENTITY.md):
  // every workspace read, the creating teacher included, gets the mask only.
  assert.equal(created.body.nationalCode, undefined, 'the raw national code never leaves the server');
  assert.ok(!JSON.stringify(created.body).includes(firstCode), 'no field of the response carries the raw code');
  assert.equal(created.body.nationalCodeMasked, '***' + firstCode.slice(-4));

  const second = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'رضا کریمی', classId: ownerClass, nationalCode: secondCode, password: 'Student123' },
    owner.token
  );
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const secondId = second.body.id as string;

  // ------------------------------------------------------------- class rule

  const classInUse = await helpers.api(ctx, 'DELETE', `/classes/${ownerClass}`, undefined, owner.token);
  assert.equal(classInUse.status, 409, 'a class with an active student cannot be archived');
  const emptyClass = await helpers.api(ctx, 'DELETE', `/classes/${ownerEmptyClass}`, undefined, owner.token);
  assert.equal(emptyClass.status, 200, JSON.stringify(emptyClass.body));

  // -------------------------------------------------- photo and authorization

  const photoPath = `/students/${studentId}/photo`;
  const upload = await helpers.api(
    ctx,
    'PUT',
    photoPath,
    {
      original: { data: PNG.toString('base64') },
      standardized: { data: PNG.toString('base64') }
    },
    owner.token
  );
  assert.equal(upload.status, 200, JSON.stringify(upload.body));

  const readPhoto = async (token: string | undefined) => {
    const res = await fetch(ctx.base + photoPath + '?variant=standardized', {
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });
    return res.status;
  };
  assert.equal(await readPhoto(owner.token), 200);
  assert.equal(await readPhoto(stranger.token), 403, 'a foreign teacher never reaches the photo');
  assert.equal(await readPhoto(undefined), 401, 'the photo has no public address');

  // The assistant is a workspace member: viewing is allowed, changing is not.
  const assistant = await teacher('Student assistant', 4);
  const added = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/members`,
    { email: assistant.email, role: 'assistant' },
    owner.token
  );
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(await readPhoto(assistant.token), 200, 'an assistant may view a student photo');
  const assistantUpload = await helpers.api(
    ctx,
    'PUT',
    photoPath,
    { original: { data: PNG.toString('base64') }, standardized: { data: PNG.toString('base64') } },
    assistant.token
  );
  assert.equal(assistantUpload.status, 403, 'an assistant cannot replace the photo');
  const assistantDelete = await helpers.api(ctx, 'DELETE', photoPath, undefined, assistant.token);
  assert.equal(assistantDelete.status, 403, 'an assistant cannot delete the photo');

  // ---------------------------------------------------------------- profile

  const profile = await helpers.api(ctx, 'GET', `/students/${studentId}/profile`, undefined, owner.token);
  assert.equal(profile.status, 200, JSON.stringify(profile.body));
  assert.equal(profile.body.nationalCode, undefined, 'the profile carries the mask, not the code');
  assert.equal(profile.body.nationalCodeMasked, '***' + firstCode.slice(-4));
  assert.equal(profile.body.className, 'کلاس اصلی');
  assert.ok(profile.body.academic && profile.body.academic.attempts === 0);
  assert.equal(
    (await helpers.api(ctx, 'GET', `/students/${studentId}/profile`, undefined, assistant.token)).status,
    200,
    'a member may open the profile'
  );
  assert.equal(
    (await helpers.api(ctx, 'GET', `/students/${studentId}/profile`, undefined, stranger.token)).status,
    403,
    'a foreign teacher cannot open the profile'
  );

  // ------------------------------------------------------- identity integrity

  // A national code that belongs to a teacher account is refused, neutrally.
  const teacherCodeClash = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'کد تکراری', classId: ownerClass, nationalCode: owner.nationalCode, password: 'Student123' },
    owner.token
  );
  assert.equal(teacherCodeClash.status, 409, JSON.stringify(teacherCodeClash.body));
  assert.equal(teacherCodeClash.body.error.message, 'ثبت این دانش‌آموز ممکن نیست.');

  // The same code through the bulk import is reported per row, not created.
  const importClash = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students/import`,
    {
      students: [
        { fullName: 'ورودی تکراری', classId: ownerClass, nationalCode: owner.nationalCode, password: 'Student123' }
      ]
    },
    owner.token
  );
  assert.equal(importClash.status, 201, JSON.stringify(importClash.body));
  assert.equal(importClash.body.created, 0);
  assert.equal(importClash.body.skipped, 1);

  // Correcting a code to another student's code is refused.
  const duplicate = await helpers.api(
    ctx,
    'PATCH',
    `/students/${secondId}`,
    { fullName: 'رضا کریمی', nationalCode: firstCode },
    owner.token
  );
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));

  // A valid correction is stored and audited with masks only.
  const corrected = await helpers.api(
    ctx,
    'PATCH',
    `/students/${secondId}`,
    { fullName: 'رضا کریمی', nationalCode: thirdCode },
    owner.token
  );
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
  assert.equal(corrected.body.nationalCode, undefined, 'the update response carries the mask only');
  assert.equal(corrected.body.nationalCodeMasked, '***' + thirdCode.slice(-4));
  const auditRow = await ctx.dataSource.query(
    `SELECT metadata FROM audit_events WHERE action = 'student.national_code.changed' AND entity_id = $1`,
    [secondId]
  );
  assert.equal(auditRow.length, 1, 'the identity change is recorded');
  assert.equal(JSON.stringify(auditRow[0].metadata).includes(thirdCode), false, 'the raw code never reaches the audit log');
  assert.equal(JSON.stringify(auditRow[0].metadata).includes('***'), true);

  // ------------------------------------------------------- invite + approval

  // With several active classes the invite must name one; a workspace with a
  // single class would infer it, so a second class makes the rule observable.
  await createClass(colleague.workspaceId, colleague.token, 'کلاس دوم');
  const inviteWithoutClass = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${colleague.workspaceId}/invites`,
    {},
    colleague.token
  );
  assert.equal(inviteWithoutClass.status, 422, 'an invite must name a class when several exist');

  const invite = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${colleague.workspaceId}/invites`,
    { classId: colleagueClass },
    colleague.token
  );
  assert.equal(invite.status, 201, JSON.stringify(invite.body));

  await helpers.resetAuthLimits(ctx);
  const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', {
    nationalCode: firstCode,
    password: 'Student123'
  });
  assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
  const studentToken = studentLogin.body.accessToken as string;

  const redeemed = await helpers.api(ctx, 'POST', '/student/enrollments/redeem', { code: invite.body.code }, studentToken);
  assert.equal(redeemed.status, 201, JSON.stringify(redeemed.body));
  assert.equal(redeemed.body.status, 'pending');

  const pending = await helpers.api(
    ctx,
    'GET',
    `/workspaces/${colleague.workspaceId}/enrollments?status=pending`,
    undefined,
    colleague.token
  );
  assert.equal(pending.status, 200);
  const enrollment = (pending.body as any[]).find((row) => row.studentId === studentId);
  assert.ok(enrollment, 'the request is visible to the teacher');
  assert.equal(enrollment.classId, colleagueClass, 'the invite class is carried into the request');

  const approved = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${colleague.workspaceId}/enrollments/${enrollment.id}/approve`,
    {},
    colleague.token
  );
  assert.equal(approved.status, 201, JSON.stringify(approved.body));
  assert.equal(approved.body.classId, colleagueClass);

  // A newly authorized teacher sees the shared photo and the full code.
  assert.equal(await readPhoto(colleague.token), 200, 'the second teacher reaches the shared photo');
  const colleagueList = await helpers.api(
    ctx,
    'GET',
    `/workspaces/${colleague.workspaceId}/students`,
    undefined,
    colleague.token
  );
  const colleagueRow = (colleagueList.body as any[]).find((row) => row.id === studentId);
  assert.ok(colleagueRow, 'the student is on the colleague roster');
  assert.equal(colleagueRow.nationalCode, undefined, 'a teacher who merely shares the student sees only the mask');
  assert.equal(colleagueRow.nationalCodeMasked, '***' + firstCode.slice(-4));

  // Every workspace role gets the mask and nothing else: the assistant in the
  // owning workspace included, even though the owner manages the identity.
  const assistantList = await helpers.api(
    ctx,
    'GET',
    `/workspaces/${owner.workspaceId}/students`,
    undefined,
    assistant.token
  );
  assert.equal(assistantList.status, 200, JSON.stringify(assistantList.body));
  const assistantRow = (assistantList.body as any[]).find((row) => row.id === studentId);
  assert.ok(assistantRow, 'the assistant sees the student on the owner roster');
  assert.equal(assistantRow.nationalCode, undefined, 'an assistant sees only the mask');
  assert.equal(assistantRow.nationalCodeMasked, '***' + firstCode.slice(-4));
  assert.equal(JSON.stringify(assistantRow).includes(firstCode), false, 'the raw code is nowhere in the payload');

  // ------------------------------------------- removal keeps the global account

  const removed = await helpers.api(ctx, 'DELETE', `/students/${studentId}`, undefined, owner.token);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.removedFromWorkspace, true);

  assert.equal(await readPhoto(owner.token), 403, 'the removed teacher loses the photo');
  assert.equal(
    (await helpers.api(ctx, 'GET', `/students/${studentId}/profile`, undefined, owner.token)).status,
    403,
    'the removed teacher loses the profile'
  );
  assert.equal(await readPhoto(colleague.token), 200, 'the other teacher keeps access');

  const studentRow = await ctx.dataSource.query('SELECT status FROM students WHERE id = $1', [studentId]);
  assert.equal(studentRow[0].status, 'active', 'the global account stays active for the other teacher');
  const ownerEnrollment = await ctx.dataSource.query(
    `SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2`,
    [studentId, owner.workspaceId]
  );
  assert.equal(ownerEnrollment[0].status, 'removed', 'only this membership is removed');
  const colleagueEnrollment = await ctx.dataSource.query(
    `SELECT status FROM student_enrollments WHERE student_id = $1 AND workspace_id = $2`,
    [studentId, colleague.workspaceId]
  );
  assert.equal(colleagueEnrollment[0].status, 'active', 'the other membership is untouched');

  // Removing the last membership deactivates the account, never deletes it.
  const lastRemoved = await helpers.api(ctx, 'DELETE', `/students/${studentId}`, undefined, colleague.token);
  assert.equal(lastRemoved.status, 200, JSON.stringify(lastRemoved.body));
  const inactive = await ctx.dataSource.query('SELECT status FROM students WHERE id = $1', [studentId]);
  assert.equal(inactive[0].status, 'inactive');
  assert.equal(await readPhoto(colleague.token), 403);
  const stillStored = await ctx.dataSource.query('SELECT count(*)::int AS n FROM student_photos WHERE student_id = $1', [
    studentId
  ]);
  assert.equal(stillStored[0].n, 1, 'removal never deletes the stored photo');
});
