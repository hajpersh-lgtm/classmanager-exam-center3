import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * R3 — concurrent Server-Mode imports on real PostgreSQL.
 *
 * An approval is a one-shot authorization: the import that consumes it must be
 * the only import that can ever use it. Reading the approvals before the
 * transaction is not enough — two requests that start at the same moment both
 * see the same unconsumed rows and both insert the approved question. This
 * suite drives genuinely simultaneous HTTP requests at the same review session
 * and proves, against PostgreSQL itself, that:
 *
 *  - at most one request can consume a given approval,
 *  - no question is inserted twice,
 *  - a refused concurrent request leaves no partial rows behind,
 *  - the approval deletion and the question inserts commit together,
 *  - a transaction that fails mid-import leaves the approvals intact for a
 *    legitimate retry,
 *  - the review's status and imported count stay correct,
 *  - a sequential replay is still refused.
 *
 * Nothing here is mocked: every request goes through the real HTTP API, and
 * every assertion reads what the database actually stored.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-concurrency-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-concurrency-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-concurrency-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_race_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

function cmqQuestion(overrides: Record<string, any> = {}) {
  return {
    type: 'mcq',
    text: 'نیروی وارد بر جسم برابر است با',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل اول',
    topic: 'نیرو',
    difficulty: 'آسان',
    points: 2,
    options: ['جرم × شتاب', 'جرم ÷ شتاب', 'شتاب ÷ جرم'],
    correct: 0,
    formulas: ['F = m a'],
    cmq: {
      packageHash: 'a'.repeat(64),
      sourceFile: 'physics-final.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 4,
      extraction: { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' },
      provenance: 'explicit',
      confidence: { overall: 0.93, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 }
    },
    ...overrides
  };
}

test('CMQ import concurrency — an approval can be consumed exactly once', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ concurrency test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqrace');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  async function openReview(actor: { token: string; workspaceId: string }, sourceFile: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${actor.workspaceId}/cmq-reviews`, { sourceFile }, actor.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.review.id as string;
  }

  async function approve(
    actor: { token: string; workspaceId: string },
    reviewId: string,
    draftKey: string,
    question: any,
    position = 0
  ) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey, question, position },
      actor.token
    );
  }

  function importBatch(
    actor: { token: string; workspaceId: string },
    reviewId: string,
    items: Array<{ draftKey: string; question: any }>
  ) {
    return helpers.api(ctx, 'POST', `/workspaces/${actor.workspaceId}/questions/import`, { reviewId, questions: items }, actor.token);
  }

  /** How many rows in this workspace carry exactly this question text. */
  async function textCount(workspaceId: string, text: string) {
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM questions WHERE workspace_id = $1 AND payload->>'text' = $2`,
      [workspaceId, text]
    );
    return rows[0].count as number;
  }

  async function approvalCount(reviewId: string) {
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS count FROM cmq_import_approvals WHERE review_id = $1', [
      reviewId
    ]);
    return rows[0].count as number;
  }

  async function reviewRow(reviewId: string) {
    const rows = await ctx.dataSource.query(
      'SELECT status, imported_count AS "importedCount" FROM cmq_import_reviews WHERE id = $1',
      [reviewId]
    );
    assert.equal(rows.length, 1, 'the review row exists');
    return rows[0];
  }

  const owner = await teacher('Concurrency Owner');

  // ---------------------------------------------------------------- one draft

  await t.test('two simultaneous imports of the same approved draft store it once', async () => {
    // Repeated so a lucky interleaving cannot hide a lost race.
    for (let round = 0; round < 5; round += 1) {
      const reviewId = await openReview(owner, `race-single-${round}.pdf`);
      const question = cmqQuestion({ text: `سؤال مسابقه تک‌نفره ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);
      const before = await textCount(owner.workspaceId, question.text);

      const [first, second] = await Promise.all([
        importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]),
        importBatch(owner, reviewId, [{ draftKey: 'q-1', question }])
      ]);
      const statuses = [first.status, second.status];
      const winners = [first, second].filter((res) => res.status === 201);
      assert.equal(winners.length, 1, `round ${round}: exactly one request may consume the approval (got ${statuses.join(',')})`);
      assert.equal(winners[0].body.created, 1, `round ${round}: the winner imported one question`);
      // The loser is refused: the approval is gone (403) or the session it
      // belonged to is already closed by the winning import (409).
      const loser = [first, second].find((res) => res.status !== 201)!;
      assert.ok(
        [403, 409].includes(loser.status),
        `round ${round}: the losing request is refused with a conflict, not a silent success (got ${statuses.join(',')})`
      );
      assert.equal(await textCount(owner.workspaceId, question.text), before + 1, `round ${round}: the question exists exactly once`);
      assert.equal(await approvalCount(reviewId), 0, `round ${round}: the approval was consumed exactly once`);
      const review = await reviewRow(reviewId);
      assert.equal(review.status, 'imported', `round ${round}: the session is closed by its one import`);
      assert.equal(review.importedCount, 1, `round ${round}: the imported count counts one question`);
    }
  });

  // --------------------------------------------------------------- full batch

  await t.test('two simultaneous imports of the same approved batch store it once', async () => {
    const reviewId = await openReview(owner, 'race-batch.pdf');
    const batch = [0, 1, 2].map((index) => cmqQuestion({ text: `سؤال دسته هم‌زمان ${index}` }));
    for (let index = 0; index < batch.length; index += 1) {
      assert.equal((await approve(owner, reviewId, `q-${index + 1}`, batch[index], index)).status, 201);
    }
    const items = batch.map((question, index) => ({ draftKey: `q-${index + 1}`, question }));

    const [first, second] = await Promise.all([importBatch(owner, reviewId, items), importBatch(owner, reviewId, items)]);
    const winners = [first, second].filter((res) => res.status === 201);
    assert.equal(winners.length, 1, `exactly one batch may import (got ${first.status},${second.status})`);
    assert.equal(winners[0].body.created, 3, 'the whole approved batch is imported by the winner');
    for (const question of batch) {
      assert.equal(await textCount(owner.workspaceId, question.text), 1, `"${question.text}" exists exactly once`);
    }
    assert.equal(await approvalCount(reviewId), 0, 'every approval of the batch was consumed exactly once');
    const review = await reviewRow(reviewId);
    assert.equal(review.status, 'imported');
    assert.equal(review.importedCount, 3, 'the imported count counts the batch once');
  });

  // ----------------------------------------------------------- overlapping sets

  await t.test('two simultaneous imports with overlapping drafts cannot share a draft', async () => {
    const reviewId = await openReview(owner, 'race-overlap.pdf');
    const one = cmqQuestion({ text: 'سؤال هم‌پوشان یک' });
    const shared = cmqQuestion({ text: 'سؤال هم‌پوشان مشترک' });
    const two = cmqQuestion({ text: 'سؤال هم‌پوشان دو' });
    assert.equal((await approve(owner, reviewId, 'q-1', one, 0)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-2', shared, 1)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-3', two, 2)).status, 201);

    const leftItems = [
      { draftKey: 'q-1', question: one },
      { draftKey: 'q-2', question: shared }
    ];
    const rightItems = [
      { draftKey: 'q-2', question: shared },
      { draftKey: 'q-3', question: two }
    ];
    const [left, right] = await Promise.all([
      importBatch(owner, reviewId, leftItems),
      importBatch(owner, reviewId, rightItems)
    ]);
    const winners = [
      { res: left, items: leftItems },
      { res: right, items: rightItems }
    ].filter((entry) => entry.res.status === 201);
    assert.equal(winners.length, 1, `only one overlapping batch may import (got ${left.status},${right.status})`);
    assert.equal(winners[0].res.body.created, 2, 'the winner imports both of its questions');

    // The shared draft exists once, and the losing request contributed nothing.
    assert.equal(await textCount(owner.workspaceId, shared.text), 1, 'the shared draft exists exactly once');
    const winnerTexts = new Set(winners[0].items.map((item) => item.question.text));
    for (const text of [one.text, shared.text, two.text]) {
      const expected = winnerTexts.has(text) ? 1 : 0;
      assert.equal(await textCount(owner.workspaceId, text), expected, `"${text}" is ${expected ? 'stored once' : 'not stored'}`);
    }
    // The loser's own approval is still there, untouched by its refusal.
    assert.equal(await approvalCount(reviewId), 1, 'exactly the unconsumed approval remains');
    const review = await reviewRow(reviewId);
    assert.equal(review.status, 'open', 'the session stays open while an approval remains');
    assert.equal(review.importedCount, 2, 'only the winner’s questions are counted');
  });

  // --------------------------------------------- success racing its own replay

  await t.test('a replay racing the original import is refused and adds nothing', async () => {
    const reviewId = await openReview(owner, 'race-replay.pdf');
    const question = cmqQuestion({ text: 'سؤال بازپخش هم‌زمان' });
    assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);
    const body = [{ draftKey: 'q-1', question }];

    const results = await Promise.all([importBatch(owner, reviewId, body), importBatch(owner, reviewId, body)]);
    const ok = results.filter((res) => res.status === 201);
    assert.equal(ok.length, 1, `the replay may not import a second copy (got ${results.map((r) => r.status).join(',')})`);
    assert.equal(await textCount(owner.workspaceId, question.text), 1, 'the question exists once');

    // A sequential replay after both requests finished is refused as well.
    const late = await importBatch(owner, reviewId, body);
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.error.code, 'CONFLICT');
    assert.equal(await textCount(owner.workspaceId, question.text), 1, 'the late replay wrote nothing');
    assert.equal(await approvalCount(reviewId), 0);
  });

  // ------------------------------------------- failed transaction, then a retry

  await t.test('a failed import transaction rolls back completely and a retry succeeds', async () => {
    const reviewId = await openReview(owner, 'retry.pdf');
    const first = cmqQuestion({ text: 'سؤال سالم پیش از خطا' });
    const poison = cmqQuestion({ text: 'سؤال مسموم برای آزمایش خطا' });
    assert.equal((await approve(owner, reviewId, 'q-1', first, 0)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-2', poison, 1)).status, 201);
    const items = [
      { draftKey: 'q-1', question: first },
      { draftKey: 'q-2', question: poison }
    ];

    // A real database failure in the middle of the batch: the second insert
    // raises, so the first insert and the approval deletion must roll back.
    await ctx.dataSource.query(`
      CREATE OR REPLACE FUNCTION cmq_race_fail() RETURNS trigger AS $$
      BEGIN
        IF NEW.payload->>'text' = 'سؤال مسموم برای آزمایش خطا' THEN
          RAISE EXCEPTION 'injected failure for the atomicity test';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER cmq_race_fail_trg BEFORE INSERT ON questions
      FOR EACH ROW EXECUTE FUNCTION cmq_race_fail();
    `);
    try {
      const failed = await importBatch(owner, reviewId, items);
      assert.ok(failed.status >= 500, `the injected failure surfaces as a server error (got ${failed.status})`);
    } finally {
      await ctx.dataSource.query('DROP TRIGGER IF EXISTS cmq_race_fail_trg ON questions');
      await ctx.dataSource.query('DROP FUNCTION IF EXISTS cmq_race_fail()');
    }
    assert.equal(await textCount(owner.workspaceId, first.text), 0, 'the partial insert was rolled back');
    assert.equal(await approvalCount(reviewId), 2, 'no approval was consumed by the failed transaction');
    const stillOpen = await reviewRow(reviewId);
    assert.equal(stillOpen.status, 'open', 'the failed import left the session open');
    assert.equal(stillOpen.importedCount, 0, 'the failed import counted nothing');

    // The legitimate retry now goes through, all or nothing.
    const retried = await importBatch(owner, reviewId, items);
    assert.equal(retried.status, 201, JSON.stringify(retried.body));
    assert.equal(retried.body.created, 2);
    assert.equal(await textCount(owner.workspaceId, first.text), 1);
    assert.equal(await textCount(owner.workspaceId, poison.text), 1);
    assert.equal(await approvalCount(reviewId), 0, 'the retry consumed both approvals');
    const closed = await reviewRow(reviewId);
    assert.equal(closed.status, 'imported');
    assert.equal(closed.importedCount, 2);
  });

  // ------------------------------------------- session state at import time

  await t.test('a session that expired after approval imports nothing', async () => {
    const reviewId = await openReview(owner, 'expired.pdf');
    const question = cmqQuestion({ text: 'سؤال جلسه منقضی‌شده' });
    assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);
    // The approval still exists, but the session it belongs to is out of time.
    await ctx.dataSource.query(`UPDATE cmq_import_reviews SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
      reviewId
    ]);
    const late = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(await textCount(owner.workspaceId, question.text), 0, 'an expired session imported nothing');
    assert.equal(await approvalCount(reviewId), 1, 'and consumed no approval');
  });

  await t.test('importing part of a session keeps the rest of it usable', async () => {
    const reviewId = await openReview(owner, 'partial.pdf');
    const first = cmqQuestion({ text: 'سؤال اول جلسه نیمه' });
    const second = cmqQuestion({ text: 'سؤال دوم جلسه نیمه' });
    assert.equal((await approve(owner, reviewId, 'q-1', first, 0)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-2', second, 1)).status, 201);

    const partial = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: first }]);
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    let review = await reviewRow(reviewId);
    assert.equal(review.status, 'open', 'the session stays open while an approval remains');
    assert.equal(review.importedCount, 1);

    const rest = await importBatch(owner, reviewId, [{ draftKey: 'q-2', question: second }]);
    assert.equal(rest.status, 201, JSON.stringify(rest.body));
    review = await reviewRow(reviewId);
    assert.equal(review.status, 'imported', 'the last approved draft closes the session');
    assert.equal(review.importedCount, 2, 'the imported count adds up across both imports');
    assert.equal(await textCount(owner.workspaceId, first.text), 1);
    assert.equal(await textCount(owner.workspaceId, second.text), 1);
  });
});
