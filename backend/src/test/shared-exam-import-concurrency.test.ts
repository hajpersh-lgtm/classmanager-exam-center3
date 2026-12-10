import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Receiving a bank exam, under real concurrency.
 *
 * Proven here against real PostgreSQL: two imports of one entry fired at the
 * same moment produce one received copy and one provenance row, and both
 * requests report that same copy. The import path locks the entry before it
 * reads this workspace's copies — the row a publication locks too — so a double
 * click, a retry or two tabs serialise instead of each creating their own exam.
 */
// The identity fixtures encrypt and HMAC the national code, so the keys have to
// exist before the helpers load. CI supplies no deployment secrets.
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'shared-import-race-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'shared-import-race-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_import_race_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('shared exam import — two concurrent imports of one entry create one copy', async (t) => {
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

  async function teacher(name: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('import-race');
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
      workspaceId: registered.body.workspace.id as string
    };
  }

  const designer = await teacher('Import designer', 'نگار', 'موسوی');
  const receiver = await teacher('Import receiver', 'امیر', 'حسینی');

  const question = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/questions`,
    { type: 'mcq', text: 'حاصل ۴ + ۴ چند است؟', options: ['۷', '۸', '۹'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی' },
    designer.token
  );
  assert.equal(question.status, 201, JSON.stringify(question.body));

  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/exams`,
    {
      title: 'آزمون دریافت هم‌زمان',
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 20,
      questions: [{ questionId: question.body.id, points: 2 }]
    },
    designer.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));

  const published = await helpers.api(ctx, 'POST', `/workspaces/${designer.workspaceId}/shared-exams`, { examId: exam.body.id }, designer.token);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const entryId = published.body.id as string;

  const importOnce = () =>
    helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`, {}, receiver.token);

  const [first, second] = await Promise.all([importOnce(), importOnce()]);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(first.body.examId, second.body.examId, 'both requests report the same copy');
  assert.deepEqual(
    [first.body.alreadyImported, second.body.alreadyImported].sort(),
    [false, true],
    'exactly one request created the copy'
  );

  const copies = await ctx.dataSource.query(
    'SELECT count(*)::int AS count FROM exams WHERE workspace_id = $1 AND source_shared_exam_id = $2',
    [receiver.workspaceId, entryId]
  );
  assert.equal(Number(copies[0].count), 1, 'one bank entry, one received copy');
  const receipts = await ctx.dataSource.query(
    'SELECT count(*)::int AS count FROM shared_exam_imports WHERE workspace_id = $1 AND shared_exam_id = $2',
    [receiver.workspaceId, entryId]
  );
  assert.equal(Number(receipts[0].count), 1, 'one provenance row, not two');
});
