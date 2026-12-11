import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Super Admin — shared exam, game and question-bank administration.
 *
 * Proven end to end against real PostgreSQL on its own throwaway database:
 *
 *  - the permission matrix on every new route (anonymous 401, teacher 403,
 *    forged role headers 403);
 *  - the global directories with real filters, sorting and pagination;
 *  - the detail views (owner, versions, recipients, usage, history);
 *  - scoped re-authentication: missing, invalid, expired and wrong-scope tokens
 *    rejected, a valid confirmation accepted;
 *  - the mandatory written reason for destructive decisions and its audit row;
 *  - moderation never deletes or rewrites a snapshot, a version, a recipient,
 *    an import, a game assignment or a question payload;
 *  - a blocked publisher cannot re-publish over a decision;
 *  - the secure preview authorization;
 *  - a failed moderation leaves no partial write;
 *  - the moderation migration is reversible.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'content-admin-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'content-admin-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'content-admin-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_content_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('super-admin shared content administration', async (t) => {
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

  const state = { token: '', adminId: '', password: 'ContentAdmin123!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر محتوا', email: helpers.uniqueEmail('content-admin'), password: 'BootstrapSecret12345!' },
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
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: created.body.user.email, password: state.password });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.token = fresh.body.accessToken;
  }

  type Owner = { token: string; workspaceId: string; userId: string };

  async function teacher(name: string, firstName: string, lastName: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('content-teacher');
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
    return { token: login.body.accessToken, workspaceId: registered.body.workspace.id, userId: registered.body.user.id };
  }

  async function adminApi(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
    return helpers.api(ctx, method, path, body, state.token, extraHeaders);
  }

  async function grant(scope: string): Promise<string> {
    const granted = await adminApi('POST', '/admin/reauth', { password: state.password, scope });
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    return granted.body.token as string;
  }

  function moderate(path: string, action: string, reason: string | undefined, token: string | undefined) {
    return adminApi('POST', path, reason === undefined ? { action } : { action, reason }, token ? { 'x-admin-reauth': token } : undefined);
  }

  await bootstrapAdmin();
  const designer = await teacher('Designer', 'سارا', 'کریمی');
  const receiver = await teacher('Receiver', 'رضا', 'احمدی');

  // ---------------------------------------------------------------- fixtures

  async function createQuestion(owner: Owner, text: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text, options: ['۳', '۴'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی', chapter: 'عدد', topic: 'جمع' },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  const question = await createQuestion(designer, 'حاصل ۲ + ۲ چند است؟');
  const privateQuestion = await createQuestion(designer, 'سؤال شخصی معلم');
  const shared = await helpers.api(ctx, 'POST', `/questions/${question.id}/publish`, {}, designer.token);
  assert.equal(shared.status, 201, JSON.stringify(shared.body));
  assert.equal(shared.body.visibility, 'shared');

  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/exams`,
    {
      title: 'آزمون ریاضی پایه ششم',
      description: 'آزمون آزمایشی',
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 25,
      questions: [{ questionId: question.id, points: 2 }]
    },
    designer.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  const entry = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/shared-exams`,
    { examId: exam.body.id, field: 'ریاضی و فیزیک', chapter: 'عدد و رقم', topic: 'جمع', difficulty: 'متوسط', description: 'آزمون کوتاه جمع' },
    designer.token
  );
  assert.equal(entry.status, 201, JSON.stringify(entry.body));
  const sharedExamId = entry.body.id as string;

  const game = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/games`,
    {
      type: 'mcq',
      title: 'بازی جمع اعداد',
      description: 'تمرین جمع',
      grade: 'ششم',
      subject: 'ریاضی',
      topic: 'جمع',
      difficulty: 'آسان',
      content: { stages: [{ prompt: 'حاصل ۲ + ۲ چند است؟', options: ['۳', '۴'], correctIndex: 1, points: 2 }] }
    },
    designer.token
  );
  assert.equal(game.status, 201, JSON.stringify(game.body));
  const gameId = game.body.id as string;
  const publishedGame = await helpers.api(ctx, 'POST', `/games/${gameId}/publish`, {}, designer.token);
  assert.equal(publishedGame.status, 200, JSON.stringify(publishedGame.body));
  const sharedGame = await helpers.api(ctx, 'POST', `/games/${gameId}/share`, { shared: true }, designer.token);
  assert.equal(sharedGame.status, 200, JSON.stringify(sharedGame.body));

  const classroom = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/classes`,
    { name: 'کلاس الف', grade: 'ششم' },
    designer.token
  );
  assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
  const assignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/game-assignments`,
    { gameId, classIds: [classroom.body.id], maxAttempts: 1 },
    designer.token
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

  // A received copy creates a real distribution record the moderation must keep.
  const imported = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/shared-exams/${sharedExamId}/import`,
    {},
    receiver.token
  );
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  const copyExamId = imported.body.examId as string;

  const baseline = await ctx.dataSource.query(`
    SELECT
      (SELECT COUNT(*)::int FROM shared_exams) AS shared_exams,
      (SELECT COUNT(*)::int FROM shared_exam_versions) AS shared_exam_versions,
      (SELECT COUNT(*)::int FROM shared_exam_imports) AS shared_exam_imports,
      (SELECT COUNT(*)::int FROM games) AS games,
      (SELECT COUNT(*)::int FROM game_assignments) AS game_assignments,
      (SELECT COUNT(*)::int FROM questions) AS questions,
      (SELECT COUNT(*)::int FROM exam_questions) AS exam_questions
  `);

  const versionSnapshot = await ctx.dataSource.query(
    `SELECT snapshot::text AS snapshot FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version DESC LIMIT 1`,
    [sharedExamId]
  );
  const entrySnapshot = await ctx.dataSource.query(`SELECT snapshot::text AS snapshot FROM shared_exams WHERE id = $1`, [sharedExamId]);
  const questionPayload = await ctx.dataSource.query(`SELECT payload::text AS payload FROM questions WHERE id = $1`, [question.id]);

  // ------------------------------------------------------------ access control

  await t.test('anonymous requests are rejected on every new route', async () => {
    for (const [method, route] of [
      ['GET', '/admin/shared-exams'],
      ['GET', `/admin/shared-exams/${sharedExamId}`],
      ['POST', `/admin/shared-exams/${sharedExamId}/moderate`],
      ['GET', '/admin/games'],
      ['GET', `/admin/games/${gameId}`],
      ['GET', `/admin/games/${gameId}/preview`],
      ['POST', `/admin/games/${gameId}/moderate`],
      ['GET', '/admin/question-bank'],
      ['GET', `/admin/question-bank/${question.id}`],
      ['GET', `/admin/question-bank/${question.id}/history`],
      ['GET', `/admin/question-bank/${question.id}/duplicates`],
      ['POST', `/admin/question-bank/${question.id}/moderate`]
    ] as const) {
      const result = await helpers.api(ctx, method, route, method === 'POST' ? { action: 'revoke', reason: 'x' } : undefined);
      assert.equal(result.status, 401, `${method} ${route} -> ${result.status}`);
    }
  });

  await t.test('a teacher and forged role headers are rejected', async () => {
    const forged = {
      'x-role': 'super_admin',
      'x-user-role': 'super_admin',
      'x-platform-admin': 'true',
      'x-admin-permissions': 'admin.content.manage',
      'x-user-id': state.adminId,
      'x-admin-reauth': 'a'.repeat(64)
    };
    for (const route of ['/admin/shared-exams', '/admin/games', '/admin/question-bank']) {
      const result = await helpers.api(ctx, 'GET', route, undefined, designer.token, forged);
      assert.equal(result.status, 403, `${route} -> ${result.status}`);
    }
    const write = await helpers.api(
      ctx,
      'POST',
      `/admin/shared-exams/${sharedExamId}/moderate`,
      { action: 'revoke', reason: 'تلاش جعلی' },
      designer.token,
      forged
    );
    assert.equal(write.status, 403);
    const anon = await helpers.api(ctx, 'GET', '/admin/games', undefined, undefined, forged);
    assert.equal(anon.status, 401);
  });

  // ---------------------------------------------------------------- directories

  await t.test('the shared exam directory and detail show real data', async () => {
    const list = await adminApi('GET', `/admin/shared-exams?q=${encodeURIComponent('ریاضی')}&status=published&sort=title&order=asc&page=1&pageSize=10`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.total, 1);
    const row = list.body.items[0];
    assert.equal(row.id, sharedExamId);
    assert.equal(row.owner.name, 'سارا کریمی');
    assert.equal(row.workspace.name, 'Designer workspace');
    assert.ok(row.importCount >= 1, 'the real import count is shown');
    assert.equal(typeof list.body.totalPages, 'number');

    const detail = await adminApi('GET', `/admin/shared-exams/${sharedExamId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.versions.length, 1);
    assert.equal(detail.body.recipients.length, 1);
    assert.equal(detail.body.recipientCount, 1);
    assert.equal(detail.body.usage.copies, 1);
    assert.equal(detail.body.preview.questions.length, 1);
    assert.equal(detail.body.owner.name, 'سارا کریمی');
  });

  await t.test('the game directory, detail and secure preview are real', async () => {
    const list = await adminApi('GET', `/admin/games?visibility=shared&format=native&sort=title&order=asc&page=1&pageSize=10`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.items.find((item: any) => item.id === gameId);
    assert.ok(row, 'the published shared game is listed');
    assert.equal(row.usage.assignments, 1);
    assert.equal(row.owner.name, 'سارا کریمی');

    const detail = await adminApi('GET', `/admin/games/${gameId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.package, null, 'a native game has no package');
    assert.equal(detail.body.assignments.length, 1);
    assert.equal(detail.body.versions.length, 1);
    assert.equal(detail.body.usage.assignments, 1);

    const preview = await adminApi('GET', `/admin/games/${gameId}/preview`);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.format, 'native');
    assert.equal(preview.body.content.stages.length, 1);
    assert.equal(preview.body.token, undefined, 'a native preview issues no package token');

    const teacherPreview = await helpers.api(ctx, 'GET', `/admin/games/${gameId}/preview`, undefined, receiver.token);
    assert.equal(teacherPreview.status, 403, 'the admin preview is not a teacher route');
    const bogusToken = await helpers.api(ctx, 'GET', `/game-content/${'b'.repeat(32)}/index.html`, undefined, receiver.token);
    assert.ok([404, 403].includes(bogusToken.status), `a forged content token is refused (${bogusToken.status})`);
  });

  await t.test('the question directory separates official and private content', async () => {
    const official = await adminApi('GET', `/admin/question-bank?scope=official&q=${encodeURIComponent('۲ + ۲')}`);
    assert.equal(official.status, 200, JSON.stringify(official.body));
    assert.equal(official.body.items.length, 1);
    assert.equal(official.body.items[0].id, question.id);
    assert.equal(official.body.items[0].scope, 'official');
    assert.equal(official.body.items[0].owner.teacher.name, 'سارا کریمی');

    const privateOnly = await adminApi('GET', '/admin/question-bank?scope=private');
    assert.equal(privateOnly.status, 200);
    assert.ok(privateOnly.body.items.some((item: any) => item.id === privateQuestion.id));
    assert.equal(privateOnly.body.items.some((item: any) => item.id === question.id), false);

    const detail = await adminApi('GET', `/admin/question-bank/${question.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.payload.text, 'حاصل ۲ + ۲ چند است؟');
    assert.equal(detail.body.usedInExams, 1);
    assert.ok(detail.body.history.length >= 1, 'the real audit history is shown');
    assert.ok(Array.isArray(detail.body.duplicates));

    const history = await adminApi('GET', `/admin/question-bank/${question.id}/history`);
    assert.equal(history.status, 200);
    assert.ok(history.body.items.length >= 1);
    assert.ok(history.body.items.some((event: any) => event.action === 'question.published'));

    const duplicates = await adminApi('GET', `/admin/question-bank/${question.id}/duplicates`);
    assert.equal(duplicates.status, 200);
    assert.ok(Array.isArray(duplicates.body.items));
  });

  // ------------------------------------------------------------- reauth proof

  await t.test('a missing, invalid, expired or wrong-scope confirmation is rejected', async () => {
    const missing = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'revoke', 'دلیل معتبر', undefined);
    assert.equal(missing.status, 403);
    assert.equal(missing.body.error.code, 'REAUTH_REQUIRED');

    const invalid = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'revoke', 'دلیل معتبر', 'a'.repeat(64));
    assert.equal(invalid.status, 403);
    assert.equal(invalid.body.error.code, 'REAUTH_REQUIRED');

    const gameToken = await grant('game.moderate');
    const wrongScope = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'revoke', 'دلیل معتبر', gameToken);
    assert.equal(wrongScope.status, 403);
    assert.equal(wrongScope.body.error.code, 'REAUTH_REQUIRED');

    const examToken = await grant('exam.moderate');
    await ctx.dataSource.query(
      `UPDATE admin_reauth_grants SET expires_at = now() - interval '1 minute'
        WHERE user_id = $1 AND scope = 'exam.moderate' AND revoked_at IS NULL`,
      [state.adminId]
    );
    const expired = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'revoke', 'دلیل معتبر', examToken);
    assert.equal(expired.status, 403);
    assert.equal(expired.body.error.code, 'REAUTH_REQUIRED');

    const unchanged = await ctx.dataSource.query(`SELECT status, moderation_status FROM shared_exams WHERE id = $1`, [sharedExamId]);
    assert.equal(unchanged[0].status, 'published');
    assert.equal(unchanged[0].moderation_status, '');
  });

  // --------------------------------------------------------------- exam review

  await t.test('the shared exam revocation needs a reason, is audited and keeps history', async () => {
    const token = await grant('exam.moderate');
    const missingReason = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'revoke', undefined, token);
    assert.equal(missingReason.status, 422, JSON.stringify(missingReason.body));
    assert.equal(missingReason.body.error.code, 'VALIDATION_FAILED');

    const revoked = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'revoke', 'محتوای نامناسب', token);
    assert.equal(revoked.status, 201, JSON.stringify(revoked.body));
    assert.equal(revoked.body.status, 'withdrawn');
    assert.equal(revoked.body.moderationStatus, 'revoked');
    assert.equal(revoked.body.moderationReason, 'محتوای نامناسب');

    const audit = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'admin.shared_exam.revoked' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [sharedExamId]
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.reason, 'محتوای نامناسب');

    const bank = await helpers.api(ctx, 'GET', '/shared-exams', undefined, receiver.token);
    assert.equal(bank.status, 200);
    assert.equal(bank.body.items.some((item: any) => item.id === sharedExamId), false, 'a revoked exam leaves the public bank');

    const afterVersion = await ctx.dataSource.query(
      `SELECT snapshot::text AS snapshot FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version DESC LIMIT 1`,
      [sharedExamId]
    );
    const afterEntry = await ctx.dataSource.query(`SELECT snapshot::text AS snapshot FROM shared_exams WHERE id = $1`, [sharedExamId]);
    assert.equal(afterVersion[0].snapshot, versionSnapshot[0].snapshot, 'the published version is never rewritten');
    assert.equal(afterEntry[0].snapshot, entrySnapshot[0].snapshot, 'the entry snapshot is never rewritten');

    const imports = await ctx.dataSource.query(`SELECT COUNT(*)::int AS count FROM shared_exam_imports WHERE shared_exam_id = $1`, [sharedExamId]);
    assert.equal(imports[0].count, 1, 'the distribution receipt is kept');
    const copy = await ctx.dataSource.query(`SELECT id, status FROM exams WHERE id = $1`, [copyExamId]);
    assert.equal(copy.length, 1, 'the received copy is never deleted');

    const republish = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/shared-exams`,
      { examId: exam.body.id },
      designer.token
    );
    assert.equal(republish.status, 409, 'a blocked publisher cannot re-publish over the decision');
  });

  await t.test('the shared exam can be restored and a failed restore changes nothing', async () => {
    const token = await grant('exam.moderate');
    const restored = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'restore', '', token);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.status, 'published');
    assert.equal(restored.body.moderationStatus, 'approved');

    const bank = await helpers.api(ctx, 'GET', '/shared-exams', undefined, receiver.token);
    assert.ok(bank.body.items.some((item: any) => item.id === sharedExamId), 'a restored exam returns to the public bank');

    const before = await ctx.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM audit_events WHERE action = 'admin.shared_exam.restored' AND entity_id = $1`,
      [sharedExamId]
    );
    const again = await moderate(`/admin/shared-exams/${sharedExamId}/moderate`, 'restore', '', token);
    assert.equal(again.status, 409, 'a non-blocked exam cannot be restored twice');
    const after = await ctx.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM audit_events WHERE action = 'admin.shared_exam.restored' AND entity_id = $1`,
      [sharedExamId]
    );
    assert.equal(after[0].count, before[0].count, 'a failed decision writes no audit row');

    const missing = await moderate(
      '/admin/shared-exams/00000000-0000-4000-8000-000000000000/moderate',
      'revoke',
      'دلیل معتبر',
      token
    );
    assert.equal(missing.status, 404);
  });

  // --------------------------------------------------------------- game review

  await t.test('the game review workflow needs reasons and keeps assignments', async () => {
    const token = await grant('game.moderate');
    const noReason = await moderate(`/admin/games/${gameId}/moderate`, 'suspend', undefined, token);
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));

    const suspended = await moderate(`/admin/games/${gameId}/moderate`, 'suspend', 'تخلف محتوایی', token);
    assert.equal(suspended.status, 201, JSON.stringify(suspended.body));
    assert.equal(suspended.body.moderationStatus, 'suspended');
    assert.equal(suspended.body.moderationReason, 'تخلف محتوایی');

    const bank = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/games?scope=shared`, undefined, receiver.token);
    assert.equal(bank.status, 200);
    assert.equal(bank.body.some((item: any) => item.id === gameId), false, 'a suspended game leaves the public bank');
    const preview = await helpers.api(ctx, 'GET', `/games/shared/${gameId}/preview`, undefined, receiver.token);
    assert.equal(preview.status, 404, 'a suspended game is no longer previewable by a teacher');

    const republish = await helpers.api(ctx, 'POST', `/games/${gameId}/publish`, {}, designer.token);
    assert.equal(republish.status, 409, 'a blocked publisher cannot re-publish');
    const reshare = await helpers.api(ctx, 'POST', `/games/${gameId}/share`, { shared: true }, designer.token);
    assert.equal(reshare.status, 409, 'a blocked publisher cannot re-share');

    const audit = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'admin.game.suspend' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [gameId]
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.reason, 'تخلف محتوایی');

    const assignments = await ctx.dataSource.query(`SELECT COUNT(*)::int AS count FROM game_assignments WHERE game_id = $1`, [gameId]);
    assert.equal(assignments[0].count, 1, 'the assignment is preserved');

    const reenableToken = await grant('game.moderate');
    const reenabled = await moderate(`/admin/games/${gameId}/moderate`, 'reenable', '', reenableToken);
    assert.equal(reenabled.status, 201, JSON.stringify(reenabled.body));
    assert.equal(reenabled.body.moderationStatus, 'approved');

    const rejectToken = await grant('game.moderate');
    const rejected = await moderate(`/admin/games/${gameId}/moderate`, 'reject', 'کیفیت پایین', rejectToken);
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));
    assert.equal(rejected.body.moderationStatus, 'rejected');

    const approveToken = await grant('game.moderate');
    const approved = await moderate(`/admin/games/${gameId}/moderate`, 'approve', '', approveToken);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.moderationStatus, 'approved');

    const again = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/games?scope=shared`, undefined, receiver.token);
    assert.ok(again.body.some((item: any) => item.id === gameId), 'an approved game returns to the public bank');
  });

  // ----------------------------------------------------------- question review

  await t.test('the question bank never promotes private content and audits every write', async () => {
    const token = await grant('question.moderate');
    const promote = await moderate(`/admin/question-bank/${privateQuestion.id}/moderate`, 'approve', '', token);
    assert.equal(promote.status, 409, 'a private question is never promoted to the official bank');

    const noReason = await moderate(`/admin/question-bank/${question.id}/moderate`, 'reject', undefined, token);
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));

    const rejected = await moderate(`/admin/question-bank/${question.id}/moderate`, 'reject', 'کیفیت پایین', token);
    assert.equal(rejected.status, 201, JSON.stringify(rejected.body));
    assert.equal(rejected.body.publishStatus, 'rejected');
    assert.equal(rejected.body.visibility, 'shared', 'rejecting never changes ownership');
    assert.equal(rejected.body.moderationNote, 'کیفیت پایین');

    const publicBank = await helpers.api(ctx, 'GET', '/questions/shared', undefined, receiver.token);
    assert.equal(publicBank.status, 200);
    assert.equal(publicBank.body.some((item: any) => item.id === question.id), false, 'a rejected question leaves the official bank');

    const audit = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'admin.question_bank.reject' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [question.id]
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.reason, 'کیفیت پایین');

    const restoreToken = await grant('question.moderate');
    const restored = await moderate(`/admin/question-bank/${question.id}/moderate`, 'restore', '', restoreToken);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.publishStatus, 'published');

    const revokeToken = await grant('question.moderate');
    const revoked = await moderate(`/admin/question-bank/${question.id}/moderate`, 'revoke', 'لغو اشتراک', revokeToken);
    assert.equal(revoked.status, 201, JSON.stringify(revoked.body));
    assert.equal(revoked.body.visibility, 'private');
    assert.equal(revoked.body.publishStatus, 'private');

    const payload = await ctx.dataSource.query(`SELECT payload::text AS payload, status FROM questions WHERE id = $1`, [question.id]);
    assert.equal(payload[0].payload, questionPayload[0].payload, 'the question payload is never rewritten');
    assert.equal(payload[0].status, 'active', 'the question is never deleted or archived by a withdrawal');
    const links = await ctx.dataSource.query(`SELECT COUNT(*)::int AS count FROM exam_questions WHERE question_id = $1`, [question.id]);
    assert.equal(links[0].count, 1, 'the exam link is preserved');
  });

  // -------------------------------------------------------------- integrity

  await t.test('moderation never deletes an educational record', async () => {
    const after = await ctx.dataSource.query(`
      SELECT
        (SELECT COUNT(*)::int FROM shared_exams) AS shared_exams,
        (SELECT COUNT(*)::int FROM shared_exam_versions) AS shared_exam_versions,
        (SELECT COUNT(*)::int FROM shared_exam_imports) AS shared_exam_imports,
        (SELECT COUNT(*)::int FROM games) AS games,
        (SELECT COUNT(*)::int FROM game_assignments) AS game_assignments,
        (SELECT COUNT(*)::int FROM questions) AS questions,
        (SELECT COUNT(*)::int FROM exam_questions) AS exam_questions
    `);
    assert.deepEqual(after[0], baseline[0]);
  });

  await t.test('the moderation migration refuses destructive rollback with decisions and is reversible when empty', async () => {
    const present = () =>
      ctx.dataSource.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_name IN ('shared_exams', 'games') AND column_name = 'moderation_status'`
      );
    assert.equal((await present()).length, 2);

    // Real moderation decisions must survive a rollback attempt unchanged.
    const before = await ctx.dataSource.query(
      `SELECT 'shared_exams' AS source, id, moderation_status, moderation_reason, moderated_by, moderated_at
         FROM shared_exams WHERE moderation_status <> '' OR moderation_reason <> '' OR moderated_by IS NOT NULL OR moderated_at IS NOT NULL
       UNION ALL
       SELECT 'games' AS source, id, moderation_status, moderation_reason, moderated_by, moderated_at
         FROM games WHERE moderation_status <> '' OR moderation_reason <> '' OR moderated_by IS NOT NULL OR moderated_at IS NOT NULL
       ORDER BY source, id`
    );
    assert.ok(before.length > 0, 'fixtures must contain moderation decisions');
    // Step past every migration newer than ContentModeration so the refusal
    // below exercises this migration's own down(), not a newer one.
    await helpers.undoMigrationsNewerThan(ctx.dataSource, 'ContentModeration1700000002700');
    await assert.rejects(
      () => ctx.dataSource.undoLastMigration({ transaction: 'each' }),
      /Refusing to roll back ContentModeration: moderation decisions exist/,
      'down must refuse to erase current moderation decisions'
    );
    assert.equal((await present()).length, 2, 'a refused rollback leaves the schema intact');
    const after = await ctx.dataSource.query(
      `SELECT 'shared_exams' AS source, id, moderation_status, moderation_reason, moderated_by, moderated_at
         FROM shared_exams WHERE moderation_status <> '' OR moderation_reason <> '' OR moderated_by IS NOT NULL OR moderated_at IS NOT NULL
       UNION ALL
       SELECT 'games' AS source, id, moderation_status, moderation_reason, moderated_by, moderated_at
         FROM games WHERE moderation_status <> '' OR moderation_reason <> '' OR moderated_by IS NOT NULL OR moderated_at IS NOT NULL
       ORDER BY source, id`
    );
    assert.deepEqual(after, before, 'a refused rollback preserves every moderation decision');

    // Isolate the destructive round-trip to this throwaway test database only.
    await ctx.dataSource.query(`UPDATE shared_exams SET moderation_status = '', moderation_reason = '', moderated_by = NULL, moderated_at = NULL`);
    await ctx.dataSource.query(`UPDATE games SET moderation_status = '', moderation_reason = '', moderated_by = NULL, moderated_at = NULL`);
    await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    assert.equal((await present()).length, 0, 'down removes exactly the added columns when no decision exists');
    await ctx.dataSource.runMigrations({ transaction: 'each' });
    assert.equal((await present()).length, 2, 'up restores them');
  });

  // ------------------------------------------------------ content duplicates

  await t.test('duplicate scan and dismiss need scoped re-authentication and are audited', async () => {
    const countAudit = async (action: string) =>
      Number(
        (
          await ctx.dataSource.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = $1`, [action])
        )[0].n
      );

    // Publishing an exact copy of an already shared question records a real
    // finding, so the dismiss below acts on content the product produced.
    const duplicateText = `حاصل ۷ + ۵ چند است؟ ${Date.now()}`;
    const original = await createQuestion(designer, duplicateText);
    const firstPublish = await helpers.api(ctx, 'POST', `/questions/${original.id}/publish`, {}, designer.token);
    assert.equal(firstPublish.status, 201, JSON.stringify(firstPublish.body));
    const copy = await createQuestion(receiver, duplicateText);
    const published = await helpers.api(ctx, 'POST', `/questions/${copy.id}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.ok(published.body.duplicate, 'the copy is reported as a duplicate at publication');
    const findings = await ctx.dataSource.query(
      `SELECT id, kind, status FROM content_duplicates ORDER BY detected_at DESC`
    );
    assert.ok(findings.length >= 1, 'publishing an exact duplicate records a finding');
    const findingId = findings[0].id as string;

    // The route is behind the content permission, not only behind a session.
    const teacherList = await helpers.api(ctx, 'GET', '/admin/content-duplicates', undefined, designer.token);
    assert.equal(teacherList.status, 403, 'a teacher cannot read the duplicate findings');

    const scannedBefore = await countAudit('admin.content_duplicates.scanned');
    const scanNoReauth = await adminApi('POST', '/admin/content-duplicates/scan', {});
    assert.equal(scanNoReauth.status, 403, JSON.stringify(scanNoReauth.body));
    assert.equal(scanNoReauth.body.error.code, 'REAUTH_REQUIRED');
    assert.equal(
      await countAudit('admin.content_duplicates.scanned'),
      scannedBefore,
      'a refused scan writes no audit row'
    );

    // A confirmation issued for another operation does not unlock the scan.
    const otherScope = await grant('exam.moderate');
    const scanWrongScope = await adminApi('POST', '/admin/content-duplicates/scan', {}, { 'x-admin-reauth': otherScope });
    assert.equal(scanWrongScope.status, 403, 'a confirmation for another operation is refused');

    const questionGrant = await grant('question.moderate');
    const scanned = await adminApi('POST', '/admin/content-duplicates/scan', {}, { 'x-admin-reauth': questionGrant });
    assert.equal(scanned.status, 201, JSON.stringify(scanned.body));
    assert.equal(typeof scanned.body.withdrawn, 'number');
    assert.equal(await countAudit('admin.content_duplicates.scanned'), scannedBefore + 1);

    // Dismissing a finding changes only its review status.
    const dismissNoReauth = await adminApi('POST', `/admin/content-duplicates/${findingId}/dismiss`, {});
    assert.equal(dismissNoReauth.status, 403, JSON.stringify(dismissNoReauth.body));
    assert.equal(dismissNoReauth.body.error.code, 'REAUTH_REQUIRED');
    assert.equal(await countAudit('admin.content_duplicates.dismissed'), 0);

    const dismissed = await adminApi(
      'POST',
      `/admin/content-duplicates/${findingId}/dismiss`,
      {},
      { 'x-admin-reauth': questionGrant }
    );
    assert.equal(dismissed.status, 201, JSON.stringify(dismissed.body));
    assert.equal(dismissed.body.status, 'dismissed');
    assert.equal(await countAudit('admin.content_duplicates.dismissed'), 1);
    const stored = await ctx.dataSource.query(`SELECT status FROM content_duplicates WHERE id = $1`, [findingId]);
    assert.equal(stored[0].status, 'dismissed', 'the decision is persisted');
  });
});
