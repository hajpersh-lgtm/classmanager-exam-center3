import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The shared game bank and content duplicate detection, end to end against
 * real PostgreSQL on its own throwaway database.
 *
 * Proven here: a published game enters the bank with its designer's name, a
 * colleague previews and receives an independent copy, editing the copy never
 * changes the original (and the other way round), a new version notifies the
 * receiver and is applied only on their acceptance, earlier assignments keep
 * their frozen snapshot, and an exact duplicate leaves the public bank on its
 * own while a similar one is only reported.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'shared-games-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'shared-games-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_games_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('shared game bank — publish, preview, receive, version and duplicates', async (t) => {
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

  async function teacher(name: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('game-bank');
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

  type Owner = { token: string; workspaceId: string; userId: string };

  async function createGame(owner: Owner, title: string, prompt: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/games`,
      {
        type: 'mcq',
        title,
        description: 'تمرین جمع',
        grade: 'ششم',
        subject: 'ریاضی',
        topic: 'جمع',
        difficulty: 'آسان',
        content: { stages: [{ prompt, options: ['۳', '۴'], correctIndex: 1, points: 2 }] }
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  const designer = await teacher('Designer', 'سارا', 'کریمی');
  const receiver = await teacher('Receiver', 'مریم', 'رضایی');

  const original = await createGame(designer, 'بازی جمع اعداد', 'حاصل ۲ + ۲ چند است؟');
  const published = await helpers.api(ctx, 'POST', `/games/${original.id}/publish`, {}, designer.token);
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.status, 'published');
  assert.equal(published.body.currentVersion, 1, 'publishing freezes version 1');

  const shared = await helpers.api(ctx, 'POST', `/games/${original.id}/share`, { shared: true }, designer.token);
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.equal(shared.body.isShared, true);
  assert.equal(shared.body.duplicate, null);

  // ------------------------------------------------------------ the bank
  const bank = await helpers.api(
    ctx,
    'GET',
    `/workspaces/${receiver.workspaceId}/games?scope=shared&search=${encodeURIComponent('جمع')}`,
    undefined,
    receiver.token
  );
  assert.equal(bank.status, 200, JSON.stringify(bank.body));
  const listed = bank.body.find((row: any) => row.id === original.id);
  assert.ok(listed, 'the shared bank lists the published game');
  assert.equal(listed.designerName, 'سارا کریمی', 'the bank shows the designer display name');
  assert.equal(listed.workspaceId, designer.workspaceId, 'the listing carries no owner account data');

  const preview = await helpers.api(ctx, 'GET', `/games/shared/${original.id}/preview`, undefined, receiver.token);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.designer.name, 'سارا کریمی');
  assert.equal(preview.body.content.stages[0].prompt, 'حاصل ۲ + ۲ چند است؟');
  assert.equal(preview.body.currentVersion, 1);

  // ------------------------------------------------------------- receiving
  const imported = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/games/from-shared/${original.id}`,
    {},
    receiver.token
  );
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.originGameId, original.id);
  assert.equal(imported.body.originDesignerName, 'سارا کریمی');
  assert.equal(imported.body.originVersion, 1);
  assert.equal(imported.body.status, 'draft', 'a received copy starts as the receiver’s own draft');
  assert.equal(imported.body.isOwner, true);
  const copyId = imported.body.id as string;

  const again = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/games/from-shared/${original.id}`,
    {},
    receiver.token
  );
  assert.equal(again.status, 201);
  assert.equal(again.body.alreadyImported, true);
  assert.equal(again.body.id, copyId, 'receiving twice never creates a second copy');

  // -------------------------------------------------------- independence
  const edited = await helpers.api(ctx, 'PATCH', `/games/${copyId}`, { title: 'نسخهٔ من از بازی جمع' }, receiver.token);
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const untouched = await helpers.api(ctx, 'GET', `/games/${original.id}`, undefined, designer.token);
  assert.equal(untouched.body.title, 'بازی جمع اعداد', 'editing the copy never changes the original');
  assert.equal(untouched.body.originGameId, null);

  // ---------------------------------------------- new version + acceptance
  const designerEdit = await helpers.api(
    ctx,
    'PATCH',
    `/games/${original.id}`,
    { content: { stages: [{ prompt: 'حاصل ۳ + ۳ چند است؟', options: ['۳', '۴'], correctIndex: 1, points: 2 }] } },
    designer.token
  );
  assert.equal(designerEdit.status, 200, JSON.stringify(designerEdit.body));
  assert.equal(designerEdit.body.version, 2);

  // An assignment on the received copy: its snapshot must survive the update.
  const classroom = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/classes`,
    { name: 'کلاس ششم', grade: 'ششم' },
    receiver.token
  );
  assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
  const copyPublished = await helpers.api(ctx, 'POST', `/games/${copyId}/publish`, {}, receiver.token);
  assert.equal(copyPublished.status, 200, JSON.stringify(copyPublished.body));
  const assignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/game-assignments`,
    { gameId: copyId, classIds: [classroom.body.id], maxAttempts: 1 },
    receiver.token
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
  const assignmentId = assignment.body.id as string;
  const before = await ctx.dataSource.query('SELECT snapshot, game_version FROM game_assignments WHERE id = $1', [assignmentId]);
  assert.equal(before[0].snapshot.stages[0].prompt, 'حاصل ۲ + ۲ چند است؟');

  const versionPublished = await helpers.api(ctx, 'POST', `/games/${original.id}/publish`, {}, designer.token);
  assert.equal(versionPublished.status, 200, JSON.stringify(versionPublished.body));
  assert.equal(versionPublished.body.versionCreated, true);
  assert.equal(versionPublished.body.currentVersion, 2);
  assert.ok(versionPublished.body.notifiedWorkspaces >= 1, 'the receiver is notified of the new version');

  const notices = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/game-updates`, undefined, receiver.token);
  assert.equal(notices.status, 200, JSON.stringify(notices.body));
  assert.equal(notices.body.pendingCount, 1);
  const notice = notices.body.items[0];
  assert.equal(notice.toVersion, 2);
  assert.equal(notice.designerName, 'سارا کریمی');

  const accepted = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/game-updates/${notice.id}/accept`,
    {},
    receiver.token
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.notEqual(accepted.body.gameId, copyId, 'the update builds a new copy');
  assert.equal(accepted.body.previousGameId, copyId);

  const successor = await helpers.api(ctx, 'GET', `/games/${accepted.body.gameId}`, undefined, receiver.token);
  assert.equal(successor.body.originVersion, 2);
  assert.equal(successor.body.supersedesGameId, copyId);
  assert.equal(successor.body.content.stages[0].prompt, 'حاصل ۳ + ۳ چند است؟');

  const previousCopy = await helpers.api(ctx, 'GET', `/games/${copyId}`, undefined, receiver.token);
  assert.equal(previousCopy.body.title, 'نسخهٔ من از بازی جمع', 'the previous copy keeps its own content');
  assert.equal(previousCopy.body.content.stages[0].prompt, 'حاصل ۲ + ۲ چند است؟');

  const after = await ctx.dataSource.query('SELECT snapshot, game_version FROM game_assignments WHERE id = $1', [assignmentId]);
  assert.equal(after.length, 1, 'the earlier assignment is never deleted');
  assert.deepEqual(after[0].snapshot, before[0].snapshot, 'the assignment keeps its frozen snapshot');
  assert.equal(after[0].game_version, before[0].game_version);

  // ------------------------------------------------------- exact duplicate
  const clone = await createGame(designer, 'بازی جمع اعداد (کپی)', 'حاصل ۳ + ۳ چند است؟');
  const clonePublished = await helpers.api(ctx, 'POST', `/games/${clone.id}/publish`, {}, designer.token);
  assert.equal(clonePublished.status, 200, JSON.stringify(clonePublished.body));
  assert.ok(clonePublished.body.duplicate, 'an identical publication is recognised as a duplicate');
  assert.equal(clonePublished.body.duplicate.canonicalId, original.id);
  assert.equal(clonePublished.body.publicationState, 'duplicate');

  const bankAfter = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/games?scope=shared`, undefined, receiver.token);
  assert.ok(bankAfter.body.some((row: any) => row.id === original.id), 'the original stays in the public bank');
  assert.ok(!bankAfter.body.some((row: any) => row.id === clone.id), 'the duplicate leaves the public bank on its own');

  const findings = await ctx.dataSource.query(
    "SELECT kind, match_type, status, metric FROM content_duplicates WHERE duplicate_id = $1",
    [clone.id]
  );
  assert.equal(findings.length, 1, 'the finding is recorded once');
  assert.equal(findings[0].kind, 'game');
  assert.equal(findings[0].match_type, 'exact');
  assert.equal(findings[0].status, 'auto_withdrawn');
  assert.equal(findings[0].metric, 'sha256-canonical-json');

  const cloneRow = await ctx.dataSource.query('SELECT publication_state, canonical_game_id FROM games WHERE id = $1', [clone.id]);
  assert.equal(cloneRow[0].publication_state, 'duplicate', 'the duplicate is hidden, never deleted');
  assert.equal(cloneRow[0].canonical_game_id, original.id, 'it keeps a reference to the original');

  // ---------------------------------------------- similar is only reported
  async function question(owner: Owner, text: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text, options: ['۳', '۴'], correct: 1, points: 1, grade: 'ششم', subject: 'ریاضی' },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  const first = await question(designer, 'پایتخت ایران کدام شهر است و در کدام استان قرار دارد؟');
  const firstPublished = await helpers.api(ctx, 'POST', `/questions/${first.id}/publish`, {}, designer.token);
  assert.equal(firstPublished.status, 201, JSON.stringify(firstPublished.body));
  assert.equal(firstPublished.body.duplicate, null);

  const same = await question(receiver, 'پایتخت ایران کدام شهر است و در کدام استان قرار دارد؟');
  const samePublished = await helpers.api(ctx, 'POST', `/questions/${same.id}/publish`, {}, receiver.token);
  assert.equal(samePublished.status, 201, JSON.stringify(samePublished.body));
  assert.ok(samePublished.body.duplicate, 'an identical question is a duplicate');
  assert.equal(samePublished.body.duplicate.canonicalId, first.id);
  assert.equal(samePublished.body.publicationState, 'duplicate');

  const similar = await question(receiver, 'پایتخت ایران کدام شهر است و در کدام استان واقع شده است؟');
  const similarPublished = await helpers.api(ctx, 'POST', `/questions/${similar.id}/publish`, {}, receiver.token);
  assert.equal(similarPublished.status, 201, JSON.stringify(similarPublished.body));
  assert.equal(similarPublished.body.duplicate, null, 'a similar question is never withdrawn automatically');
  assert.ok(similarPublished.body.similar.length >= 1, 'it is reported instead');
  assert.equal(similarPublished.body.publicationState, 'active');

  const reported = await ctx.dataSource.query(
    "SELECT status FROM content_duplicates WHERE duplicate_id = $1 AND match_type = 'similar'",
    [similar.id]
  );
  assert.ok(reported.length >= 1);
  assert.equal(reported[0].status, 'reported');

  const sharedQuestions = await helpers.api(
    ctx,
    'GET',
    `/questions/shared?workspaceId=${receiver.workspaceId}`,
    undefined,
    receiver.token
  );
  assert.equal(sharedQuestions.status, 200, JSON.stringify(sharedQuestions.body));
  const ids = (sharedQuestions.body.items || sharedQuestions.body).map((row: any) => row.id);
  assert.ok(ids.includes(first.id), 'the original question stays public');
  assert.ok(!ids.includes(same.id), 'the duplicate question leaves the shared bank');
  assert.ok(ids.includes(similar.id), 'the similar question stays public until a human decides');
});
