import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The answer-confirmation race: a confirmation replaced while an import is in
 * flight must authorize nothing.
 *
 * An import needs two authorizations in the automatic mode — the teacher's
 * approval of the content and the teacher's confirmation of the answer key —
 * and both are read from storage. The confirmation is the one that can move:
 * `confirmCmqAnswer` replaces the record for a draft, so a request that read the
 * record before it waited for the review session's lock could otherwise carry a
 * confirmation that no longer exists by the time it writes. These tests make that
 * window deterministic, on real PostgreSQL, with a real lock held by the test:
 *
 *  1. Stale read, replaced record: the import has already read the confirmation
 *     it was validated against and is waiting for the session lock; the
 *     confirmation request is queued ahead of it and replaces the record with one
 *     bound to a different key. The import must be refused, must write no
 *     question, and must not consume the replacement — and only a fresh approval
 *     and confirmation for the current content may import afterwards.
 *
 *  2. Reverse order: the import takes the session lock first and waits inside its
 *     transaction, before it reads the confirmations. The confirmation request
 *     then queues behind that lock, so it can not change the authorization
 *     halfway through the import: the import completes with the confirmation it
 *     held, consumes it, and the late request finds the session closed.
 *
 * Every wait is driven by `pg_blocking_pids`, so no sleep decides an ordering:
 * each step proceeds only once the database itself reports the backend blocked
 * by the lock this test controls.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-race-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-race-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-race-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://postgres:postgres@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_confirm_race_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

const PACKAGE_HASH = 'a'.repeat(64);

/** A CMQ draft whose answer key the teacher rewrote: the only confirmable shape. */
function rewrittenQuestion(overrides: Record<string, any> = {}) {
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
    cmq: {
      packageHash: PACKAGE_HASH,
      sourceFile: 'physics-final.pdf',
      questionId: 'q-race',
      originalType: 'single_choice',
      page: 4,
      extraction: { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' },
      provenance: 'teacher_confirmed',
      confidence: { overall: 0.93, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 }
    },
    ...overrides
  };
}

