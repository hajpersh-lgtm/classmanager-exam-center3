/*
 * `/auth/me` workspace bootstrap.
 *
 * The teacher panel opens from the session payload, so a teacher with a
 * complete profile receives the same workspace list `GET /workspaces` answers.
 * Proven here through the real HTTP routes on a throwaway PostgreSQL database:
 *
 *   - an owner gets only their own active workspace, with role `owner`;
 *   - a member gets the workspace where their membership is active, with that
 *     membership's role, and loses it once the membership is removed;
 *   - another teacher's workspace never leaks into the list;
 *   - the payload equals `GET /workspaces` exactly (same fields, same rules);
 *   - `/auth/me` reads the membership rows once, not twice;
 *   - an incomplete profile, a student and a platform admin run no workspace
 *     query and receive no `workspaces` field.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { Repository } from 'typeorm';
import { Workspace, WorkspaceMembership } from '../database/entities';

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'auth-me-workspaces-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'auth-me-workspaces-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_auth_me_ws_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** Counts repository reads by entity, so query behaviour is asserted directly. */
function trackRepositoryReads() {
  const counts = { workspaceFind: 0, workspaceFindByIds: 0, membershipFind: 0 };
  const proto = Repository.prototype as any;
  const originalFind = proto.find;
  const originalFindByIds = proto.findByIds;
  proto.find = function (...args: any[]) {
    if (this.metadata && this.metadata.target === Workspace) counts.workspaceFind += 1;
    else if (this.metadata && this.metadata.target === WorkspaceMembership) counts.membershipFind += 1;
    return originalFind.apply(this, args);
  };
  proto.findByIds = function (...args: any[]) {
    if (this.metadata && this.metadata.target === Workspace) counts.workspaceFindByIds += 1;
    return originalFindByIds.apply(this, args);
  };
  return {
    counts,
    reset() {
      counts.workspaceFind = 0;
      counts.workspaceFindByIds = 0;
      counts.membershipFind = 0;
    },
    restore() {
      proto.find = originalFind;
      proto.findByIds = originalFindByIds;
    }
  };
}

