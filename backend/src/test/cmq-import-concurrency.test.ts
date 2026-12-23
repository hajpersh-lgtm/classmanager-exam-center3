import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * R3 — concurrent Server-Mode imports and review mutations on real PostgreSQL.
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
 *  - a sequential replay is still refused,
 *  - an approval or revocation that races an import is serialized on the
 *    review session row: it either wins before the import or is refused, never
 *    writing an approval into a closed session, never deleting a consumed one
 *    and never auditing a revocation that did not happen.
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

  /** The uploaded document each review session is grounded in. */
  const documentByReview = new Map<string, string>();

  async function sourceDocument(actor: { workspaceId: string; userId: string }, pages = 12): Promise<string> {
    const [row] = await ctx.dataSource.query(
      `INSERT INTO cmq_source_documents
         (workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count, extraction_status, pages)
       VALUES ($1, $2, 'physics-final.pdf', $3, 1024, $4, 'complete', $5::jsonb)
       RETURNING id`,
      [
        actor.workspaceId,
        actor.userId,
        randomBytes(32).toString('hex'),
        pages,
        JSON.stringify(Array.from({ length: pages }, (_, index) => ({ page: index + 1, text: '' })))
      ]
    );
    return row.id as string;
  }

  /**
   * Adds a question's own wording to the document's page text. Each question
   * gets its own sentence so a later question never rewrites the excerpt an
   * earlier approval was bound to.
   */
  async function ground(documentId: string, question: any): Promise<void> {
    if (!documentId) return;
    const rows = await ctx.dataSource.query('SELECT pages FROM cmq_source_documents WHERE id = $1', [documentId]);
    const pages = (rows[0].pages || []) as Array<{ page: number; text: string }>;
    if (!pages.length) return;
    const parts = [question && question.text]
      .concat(Array.isArray(question && question.options) ? question.options : [])
      .concat(question && question.explanation ? [question.explanation] : [])
      .concat(question && question.numericAnswer != null ? [String(question.numericAnswer)] : [])
      .filter((part) => typeof part === 'string' && part.trim());
    const cited = Number(question && question.cmq && question.cmq.page);
    const index = Number.isInteger(cited) && cited >= 1 && cited <= pages.length ? cited - 1 : 0;
    pages[index] = { page: pages[index].page, text: (pages[index].text + '؛ ' + parts.join(' ')).trim() };
    await ctx.dataSource.query('UPDATE cmq_source_documents SET pages = $2::jsonb WHERE id = $1', [
      documentId,
      JSON.stringify(pages)
    ]);
  }

  async function openReview(actor: { token: string; workspaceId: string; userId: string }, sourceFile: string) {
    const documentId = await sourceDocument(actor);
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile, sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const reviewId = res.body.review.id as string;
    documentByReview.set(reviewId, documentId);
    return reviewId;
  }

  async function approve(
    actor: { token: string; workspaceId: string },
    reviewId: string,
    draftKey: string,
    question: any,
    position = 0
  ) {
    // An approval is re-grounded against the review's document, so the draft
    // has to be in that file before the server will record one.
    await ground(documentByReview.get(reviewId) || '', question);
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

  function revoke(actor: { token: string; workspaceId: string }, reviewId: string, draftKey: string) {
    return helpers.api(
      ctx,
      'DELETE',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals/${encodeURIComponent(draftKey)}`,
      undefined,
      actor.token
    );
  }

  /** Every approval row of one session, as the database actually holds it. */
  async function approvalRows(reviewId: string) {
    return ctx.dataSource.query(
      `SELECT draft_key AS "draftKey", content_hash AS "contentHash", position
         FROM cmq_import_approvals WHERE review_id = $1 ORDER BY draft_key`,
      [reviewId]
    );
  }

  /** Every audit event of one action for one review session. */
  async function auditEvents(action: string, reviewId: string) {
    return ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = $1 AND entity_id = $2 ORDER BY created_at, id`,
      [action, reviewId]
    );
  }

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Waits until the import has actually entered the PostgreSQL trigger that
   * holds its transaction open. A fixed delay after starting an HTTP request
   * does not establish ordering: on a busy CI runner the competing request can
   * acquire the review lock first even after the import was invoked first.
   */
  async function waitForSlowWrite(): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows = await ctx.dataSource.query(
        `SELECT 1
           FROM pg_stat_activity
          WHERE datname = current_database()
            AND application_name = 'cmq_test_slow_write'
            AND wait_event = 'PgSleep'
          LIMIT 1`
      );
      if (rows.length) return;
      await pause(10);
    }
    throw new Error('the import did not reach the slow-write trigger within 5 seconds');
  }

  /**
   * Holds one write inside its own transaction with a real database trigger, so
   * a request that arrives in that window is genuinely concurrent with it.
   *
   * The race this suite has to prove is a *window*, not a lucky schedule: the
   * import must be observed after it consumed the approval but before it closed
   * the session, and an approval/revocation must be observed after it passed its
   * early read but before it wrote. A trigger that sleeps inside the statement
   * widens exactly that window — no application code is changed and nothing is
   * mocked; both requests still go through the real HTTP API and the real
   * PostgreSQL locks.
   */
  async function withSlowWrite(
    kind: 'import' | 'approval' | 'revocation',
    text: string,
    run: () => Promise<void>
  ) {
    const literal = `'${text.replace(/'/g, "''")}'`;
    const sleep = "PERFORM set_config('application_name', 'cmq_test_slow_write', true); PERFORM pg_sleep(0.4);";
    const triggers = {
      // The question insert is the last write of an import: while it sleeps the
      // session is locked, its approval consumed and its status not yet closed.
      import: {
        table: 'questions',
        sql: `
          CREATE OR REPLACE FUNCTION cmq_test_slow_write() RETURNS trigger AS $f$
          BEGIN
            IF NEW.payload->>'text' = ${literal} THEN ${sleep} END IF;
            RETURN NEW;
          END;
          $f$ LANGUAGE plpgsql;
          CREATE TRIGGER cmq_test_slow_write_trg BEFORE INSERT ON questions
          FOR EACH ROW EXECUTE FUNCTION cmq_test_slow_write();`
      },
      // The approval write itself, while it holds the review session lock.
      approval: {
        table: 'cmq_import_approvals',
        sql: `
          CREATE OR REPLACE FUNCTION cmq_test_slow_write() RETURNS trigger AS $f$
          BEGIN ${sleep} RETURN NEW; END;
          $f$ LANGUAGE plpgsql;
          CREATE TRIGGER cmq_test_slow_write_trg BEFORE INSERT OR UPDATE ON cmq_import_approvals
          FOR EACH ROW EXECUTE FUNCTION cmq_test_slow_write();`
      },
      // The revocation's delete, while it holds the review session lock.
      revocation: {
        table: 'cmq_import_approvals',
        sql: `
          CREATE OR REPLACE FUNCTION cmq_test_slow_write() RETURNS trigger AS $f$
          BEGIN ${sleep} RETURN OLD; END;
          $f$ LANGUAGE plpgsql;
          CREATE TRIGGER cmq_test_slow_write_trg BEFORE DELETE ON cmq_import_approvals
          FOR EACH ROW EXECUTE FUNCTION cmq_test_slow_write();`
      }
    } as const;
    const { table, sql } = triggers[kind];
    await ctx.dataSource.query(sql);
    try {
      await run();
    } finally {
      await ctx.dataSource.query(
        `DROP TRIGGER IF EXISTS cmq_test_slow_write_trg ON ${table}; DROP FUNCTION IF EXISTS cmq_test_slow_write();`
      );
    }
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

  // ------------------------------------------- final approval racing the import

  await t.test('a final approval racing the import is never inserted into a closed session', async () => {
    // Order 1 — the import is inside its transaction (approval consumed, session
    // not yet closed) when the final approval arrives. The approval is decided
    // on the locked session row and must be refused.
    for (let round = 0; round < 3; round += 1) {
      const reviewId = await openReview(owner, `race-final-approval-import-${round}.pdf`);
      const first = cmqQuestion({ text: `سؤال پیش از تأیید نهایی ${round}` });
      const last = cmqQuestion({ text: `سؤال تأیید نهایی ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', first, 0)).status, 201);

      let imported: any;
      let approved: any;
      await withSlowWrite('import', first.text, async () => {
        const importing = importBatch(owner, reviewId, [{ draftKey: 'q-1', question: first }]);
        await pause(80);
        approved = await approve(owner, reviewId, 'q-2', last, 1);
        imported = await importing;
      });

      assert.equal(imported.status, 201, `round ${round}: the approved draft still imports (${JSON.stringify(imported.body)})`);
      assert.equal(approved.status, 409, `round ${round}: the approval is refused once the session is closed (got ${approved.status})`);
      assert.equal((await approvalRows(reviewId)).length, 0, `round ${round}: no approval may be inserted after the session closed`);
      assert.equal(await textCount(owner.workspaceId, first.text), 1, `round ${round}: the approved draft exists once`);
      assert.equal(await textCount(owner.workspaceId, last.text), 0, `round ${round}: an approval imports nothing by itself`);
      assert.equal((await reviewRow(reviewId)).status, 'imported', `round ${round}: the import closed the session`);
      assert.equal((await auditEvents('cmq.question_approved', reviewId)).length, 1, `round ${round}: only the committed approval is audited`);
    }

    // Order 2 — the approval takes the session lock first and holds it while it
    // is written, so the import waits and may then consume it.
    for (let round = 0; round < 2; round += 1) {
      const reviewId = await openReview(owner, `race-final-approval-approve-${round}.pdf`);
      const first = cmqQuestion({ text: `سؤال پیش از تأیید نهایی ب ${round}` });
      const last = cmqQuestion({ text: `سؤال تأیید نهایی الف ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', first, 0)).status, 201);

      let approving: any;
      let imported: any;
      await withSlowWrite('approval', last.text, async () => {
        const approvingRequest = approve(owner, reviewId, 'q-2', last, 1);
        await pause(80);
        imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: first }]);
        approving = await approvingRequest;
      });

      assert.equal(approving.status, 201, `round ${round}: the approval wins the lock (${JSON.stringify(approving.body)})`);
      assert.equal(imported.status, 201, `round ${round}: the waiting import then runs (${JSON.stringify(imported.body)})`);
      assert.equal((await reviewRow(reviewId)).status, 'open', `round ${round}: the surviving approval keeps the session open`);
      assert.equal((await approvalRows(reviewId)).length, 1, `round ${round}: the surviving approval exists once`);
      const consumed = await importBatch(owner, reviewId, [{ draftKey: 'q-2', question: last }]);
      assert.equal(consumed.status, 201, `round ${round}: the import may consume the approval that won`);
      assert.equal(await textCount(owner.workspaceId, last.text), 1, `round ${round}: the approval authorized exactly one import`);
    }
  });

  // ---------------------------------------- re-approval racing the import

  await t.test('re-approving a draft while it imports never authorizes the edited content', async () => {
    // Order 1 — the import consumed the original approval and is still inside
    // its transaction: the re-approval must not claim success on it.
    for (let round = 0; round < 3; round += 1) {
      const reviewId = await openReview(owner, `race-reapproval-import-${round}.pdf`);
      const original = cmqQuestion({ text: `سؤال اصلی بازتأیید ${round}` });
      const edited = cmqQuestion({ text: `سؤال ویرایش‌شده بازتأیید ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', original, 0)).status, 201);

      let imported: any;
      let reapproved: any;
      await withSlowWrite('import', original.text, async () => {
        const importing = importBatch(owner, reviewId, [{ draftKey: 'q-1', question: original }]);
        await pause(80);
        reapproved = await approve(owner, reviewId, 'q-1', edited, 0);
        imported = await importing;
      });

      assert.equal(imported.status, 201, `round ${round}: the approved content imports (${JSON.stringify(imported.body)})`);
      assert.equal(reapproved.status, 409, `round ${round}: a re-approval after the import is refused (got ${reapproved.status})`);
      assert.equal((await approvalRows(reviewId)).length, 0, `round ${round}: the consumed approval is not resurrected`);
      assert.equal(await textCount(owner.workspaceId, original.text), 1);
      assert.equal(await textCount(owner.workspaceId, edited.text), 0, `round ${round}: the edited content was never imported`);
      assert.equal((await reviewRow(reviewId)).status, 'imported');
    }

    // Order 2 — the re-approval replaces the hash first, so the import of the
    // content it superseded is refused and stores nothing.
    for (let round = 0; round < 2; round += 1) {
      const reviewId = await openReview(owner, `race-reapproval-content-${round}.pdf`);
      const original = cmqQuestion({ text: `سؤال اصلی بازتأیید ب ${round}` });
      const edited = cmqQuestion({ text: `سؤال ویرایش‌شده بازتأیید ب ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', original, 0)).status, 201);

      let reapproving: any;
      let importing: any;
      await withSlowWrite('approval', edited.text, async () => {
        const reapprovingRequest = approve(owner, reviewId, 'q-1', edited, 0);
        await pause(80);
        importing = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: original }]);
        reapproving = await reapprovingRequest;
      });

      assert.equal(reapproving.status, 201, `round ${round}: the re-approval succeeds (${JSON.stringify(reapproving.body)})`);
      assert.equal(importing.status, 409, `round ${round}: the import of the superseded content is refused (got ${importing.status})`);
      const rows = await approvalRows(reviewId);
      assert.equal(rows.length, 1, `round ${round}: exactly one approval remains`);
      assert.equal(rows[0].contentHash, reapproving.body.approval.contentHash, `round ${round}: the surviving hash is the reviewed content`);
      assert.equal(await textCount(owner.workspaceId, original.text), 0);
      assert.equal(await textCount(owner.workspaceId, edited.text), 0);
      // The surviving approval authorizes exactly the edited content.
      const consumed = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: edited }]);
      assert.equal(consumed.status, 201, `round ${round}: the surviving approval authorizes the edited content`);
      assert.equal(await textCount(owner.workspaceId, edited.text), 1);
    }
  });

  // --------------------------------------------- revocation racing the import

  await t.test('a revocation racing the import never claims a consumed approval', async () => {
    // Order 1 — the import already consumed the approval and is still inside
    // its transaction: the revocation must not report or audit a withdrawal.
    for (let round = 0; round < 3; round += 1) {
      const reviewId = await openReview(owner, `race-revoke-import-${round}.pdf`);
      const question = cmqQuestion({ text: `سؤال لغو هم‌زمان ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);

      let imported: any;
      let revoked: any;
      await withSlowWrite('import', question.text, async () => {
        const importing = importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
        await waitForSlowWrite();
        revoked = await revoke(owner, reviewId, 'q-1');
        imported = await importing;
      });

      assert.equal(imported.status, 201, `round ${round}: the import consumed the approval (${JSON.stringify(imported.body)})`);
      assert.ok([404, 409].includes(revoked.status), `round ${round}: a lost revocation is a conflict or not found (got ${revoked.status})`);
      assert.equal(await textCount(owner.workspaceId, question.text), 1);
      assert.equal((await auditEvents('cmq.question_approval_revoked', reviewId)).length, 0, `round ${round}: a refused revocation writes no audit event`);
      assert.equal((await approvalRows(reviewId)).length, 0, `round ${round}: the consumed approval is not resurrected`);
    }

    // Order 2 — the revocation holds the session lock first, so the import
    // finds no approval left and stores nothing.
    for (let round = 0; round < 2; round += 1) {
      const reviewId = await openReview(owner, `race-revoke-first-${round}.pdf`);
      const question = cmqQuestion({ text: `سؤال لغو پیش‌دست ${round}` });
      assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);

      let revoking: any;
      let imported: any;
      await withSlowWrite('revocation', question.text, async () => {
        const revokingRequest = revoke(owner, reviewId, 'q-1');
        await pause(80);
        imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
        revoking = await revokingRequest;
      });

      assert.equal(revoking.status, 200, `round ${round}: the revocation wins the lock (${JSON.stringify(revoking.body)})`);
      assert.ok([403, 409].includes(imported.status), `round ${round}: the import has no approval left (got ${imported.status})`);
      assert.equal(await textCount(owner.workspaceId, question.text), 0, `round ${round}: nothing was imported`);
      const revocations = await auditEvents('cmq.question_approval_revoked', reviewId);
      assert.equal(revocations.length, 1, `round ${round}: the committed revocation is audited once`);
      assert.equal(revocations[0].metadata.draftKey, 'q-1');
    }
  });

  // ------------------------------------- two simultaneous approvals of one draft

  await t.test('two simultaneous approvals of one draft leave exactly one approval', async () => {
    // Same content: the two requests describe the same reviewed question.
    for (let round = 0; round < 4; round += 1) {
      const reviewId = await openReview(owner, `race-double-approval-${round}.pdf`);
      const question = cmqQuestion({ text: `سؤال تأیید دوگانه ${round}` });
      const [first, second] = await Promise.all([
        approve(owner, reviewId, 'q-1', question, 2),
        approve(owner, reviewId, 'q-1', question, 2)
      ]);
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.equal(first.body.approval.contentHash, second.body.approval.contentHash, `round ${round}: identical content hashes identically`);
      const rows = await approvalRows(reviewId);
      assert.equal(rows.length, 1, `round ${round}: exactly one logical approval row`);
      assert.equal(rows[0].contentHash, first.body.approval.contentHash, `round ${round}: the final hash is the reviewed content`);
      assert.equal(rows[0].position, 2, `round ${round}: the final position is the one both requests sent`);
      const events = await auditEvents('cmq.question_approved', reviewId);
      assert.equal(events.length, 2, `round ${round}: both approvals are audited`);
      for (const event of events) {
        assert.equal(event.metadata.contentHash, rows[0].contentHash, `round ${round}: no audit event carries another hash`);
      }
      // The single approval authorizes exactly one import.
      const imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
      assert.equal(imported.status, 201, JSON.stringify(imported.body));
      const replay = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
      assert.equal(replay.status, 409, JSON.stringify(replay.body));
      assert.equal(await textCount(owner.workspaceId, question.text), 1, `round ${round}: the draft exists once`);
    }

    // Different content: the approval that committed last is the one that
    // counts, and it authorizes only its own content.
    for (let round = 0; round < 3; round += 1) {
      const reviewId = await openReview(owner, `race-double-content-${round}.pdf`);
      const left = cmqQuestion({ text: `سؤال دوگانه چپ ${round}` });
      const right = cmqQuestion({ text: `سؤال دوگانه راست ${round}` });
      const [a, b] = await Promise.all([approve(owner, reviewId, 'q-1', left, 0), approve(owner, reviewId, 'q-1', right, 0)]);
      assert.equal(a.status, 201, JSON.stringify(a.body));
      assert.equal(b.status, 201, JSON.stringify(b.body));
      const rows = await approvalRows(reviewId);
      assert.equal(rows.length, 1, `round ${round}: still one row`);
      const hashes = [a.body.approval.contentHash, b.body.approval.contentHash];
      assert.ok(hashes.includes(rows[0].contentHash), `round ${round}: the surviving hash belongs to one of the two approvals`);
      const winner = rows[0].contentHash === hashes[0] ? left : right;
      const loser = winner === left ? right : left;
      const refused = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: loser }]);
      assert.equal(refused.status, 409, `round ${round}: the superseded content is refused (${refused.status})`);
      assert.equal(await textCount(owner.workspaceId, loser.text), 0, `round ${round}: the superseded content was not imported`);
      const accepted = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: winner }]);
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
      assert.equal(await textCount(owner.workspaceId, winner.text), 1, `round ${round}: the reviewed content is imported once`);
    }
  });

  // ------------------------------------ mutations against unusable sessions

  await t.test('approval and revocation are refused on an expired session, with no mutation', async () => {
    const reviewId = await openReview(owner, 'expired-mutations.pdf');
    const question = cmqQuestion({ text: 'سؤال جلسه منقضی برای تغییر' });
    const other = cmqQuestion({ text: 'سؤال دیگر جلسه منقضی' });
    assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);
    await ctx.dataSource.query(`UPDATE cmq_import_reviews SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
      reviewId
    ]);

    const approved = await approve(owner, reviewId, 'q-2', other);
    assert.equal(approved.status, 409, JSON.stringify(approved.body));
    const revoked = await revoke(owner, reviewId, 'q-1');
    assert.equal(revoked.status, 409, JSON.stringify(revoked.body));

    const rows = await approvalRows(reviewId);
    assert.equal(rows.length, 1, 'the existing approval is untouched');
    assert.equal(rows[0].draftKey, 'q-1');
    assert.equal((await auditEvents('cmq.question_approved', reviewId)).length, 1, 'no approval audit was added');
    assert.equal((await auditEvents('cmq.question_approval_revoked', reviewId)).length, 0, 'no revocation was audited');
    assert.equal(await textCount(owner.workspaceId, other.text), 0, 'nothing was imported');
  });

  await t.test('approval and revocation are refused on an already-imported session', async () => {
    const reviewId = await openReview(owner, 'imported-mutations.pdf');
    const question = cmqQuestion({ text: 'سؤال جلسه واردشده' });
    const other = cmqQuestion({ text: 'سؤال پس از ورود' });
    assert.equal((await approve(owner, reviewId, 'q-1', question)).status, 201);
    const imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal((await reviewRow(reviewId)).status, 'imported');

    const approved = await approve(owner, reviewId, 'q-2', other);
    assert.equal(approved.status, 409, JSON.stringify(approved.body));
    const revoked = await revoke(owner, reviewId, 'q-1');
    assert.equal(revoked.status, 409, JSON.stringify(revoked.body));

    assert.equal((await approvalRows(reviewId)).length, 0, 'no approval was added or resurrected');
    assert.equal(await textCount(owner.workspaceId, other.text), 0, 'nothing new was imported');
    assert.equal((await auditEvents('cmq.question_approved', reviewId)).length, 1, 'only the original approval is audited');
    assert.equal((await auditEvents('cmq.question_approval_revoked', reviewId)).length, 0, 'a refused revocation is not audited');
  });
});
