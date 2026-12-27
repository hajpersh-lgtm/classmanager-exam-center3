import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { MIGRATIONS } from '../database/migrations';

/**
 * Assignment windows — the migration, legacy rows and per-assignment rules.
 *
 * Proven here against real PostgreSQL:
 *  1. the additive migration adds `starts_at`, `duration_minutes` and `settings`
 *     to `exam_assignments`, reusing the existing `due_at` as the end time and
 *     adding no duplicate column;
 *  2. an assignment inserted the pre-migration way (workspace, exam, class only)
 *     still reads back: no start, no duration override, empty settings — so no
 *     historical assignment changes behaviour;
 *  3. the API stores and returns the assignment's own window, duration and
 *     navigation rules, and refuses a start that is not before the end;
 *  4. a student cannot start before the assignment's start time;
 *  5. once it opens, the attempt uses the assignment's duration and freezes the
 *     assignment's own shuffle/lock rules on its snapshot.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'assignment-windows-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'assignment-windows-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_windows_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

function redacted(url: string): string {
  return url.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
}

function describeError(error: any): string {
  const code = error && error.code ? String(error.code) + ': ' : '';
  return code + String((error && (error.message || error)) || 'unknown error');
}

test('assignment windows — migration, legacy rows and per-assignment rules', async (t) => {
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
      throw new Error(`cannot create the isolated test database ${DB_NAME} (${describeError(error)}).`);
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

  async function teacher() {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('windows');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Window Teacher',
      email,
      password,
      workspaceName: 'Window workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'آزاده', lastName: 'پنجره' });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  const owner = await teacher();
  const questionPath = `/workspaces/${owner.workspaceId}/questions`;

  /** One valid exam (two questions, exactly 20 points) to attach assignments to. */
  async function publishedExam(title: string) {
    const ids: string[] = [];
    for (const index of [1, 2]) {
      const question = await helpers.api(
        ctx,
        'POST',
        questionPath,
        { type: 'mcq', text: 'سؤال آزمون پنجره ' + index, options: ['۱', '۲'], correct: 0, points: 10, grade: 'ششم', subject: 'ریاضی' },
        owner.token
      );
      assert.equal(question.status, 201, JSON.stringify(question.body));
      ids.push(question.body.id);
    }
    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      { title, durationMinutes: 45, questions: ids.map((questionId) => ({ questionId, points: 10 })) },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return exam.body.id as string;
  }

  let examId = '';
  let classId = '';

  await t.test('the migration adds the window columns without duplicating due_at', async () => {
    const columns = await ctx.dataSource.query(
      `SELECT column_name, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'exam_assignments'`
    );
    const byName = new Map(columns.map((row: any) => [row.column_name, row]));
    assert.ok(byName.has('starts_at'), 'starts_at exists');
    assert.ok(byName.has('duration_minutes'), 'duration_minutes exists');
    assert.ok(byName.has('settings'), 'settings exists');
    assert.ok(byName.has('due_at'), 'the existing end time is reused');
    assert.equal(columns.filter((row: any) => row.column_name === 'due_at').length, 1, 'due_at is not duplicated');
    assert.equal((byName.get('starts_at') as any).is_nullable, 'YES');
    assert.equal((byName.get('duration_minutes') as any).is_nullable, 'YES');
    assert.equal((byName.get('settings') as any).is_nullable, 'NO');
    // Assignment-window migration remains registered even when later migrations exist.
    assert.ok(
      MIGRATIONS.some((migration: any) => migration.name === 'ExamAssignmentWindows1700000004900'),
      'the assignment-window migration is included in the full migration chain'
    );
  });

  await t.test('an assignment created the old way keeps its exact behaviour', async () => {
    examId = await publishedExam('آزمون پنجره');
    const classroom = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'کلاس پنجره' }, owner.token);
    assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
    classId = classroom.body.id;

    // Exactly the pre-migration insert: no start, no duration, no settings.
    const inserted = await ctx.dataSource.query(
      `INSERT INTO exam_assignments (workspace_id, exam_id, class_id)
       VALUES ($1, $2, $3) RETURNING *`,
      [owner.workspaceId, examId, classId]
    );
    assert.equal(inserted[0].starts_at, null);
    assert.equal(inserted[0].duration_minutes, null);
    assert.deepEqual(inserted[0].settings, {});

    const list = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/assignments`, undefined, owner.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const rows = Array.isArray(list.body) ? list.body : list.body.items;
    const row = rows.find((item: any) => item.id === inserted[0].id);
    assert.ok(row, 'the legacy assignment is listed');
    assert.equal(row.startsAt, null, 'no start time means open immediately');
    assert.equal(row.durationMinutes, 45, 'a missing override follows the exam duration');
    assert.equal(row.durationMinutesOverride, null);
    assert.deepEqual(row.settings, {}, 'an empty override inherits the exam');
  });

  await t.test('the API stores the assignment’s own window, duration and rules', async () => {
    const startsAt = new Date(Date.now() + 60 * 60 * 1000);
    const dueAt = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      {
        examId,
        classId,
        startsAt: startsAt.toISOString(),
        dueAt: dueAt.toISOString(),
        durationMinutes: 15,
        settings: { shuffleQuestions: true, allowPreviousQuestion: false }
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(new Date(created.body.startsAt).getTime(), startsAt.getTime());
    assert.equal(new Date(created.body.dueAt).getTime(), dueAt.getTime());
    assert.equal(created.body.durationMinutes, 15);
    assert.equal(created.body.durationMinutesOverride, 15);
    assert.deepEqual(created.body.settings, { shuffleQuestions: true, allowPreviousQuestion: false });

    const patched = await helpers.api(
      ctx,
      'PATCH',
      `/assignments/${created.body.id}`,
      { durationMinutes: 25, settings: { shuffleQuestions: false, allowPreviousQuestion: true } },
      owner.token
    );
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.durationMinutes, 25);
    assert.deepEqual(patched.body.settings, { shuffleQuestions: false, allowPreviousQuestion: true });

    const backwards = await helpers.api(
      ctx,
      'PATCH',
      `/assignments/${created.body.id}`,
      { startsAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString() },
      owner.token
    );
    assert.equal(backwards.status, 422, JSON.stringify(backwards.body));
    assert.match(String(backwards.body.error.message), /زمان شروع/);

    // Clean up the extra assignment so the student tests see only their own.
    await ctx.dataSource.query('DELETE FROM exam_assignments WHERE id = $1', [created.body.id]);
  });

  await t.test('a student cannot start before the window opens, and then gets the assignment’s own duration and rules', async () => {
    const nationalCode = helpers.fixtureNationalCode(880101);
    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: 'دانش‌آموز پنجره', classId, nationalCode, password: 'Student123' },
      owner.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));

    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      {
        examId,
        classId,
        startsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        durationMinutes: 15,
        settings: { shuffleQuestions: true, allowPreviousQuestion: false }
      },
      owner.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const studentToken = login.body.accessToken as string;

    const early = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(early.status, 409, JSON.stringify(early.body));
    assert.match(String(early.body.error.message), /زمان شروع/);

    const opened = await helpers.api(
      ctx,
      'PATCH',
      `/assignments/${assignment.body.id}`,
      { startsAt: new Date(Date.now() - 60 * 1000).toISOString() },
      owner.token
    );
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attempt = started.body.attempt;
    const minutes = (new Date(attempt.expiresAt).getTime() - new Date(attempt.startedAt).getTime()) / 60000;
    assert.ok(Math.abs(minutes - 15) < 0.1, 'the attempt expires after the assignment duration, not the exam’s 45');

    const stored = await ctx.dataSource.query('SELECT snapshot FROM exam_attempts WHERE id = $1', [attempt.id]);
    assert.equal(stored[0].snapshot.settings.shuffleQuestions, true, 'the assignment’s shuffle rule is frozen on the attempt');
    assert.equal(stored[0].snapshot.settings.allowPreviousQuestion, false, 'the assignment’s lock-back rule is frozen too');
    assert.deepEqual(
      (stored[0].snapshot.questions || []).map((row: any) => row.sourceOrder).sort(),
      [0, 1],
      'the teacher’s original order travels with the attempt'
    );
  });
});