test('auth/me carries the teacher workspace list without an extra membership query', async (t) => {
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
  const reads = trackRepositoryReads();
  t.after(async () => {
    reads.restore();
    await ctx.app.close();
    await admin.query('DROP DATABASE IF EXISTS ' + DB_NAME + ' WITH (FORCE)');
    await admin.end();
  });

  type Teacher = { token: string; userId: string; workspaceId: string; email: string };

  async function teacher(name: string): Promise<Teacher> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('me-ws');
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
      workspaceId: registered.body.workspace.id as string,
      email
    };
  }

  const owner = await teacher('مالک');
  const member = await teacher('عضو');
  const outsider = await teacher('بیرونی');

  await t.test('an owner receives only their own workspace, with role owner', async () => {
    reads.reset();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, owner.token);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.ok(Array.isArray(me.body.workspaces), 'the session carries a workspace array');
    assert.deepEqual(
      me.body.workspaces.map((row: any) => ({ id: row.id, role: row.role })),
      [{ id: owner.workspaceId, role: 'owner' }],
      'only the owner’s own workspace is listed, as owner'
    );
    assert.equal(reads.counts.membershipFind, 1, 'the memberships are read once, not twice');
    assert.equal(reads.counts.workspaceFind, 1, 'the owned active workspaces are read once');
    assert.equal(reads.counts.workspaceFindByIds, 1, 'the allowed workspaces are read once');
  });

  await t.test('a member receives the workspace where their membership is active, with its role', async () => {
    const invite = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/members`,
      { email: member.email, role: 'assistant' },
      owner.token
    );
    assert.equal(invite.status, 201, JSON.stringify(invite.body));

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, member.token);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    const rows = me.body.workspaces.map((row: any) => ({ id: row.id, role: row.role }));
    assert.deepEqual(
      rows.sort((a: any, b: any) => a.id.localeCompare(b.id)),
      [
        { id: member.workspaceId, role: 'owner' },
        { id: owner.workspaceId, role: 'assistant' }
      ].sort((a, b) => a.id.localeCompare(b.id)),
      'the member sees their own workspace plus the invited one with its real role'
    );
  });

  await t.test('the /auth/me list matches GET /workspaces exactly and never leaks another workspace', async () => {
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, member.token);
    const list = await helpers.api(ctx, 'GET', '/workspaces', undefined, member.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(me.body.workspaces, list.body, 'both routes answer the same contract');

    const ids = me.body.workspaces.map((row: any) => row.id);
    assert.equal(ids.includes(outsider.workspaceId), false, 'an unrelated teacher’s workspace is absent');

    const outsiderMe = await helpers.api(ctx, 'GET', '/auth/me', undefined, outsider.token);
    assert.deepEqual(
      outsiderMe.body.workspaces.map((row: any) => row.id),
      [outsider.workspaceId],
      'the outsider sees only their own workspace'
    );
  });

  await t.test('a removed membership disappears from the session workspace list', async () => {
    const members = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/members`, undefined, owner.token);
    assert.equal(members.status, 200, JSON.stringify(members.body));
    const row = members.body.find((m: any) => m.userId === member.userId);
    assert.ok(row, 'the invited membership is listed');
    const removed = await helpers.api(
      ctx,
      'DELETE',
      `/workspaces/${owner.workspaceId}/members/${row.id}`,
      undefined,
      owner.token
    );
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, member.token);
    assert.deepEqual(
      me.body.workspaces.map((item: any) => item.id),
      [member.workspaceId],
      'a removed membership grants no workspace in the session payload'
    );
  });

  await t.test('an incomplete profile runs no workspace query and gets no workspace list', async () => {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('incomplete');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'معلم ناقص',
      email,
      password,
      workspaceName: 'Incomplete workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    // Activate the account and workspace without creating a teacher profile.
    await ctx.dataSource.query(`UPDATE users SET status = 'active', approved_at = now() WHERE id = $1`, [
      registered.body.user.id
    ]);
    await ctx.dataSource.query(`UPDATE workspaces SET status = 'active' WHERE id = $1`, [registered.body.workspace.id]);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));

    reads.reset();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken as string);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.profileComplete, false);
    assert.equal('workspaces' in me.body, false, 'no workspace list for an incomplete profile');
    assert.equal(reads.counts.workspaceFind, 0, 'no owned-workspace query');
    assert.equal(reads.counts.workspaceFindByIds, 0, 'no allowed-workspace query');
  });

  await t.test('a platform admin runs no workspace query and gets no workspace list', async () => {
    await ctx.dataSource.query(`UPDATE users SET is_platform_admin = true WHERE id = $1`, [owner.userId]);
    reads.reset();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, owner.token);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.role, 'super_admin');
    assert.equal('workspaces' in me.body, false, 'no workspace list for a super admin');
    assert.equal(reads.counts.workspaceFind, 0, 'no owned-workspace query');
    assert.equal(reads.counts.workspaceFindByIds, 0, 'no allowed-workspace query');
  });

  await t.test('a student runs no workspace query and keeps the student session shape', async () => {
    await helpers.resetAuthLimits(ctx);
    const room = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${outsider.workspaceId}/classes`,
      { name: 'کلاس دانش‌آموز' },
      outsider.token
    );
    assert.equal(room.status, 201, JSON.stringify(room.body));
    const nationalCode = helpers.uniqueNationalCode();
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${outsider.workspaceId}/students`,
      { fullName: 'دانش‌آموز', classId: room.body.id, nationalCode, password: 'Student123' },
      outsider.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));

    reads.reset();
    const me = await helpers.api(ctx, 'GET', '/auth/me', undefined, login.body.accessToken as string);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.kind, 'student');
    assert.equal('workspaces' in me.body, false, 'no workspace list for a student');
    // The student session already reads the workspace rows of its enrollments;
    // the bootstrap list adds neither the owned-workspace read nor a membership read.
    assert.equal(reads.counts.workspaceFind, 0, 'no owned-workspace query added for a student');
    assert.equal(reads.counts.membershipFind, 0, 'no membership query added for a student');
  });
});
