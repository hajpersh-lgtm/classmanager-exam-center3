import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The 20-point publish gate, on the real API and the real publish path.
 *
 * Proven here against real PostgreSQL:
 *  1. publishing an exam whose questions do not add up to exactly 20 is refused
 *     with a named issue, and the exam stays a draft with no snapshot;
 *  2. the score-plan route proposes question marks that reach 20 in whole
 *     quarters, and applying them makes the same exam publishable;
 *  3. a mark that is not a multiple of 0.25 is refused, even when the sum is 20;
 *  4. a valid published exam keeps its frozen total, and a refused publish never
 *     touches the published snapshot.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'score-gate-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'score-gate-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_scoregate_${process.pid}_${randomBytes(3).toString('hex')}_test`;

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

test('exam score gate — publish enforces exactly 20 points in whole quarters', async (t) => {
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
    const email = helpers.uniqueEmail('scoregate');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Score Teacher',
      email,
      password,
      workspaceName: 'Score workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'سارا', lastName: 'بارم' });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { token: login.body.accessToken as string, workspaceId: registered.body.workspace.id as string };
  }

  const owner = await teacher();
  const questionPath = `/workspaces/${owner.workspaceId}/questions`;

  async function question(text: string, points: number) {
    const created = await helpers.api(
      ctx,
      'POST',
      questionPath,
      { type: 'mcq', text, options: ['۱', '۲'], correct: 0, points, grade: 'ششم', subject: 'ریاضی' },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  let examId = '';
  const fourQuestions: string[] = [];

  await t.test('an exam below 20 is refused at publish and stays a draft', async () => {
    for (let index = 1; index <= 4; index += 1) fourQuestions.push(await question('سؤال بارم ' + index, 1));
    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      { title: 'آزمون چهار نمره‌ای', durationMinutes: 30, questions: fourQuestions.map((questionId) => ({ questionId, points: 1 })) },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    examId = exam.body.id;

    const refused = await helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, owner.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, 'VALIDATION_FAILED');
    assert.ok(
      (refused.body.error.details.issues || []).some((issue: any) => issue.code === 'TOTAL_MISMATCH'),
      'the refusal names the total mismatch'
    );
    const stored = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [examId]);
    assert.equal(stored[0].status, 'draft', 'the exam is not published');
    assert.equal(stored[0].published_snapshot, null, 'no snapshot was written');
  });

  await t.test('the score plan proposes a 20-point table in whole quarters', async () => {
    const plan = await helpers.api(ctx, 'POST', `/exams/${examId}/score-plan`, {}, owner.token);
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    assert.equal(plan.body.total, 4);
    assert.equal(plan.body.target, 20);
    assert.equal(plan.body.ok, true, JSON.stringify(plan.body));
    assert.equal(plan.body.changes.length, 4);
    const sum = plan.body.items.reduce((total: number, item: any) => total + item.points, 0);
    assert.ok(Math.abs(sum - 20) < 1e-9, 'the proposed marks add up to exactly 20');
    for (const item of plan.body.items) {
      assert.ok(Math.abs(item.points * 4 - Math.round(item.points * 4)) < 1e-9, 'every proposed mark is a quarter');
      assert.ok(item.points > 0);
    }
  });

  await t.test('applying the confirmed plan makes the same exam publishable', async () => {
    const plan = await helpers.api(ctx, 'POST', `/exams/${examId}/score-plan`, {}, owner.token);
    const applied = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${examId}`,
      { questions: plan.body.items.map((item: any) => ({ questionId: item.questionId, points: item.points })) },
      owner.token
    );
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    const published = await helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const stored = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [examId]);
    assert.equal(stored[0].status, 'published');
    assert.equal(Number(stored[0].published_snapshot.totalScore), 20);
  });

  await t.test('a mark that is not a quarter is refused even when the sum is 20', async () => {
    // The question bank itself stores quarter marks; the exam's own mark is what
    // the publish gate validates, so these links carry a non-quarter value.
    const odd = await question('سؤال بارم اعشاری', 10);
    const rest = await question('سؤال بارم مکمل', 10);
    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title: 'آزمون بارم اعشاری',
        questions: [
          { questionId: odd, points: 0.1 },
          { questionId: rest, points: 19.9 }
        ]
      },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const refused = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.ok(
      (refused.body.error.details.issues || []).some((issue: any) => issue.code === 'MARK_NOT_QUARTER'),
      'the refusal names the non-quarter mark'
    );
    const stored = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [exam.body.id]);
    assert.equal(stored[0].status, 'draft');
    assert.equal(stored[0].published_snapshot, null);
  });

  await t.test('a valid published exam keeps its frozen total and refuses a later change', async () => {
    const before = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [examId]);
    assert.equal(Number(before[0].published_snapshot.totalScore), 20);
    const edit = await helpers.api(ctx, 'PATCH', `/exams/${examId}`, { title: 'تغییر نام' }, owner.token);
    assert.equal(edit.status, 409, JSON.stringify(edit.body));
    const after = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [examId]);
    assert.deepEqual(after[0].published_snapshot, before[0].published_snapshot, 'the published snapshot is untouched');
  });
});