test('CMQ answer confirmation — a record replaced during an import authorizes nothing', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ confirmation race database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('cmqrace');
  const password = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'Race Owner',
    email,
    password,
    workspaceName: 'Race workspace'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  const owner = {
    token: login.body.accessToken as string,
    workspaceId: registered.body.workspace.id as string,
    userId: registered.body.user.id as string
  };

  /** Opens a review session in the fully automatic mode. */
  async function openReview(): Promise<string> {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', autoGradeOnly: true },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.review.id as string;
  }

  const approve = (reviewId: string, draftKey: string, question: any) =>
    helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey, question },
      owner.token
    );

  const confirmAnswer = (reviewId: string, draftKey: string, question: any) =>
    helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews/${reviewId}/answers/${encodeURIComponent(draftKey)}/confirm`,
      { question },
      owner.token
    );

  const importBatch = (reviewId: string, items: Array<{ draftKey: string; question: any }>) =>
    helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/questions/import`, { reviewId, questions: items }, owner.token);

  const questionCount = async () =>
    Number((await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions'))[0].n);

  const confirmations = (reviewId: string) =>
    ctx.dataSource.query(
      `SELECT id, draft_key AS "draftKey", answer_fingerprint AS "answerFingerprint", content_hash AS "contentHash",
              confirmed_at AS "confirmedAt"
         FROM cmq_answer_confirmations WHERE review_id = $1`,
      [reviewId]
    );

  const approvalCount = async (reviewId: string) =>
    Number(
      (await ctx.dataSource.query('SELECT count(*)::int AS n FROM cmq_import_approvals WHERE review_id = $1', [reviewId]))[0].n
    );

  /**
   * Waits until the database itself reports `expected` backend(s) of this
   * database blocked by a lock, so an interleaving is decided by PostgreSQL's
   * lock queue instead of by a sleep. With `blockerPid` only the backends that
   * lock is blocking are counted; without it every lock waiter of this database.
   */
  async function waitForBlocked(expected: number, label: string, blockerPid?: number): Promise<void> {
    const deadline = Date.now() + 15000;
    let seen = 0;
    for (;;) {
      const { rows } = blockerPid
        ? await admin.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = $1 AND wait_event_type = 'Lock' AND $2::int = ANY (pg_blocking_pids(pid))`,
            [DB_NAME, blockerPid]
          )
        : await admin.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = $1 AND wait_event_type = 'Lock'`,
            [DB_NAME]
          );
      seen = Number(rows[0].n);
      if (seen >= expected) return;
      if (Date.now() > deadline) {
        assert.fail(`${label}: expected ${expected} blocked backend(s) in ${DB_NAME}, saw ${seen}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** A second connection the test uses to hold a lock of its own. */
  async function gateConnection(): Promise<Client> {
    const gate = new Client({ connectionString: testUrl });
    await gate.connect();
    return gate;
  }

  const backendPid = async (gate: Client): Promise<number> =>
    Number((await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);

  await t.test('a confirmation replaced while the import waits is refused, and nothing is written', async () => {
    const reviewId = await openReview();
    const draftKey = 'q-race';
    const original = rewrittenQuestion();
    const changed = rewrittenQuestion({ correct: 1 });

    const originalConfirmation = await confirmAnswer(reviewId, draftKey, original);
    assert.equal(originalConfirmation.status, 201, 'the original key is confirmed');
    assert.equal((await approve(reviewId, draftKey, original)).status, 201, 'and its content is approved');
    const before = await questionCount();

    // The window under test: the import request has already read the
    // confirmation it validates against (that read happens before it takes the
    // session lock) and is now waiting for that lock. The confirmation request
    // is queued ahead of it and replaces the record with one bound to another
    // key. Without a transaction-local re-read the import would write a question
    // authorized by a confirmation that no longer exists.
    let confirmationRes: any;
    const gate = await gateConnection();
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM cmq_import_reviews WHERE id = $1 FOR UPDATE', [reviewId]);
      const pid = await backendPid(gate);

      const confirmationRequest = confirmAnswer(reviewId, draftKey, changed);
      await waitForBlocked(1, 'the confirmation request waits for the session lock', pid);
      const importRequest = importBatch(reviewId, [{ draftKey, question: original }]);
      // The import queues behind the confirmation — PostgreSQL reports it as
      // blocked by the waiter ahead of it — so the replacement is granted the
      // lock first and the import is the request that has to notice it.
      await waitForBlocked(2, 'the import request waits for the session lock');

      await gate.query('COMMIT');

      const results = await Promise.all([confirmationRequest, importRequest]);
      confirmationRes = results[0];
      const importRes = results[1];
      assert.equal(confirmationRes.status, 201, JSON.stringify(confirmationRes.body));
      assert.equal(importRes.status, 422, JSON.stringify(importRes.body));
      assert.equal(importRes.body.error.code, 'VALIDATION_FAILED');
      assert.match(
        JSON.stringify(importRes.body),
        /منشأ پاسخ/,
        'the import refuses the answer it can no longer prove, instead of using the stale record'
      );
    } finally {
      await gate.end();
    }

    assert.equal(await questionCount(), before, 'the refused import wrote no question');
    const rows = await confirmations(reviewId);
    assert.equal(rows.length, 1, 'the review-time confirmation is still there: the refused import consumed nothing');
    assert.equal(
      rows[0].answerFingerprint,
      confirmationRes.body.confirmation.answerFingerprint,
      'the surviving record is the replacement, bound to the changed key'
    );
    assert.notEqual(
      rows[0].answerFingerprint,
      originalConfirmation.body.confirmation.answerFingerprint,
      'the confirmation the import had read no longer exists'
    );
    assert.equal(await approvalCount(reviewId), 1, 'and the approval is still unconsumed too');
    const review = await ctx.dataSource.query('SELECT status FROM cmq_import_reviews WHERE id = $1', [reviewId]);
    assert.equal(review[0].status, 'open', 'the session stays open for a corrected import');

    // The surviving confirmation is the replacement, bound to the changed key:
    // importing the changed content with the approval of the original one is
    // refused as changed content...
    const staleApproval = await importBatch(reviewId, [{ draftKey, question: changed }]);
    assert.equal(staleApproval.status, 409, JSON.stringify(staleApproval.body));
    assert.match(JSON.stringify(staleApproval.body), /تغییر کرده/);
    assert.equal(await questionCount(), before, 'and writes nothing either');

    // ...and only a fresh approval of the current content lets it through, with
    // the confirmation the server verified inside that import's transaction.
    assert.equal((await approve(reviewId, draftKey, changed)).status, 201, 'the changed content is approved');
    const imported = await importBatch(reviewId, [{ draftKey, question: changed }]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1);
    assert.equal(await questionCount(), before + 1);
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    assert.equal(stored[0].payload.correct, 1, 'the row holds the key that was confirmed last');
    assert.equal(stored[0].payload.cmq.provenance, 'teacher_confirmed');
    assert.equal(stored[0].payload.cmq.confirmation.by, owner.userId);
    assert.match(stored[0].payload.cmq.confirmation.signature, /^[a-f0-9]{64}$/, 'signed over the new row');
    assert.equal((await confirmations(reviewId)).length, 0, 'and the review-time record is consumed by that import');
  });

  await t.test('a confirmation that arrives after the import holds the lock changes nothing', async () => {
    const reviewId = await openReview();
    const draftKey = 'q-order';
    const original = rewrittenQuestion();
    const changed = rewrittenQuestion({ correct: 1 });

    assert.equal((await confirmAnswer(reviewId, draftKey, original)).status, 201);
    assert.equal((await approve(reviewId, draftKey, original)).status, 201);
    const confirmed = (await confirmations(reviewId))[0];
    const before = await questionCount();

    // The reverse order: the import takes the session lock first and then waits
    // inside its transaction — here on the approval row the test holds — before
    // it reads the confirmations. The confirmation request can not even reach
    // its write: it queues on the session lock the import holds.
    let importRes: any;
    const gate = await gateConnection();
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM cmq_import_approvals WHERE review_id = $1 FOR UPDATE', [reviewId]);
      const pid = await backendPid(gate);

      const importRequest = importBatch(reviewId, [{ draftKey, question: original }]);
      await waitForBlocked(1, 'the import waits for the approval row', pid);

      const confirmationRequest = confirmAnswer(reviewId, draftKey, changed);
      await waitForBlocked(2, 'the confirmation request waits behind the import', undefined);

      await gate.query('COMMIT');

      const results = await Promise.all([importRequest, confirmationRequest]);
      importRes = results[0];
      const confirmationRes = results[1];
      assert.equal(importRes.status, 201, JSON.stringify(importRes.body));
      assert.equal(importRes.body.created, 1, 'the import completes with the authorization it already held');
      assert.equal(confirmationRes.status, 409, JSON.stringify(confirmationRes.body));
      assert.match(
        JSON.stringify(confirmationRes.body),
        /بسته شده است/,
        'the late confirmation finds the session closed instead of changing what the import used'
      );
    } finally {
      await gate.end();
    }

    assert.equal(await questionCount(), before + 1, 'exactly one question was written');
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      importRes.body.questions[0].id
    ]);
    assert.equal(stored[0].payload.correct, 0, 'the imported row keeps the key the import verified');
    assert.equal(stored[0].payload.cmq.provenance, 'teacher_confirmed');
    assert.equal(
      new Date(stored[0].payload.cmq.confirmation.at).toISOString(),
      new Date(confirmed.confirmedAt).toISOString(),
      'the row names the confirmation the import verified, not a later one'
    );
    assert.equal((await confirmations(reviewId)).length, 0, 'the confirmation was consumed, never replaced');
    assert.equal(await approvalCount(reviewId), 0, 'and so was the approval');
    const review = await ctx.dataSource.query('SELECT status FROM cmq_import_reviews WHERE id = $1', [reviewId]);
    assert.equal(review[0].status, 'imported', 'the session is closed by its only import');
  });
});
