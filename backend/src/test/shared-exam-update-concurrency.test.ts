import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The teacher's decision on a bank update, under real concurrency.
 *
 * Proven here against real PostgreSQL: two acceptances of one notice create one
 * successor copy and report the same exam, two rejections decide the notice
 * once, and an acceptance racing a rejection can never leave a contradictory
 * final state — no rejection on top of an accepted notice, no successor copy
 * for a rejected one, and never two copies for the same decision.
 */
// The identity fixtures encrypt and HMAC the national code, so the keys have to
// exist before the helpers load. CI supplies no deployment secrets.
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'shared-update-race-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'shared-update-race-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_update_race_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('shared exam update decisions — concurrent accept and decline stay consistent', async (t) => {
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

  type Teacher = { token: string; workspaceId: string; userId: string };

  async function teacher(name: string, firstName: string, lastName: string): Promise<Teacher> {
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
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName, lastName });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  /** Blocks until `count` statements are waiting on a row lock in this database. */
  async function waitForLockWaiters(count: number) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const rows = await admin.query(
        `SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = $1
            AND wait_event_type = 'Lock'
            AND query ILIKE '%shared_exam_updates%'`,
        [DB_NAME]
      );
      if (Number(rows.rows[0].count) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('the concurrent requests never reached the row lock');
  }

  const designer = await teacher('Designer', 'سارا', 'کریمی');
  const acceptRacer = await teacher('Accept racer', 'رضا', 'احمدی');
  const declineRacer = await teacher('Decline racer', 'مینا', 'رضایی');
  const lockedRacer = await teacher('Locked racer', 'کامران', 'نوری');
  const plainRacer = await teacher('Plain racer', 'بابک', 'صادقی');
  const receivers = [acceptRacer, declineRacer, lockedRacer, plainRacer];

  const question = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/questions`,
    { type: 'mcq', text: 'حاصل ۲ + ۲ چند است؟', options: ['۳', '۴', '۵'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی' },
    designer.token
  );
  assert.equal(question.status, 201, JSON.stringify(question.body));

  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/exams`,
    {
      title: 'آزمون هم‌زمانی',
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 20,
      questions: [{ questionId: question.body.id, points: 2 }]
    },
    designer.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  const examId = exam.body.id as string;

  const published = await helpers.api(ctx, 'POST', `/workspaces/${designer.workspaceId}/shared-exams`, { examId }, designer.token);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const entryId = published.body.id as string;
  assert.equal(published.body.version, 1);

  // Every receiving workspace holds version 1 before version 2 exists.
  for (const receiver of receivers) {
    const received = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`, {}, receiver.token);
    assert.equal(received.status, 201, JSON.stringify(received.body));
  }

  const second = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/questions`,
    { type: 'mcq', text: 'حاصل ۳ + ۳ چند است؟', options: ['۵', '۶', '۷'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی' },
    designer.token
  );
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const edited = await helpers.api(
    ctx,
    'PATCH',
    `/exams/${examId}`,
    {
      questions: [
        { questionId: question.body.id, points: 2 },
        { questionId: second.body.id, points: 2 }
      ]
    },
    designer.token
  );
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const versionTwo = await helpers.api(ctx, 'POST', `/workspaces/${designer.workspaceId}/shared-exams`, { examId }, designer.token);
  assert.equal(versionTwo.status, 201, JSON.stringify(versionTwo.body));
  assert.equal(versionTwo.body.version, 2);

  const notices = new Map<string, string>();
  for (const receiver of receivers) {
    const list = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-updates`, undefined, receiver.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const pending = list.body.items.find((item: any) => item.sharedExamId === entryId && item.status === 'pending');
    assert.ok(pending, 'each receiving workspace got its own notice');
    assert.equal(pending.toVersion, 2);
    notices.set(receiver.workspaceId, pending.id);
  }

  const accept = (owner: Teacher, id: string) =>
    helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/shared-updates/${id}/accept`, {}, owner.token);
  const decline = (owner: Teacher, id: string) =>
    helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/shared-updates/${id}/decline`, {}, owner.token);

  const noticeRow = async (id: string) => {
    const rows = await ctx.dataSource.query('SELECT status, successor_exam_id, decided_by FROM shared_exam_updates WHERE id = $1', [id]);
    return rows[0];
  };
  const copyCount = async (workspaceId: string) => {
    const rows = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM exams WHERE workspace_id = $1 AND source_shared_exam_id = $2',
      [workspaceId, entryId]
    );
    return Number(rows[0].count);
  };
  // A rejection is audited against the notice, an acceptance against the copy
  // it created but naming the notice, so both are matched here.
  const auditCount = async (action: string, noticeId: string) => {
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events
        WHERE action = $1 AND (entity_id = $2::text OR metadata->>'updateId' = $2::text)`,
      [action, noticeId]
    );
    return Number(rows[0].count);
  };

  await t.test('two simultaneous acceptances create one successor and report it to both', async () => {
    const id = notices.get(acceptRacer.workspaceId)!;
    const [a, b] = await Promise.all([accept(acceptRacer, id), accept(acceptRacer, id)]);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(a.body.examId, b.body.examId, 'a retried acceptance returns the same successor');

    const row = await noticeRow(id);
    assert.equal(row.status, 'accepted');
    assert.equal(row.successor_exam_id, a.body.examId);
    assert.equal(await copyCount(acceptRacer.workspaceId), 2, 'the received copy and exactly one successor');
    assert.equal(await auditCount('exam.shared_update_accepted', id), 1, 'the acceptance is recorded once');
  });

  await t.test('two simultaneous rejections decide the notice once and build no copy', async () => {
    const id = notices.get(declineRacer.workspaceId)!;
    const [a, b] = await Promise.all([decline(declineRacer, id), decline(declineRacer, id)]);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(a.body.status, 'declined');
    assert.equal(b.body.status, 'declined');

    const row = await noticeRow(id);
    assert.equal(row.status, 'declined');
    assert.equal(row.successor_exam_id, null);
    assert.equal(await copyCount(declineRacer.workspaceId), 1, 'a rejection creates no successor');
    assert.equal(await auditCount('exam.shared_update_declined', id), 1, 'the rejection is recorded once');
  });

  await t.test('a rejection arriving during an acceptance waits and then loses', async () => {
    const id = notices.get(lockedRacer.workspaceId)!;

    // A third connection holds the notice row, so both decisions below have to
    // queue behind it — the acceptance first, the rejection second.
    const holder = new Client({ connectionString: testUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM shared_exam_updates WHERE id = $1 FOR UPDATE', [id]);

      const accepting = accept(lockedRacer, id);
      await waitForLockWaiters(1);
      const declining = decline(lockedRacer, id);
      await waitForLockWaiters(2);
      await holder.query('COMMIT');

      const [accepted, declined] = await Promise.all([accepting, declining]);
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
      assert.equal(declined.status, 409, 'the rejection cannot overwrite the acceptance it raced');
    } finally {
      await holder.end();
    }

    const row = await noticeRow(id);
    assert.equal(row.status, 'accepted', 'the final status is the acceptance, not a mix of both');
    assert.ok(row.successor_exam_id, 'the accepted notice keeps its successor');
    assert.equal(await copyCount(lockedRacer.workspaceId), 2, 'exactly one successor was built');
    assert.equal(await auditCount('exam.shared_update_declined', id), 0, 'a rejected decision is never recorded for it');
  });

  await t.test('an unforced acceptance/rejection race still ends in one consistent decision', async () => {
    const id = notices.get(plainRacer.workspaceId)!;
    const [accepted, declined] = await Promise.all([accept(plainRacer, id), decline(plainRacer, id)]);
    const row = await noticeRow(id);

    if (row.status === 'accepted') {
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
      assert.equal(declined.status, 409, JSON.stringify(declined.body));
      assert.equal(row.successor_exam_id, accepted.body.examId);
      assert.equal(await copyCount(plainRacer.workspaceId), 2);
      assert.equal(await auditCount('exam.shared_update_declined', id), 0);
    } else {
      assert.equal(row.status, 'declined');
      assert.equal(declined.status, 201, JSON.stringify(declined.body));
      assert.equal(accepted.status, 409, JSON.stringify(accepted.body));
      assert.equal(row.successor_exam_id, null, 'a rejected notice never points at a copy');
      assert.equal(await copyCount(plainRacer.workspaceId), 1, 'a rejected notice builds no copy');
      assert.equal(await auditCount('exam.shared_update_accepted', id), 0);
    }

    // Whichever way it went, the notice stays decided: no later flip.
    const again = await accept(plainRacer, id);
    assert.equal(again.status, row.status === 'accepted' ? 201 : 409);
    const finalRow = await noticeRow(id);
    assert.equal(finalRow.status, row.status, 'the decision is definitive');
  });
});
