import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { buildDataSource } from '../database/data-source';
import { CmqImportApproval1700000003400 } from '../database/migrations/1700000003400-CmqImportApproval';
import { CmqAnswerConfirmationIntegrity1700000004700 } from '../database/migrations/1700000004700-CmqAnswerConfirmationIntegrity';

/**
 * The CMQ grounding tables: referential integrity, orphan quarantine and a
 * data-safe rollback.
 *
 * Proven here, on a real PostgreSQL server and throwaway databases of this
 * test's own:
 *
 *  1. The relationships migration 1700000004400 adds are enforced by the
 *     database, with the deletion behaviour it documents: a workspace can not
 *     be hard-deleted while it still holds a teacher's uploaded documents (the
 *     extracted page text is teacher data, so it is never destroyed silently);
 *     once those documents are deleted deliberately, the workspace takes its
 *     review sessions and approvals with it; deleting a document leaves its
 *     review sessions readable but ungrounded; an approval can not outlive the
 *     session that issued it; and no orphaned row is left behind.
 *
 *  2. The same migration never aborts on orphans: every row that references a
 *     parent which no longer exists is copied — full row, page text included —
 *     into `cmq_orphan_archive` and only then deleted, and no valid row is
 *     touched. A second repair run over the same orphans archives nothing new.
 *
 *  3. The rollbacks are data-safe: the source-document migration (1700000004300)
 *     and the import-approval migration (1700000003400) both refuse to destroy
 *     a populated database, leave every row and the schema untouched, and only
 *     proceed when the operator acknowledges the loss explicitly.
 *
 *  4. The answer-confirmation table (migration 1700000004700) is bound to its
 *     session, workspace and teacher with CASCADE keys, re-applies without
 *     touching a valid row, and — unlike the quarantine pass above — refuses to
 *     apply at all when an orphan exists, because a confirmation is the only
 *     proof of which teacher confirmed which answer. Its rollback drops the
 *     three keys and keeps every row.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-migration-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-migration-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_integrity_${process.pid}_${randomBytes(3).toString('hex')}_test`;
const GATE_DB_NAME = `cmec_cmq_gate_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('CMQ grounding tables enforce their relationships, quarantine their orphans and refuse a destructive rollback', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ integrity test database (${error?.code || error?.message})`);
  }

  let dataSource = buildDataSource(testUrl);
  await dataSource.initialize();
  await dataSource.runMigrations({ transaction: 'each' });
  t.after(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  /** One workspace, one teacher and one uploaded document with a review. */
  async function fixture(slug: string) {
    const [user] = await dataSource.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      ['CMQ ' + slug, `${slug}@example.test`]
    );
    const [workspace] = await dataSource.query(
      `INSERT INTO workspaces (name, slug, owner_user_id) VALUES ($1, $2, $3) RETURNING id`,
      ['CMQ ' + slug, slug, user.id]
    );
    const [document] = await dataSource.query(
      `INSERT INTO cmq_source_documents (workspace_id, uploaded_by, file_name, file_hash, page_count, extraction_status, pages)
       VALUES ($1, $2, 'source.pdf', $3, 1, 'complete', $4::jsonb) RETURNING id`,
      [
        workspace.id,
        user.id,
        randomBytes(32).toString('hex'),
        JSON.stringify([{ page: 1, text: 'نیروی وارد بر جسم برابر است با جرم ضربدر شتاب.' }])
      ]
    );
    const [review] = await dataSource.query(
      `INSERT INTO cmq_import_reviews (workspace_id, teacher_id, source_file, source_document_id, expires_at)
       VALUES ($1, $2, 'source.pdf', $3, now() + interval '1 hour') RETURNING id`,
      [workspace.id, user.id, document.id]
    );
    const [approval] = await dataSource.query(
      `INSERT INTO cmq_import_approvals (review_id, workspace_id, teacher_id, draft_key, content_hash)
       VALUES ($1, $2, $3, 'q-1', $4) RETURNING id`,
      [review.id, workspace.id, user.id, 'a'.repeat(64)]
    );
    return { user, workspace, document, review, approval };
  }

  const count = async (sql: string, params: any[] = []) => Number((await dataSource.query(sql, params))[0].n);

  /** Every row, of the three CMQ tables, that references a parent which is gone. */
  const ORPHAN_COUNT_SQL = `SELECT (
     (SELECT count(*) FROM cmq_source_documents d
       WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = d.workspace_id)
          OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = d.uploaded_by)) +
     (SELECT count(*) FROM cmq_import_reviews r
       WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id)
          OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = r.teacher_id)) +
     (SELECT count(*) FROM cmq_import_approvals a
       WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews rr WHERE rr.id = a.review_id)
          OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = a.workspace_id)
          OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.teacher_id))
   )::int AS n`;

  await t.test('the foreign keys exist with the documented delete behaviour', async () => {
    const rows = await dataSource.query(
      `SELECT conname, confdeltype FROM pg_constraint
        WHERE conname IN (
          'cmq_source_documents_workspace_fk','cmq_source_documents_uploaded_by_fk',
          'cmq_import_reviews_workspace_fk','cmq_import_reviews_teacher_fk',
          'cmq_import_reviews_source_document_fk','cmq_import_approvals_review_fk',
          'cmq_import_approvals_workspace_fk','cmq_import_approvals_teacher_fk')
        ORDER BY conname`
    );
    const behaviour = new Map(rows.map((row: any) => [row.conname, row.confdeltype]));
    assert.equal(behaviour.size, 8, 'every CMQ relationship has a foreign key');
    assert.equal(behaviour.get('cmq_source_documents_workspace_fk'), 'r', 'a workspace is not hard-deleted while its documents exist');
    assert.equal(behaviour.get('cmq_source_documents_uploaded_by_fk'), 'r', 'an uploader with documents is not hard-deleted');
    assert.equal(behaviour.get('cmq_import_reviews_workspace_fk'), 'c');
    assert.equal(behaviour.get('cmq_import_reviews_teacher_fk'), 'c');
    assert.equal(behaviour.get('cmq_import_reviews_source_document_fk'), 'n', 'a deleted document only ungrounds the session');
    assert.equal(behaviour.get('cmq_import_approvals_review_fk'), 'c', 'an approval can not outlive its session');
    assert.equal(behaviour.get('cmq_import_approvals_workspace_fk'), 'c');
    assert.equal(behaviour.get('cmq_import_approvals_teacher_fk'), 'c');
  });

  await t.test('a review can not name a document that does not exist', async () => {
    const [user] = await dataSource.query(
      `INSERT INTO users (name, email, password_hash) VALUES ('FK probe', 'fk.probe@example.test', 'x') RETURNING id`
    );
    const [workspace] = await dataSource.query(
      `INSERT INTO workspaces (name, slug, owner_user_id) VALUES ('FK probe', 'fk-probe', $1) RETURNING id`,
      [user.id]
    );
    await assert.rejects(
      () =>
        dataSource.query(
          `INSERT INTO cmq_import_reviews (workspace_id, teacher_id, source_document_id, expires_at)
           VALUES ($1, $2, gen_random_uuid(), now() + interval '1 hour')`,
          [workspace.id, user.id]
        ),
      /cmq_import_reviews_source_document_fk|foreign key|violates/i,
      'the database refuses a dangling document reference'
    );
  });

  await t.test('an approval can not reference a review session that does not exist', async () => {
    const made = await fixture('approval-fk');
    await assert.rejects(
      () =>
        dataSource.query(
          `INSERT INTO cmq_import_approvals (review_id, workspace_id, teacher_id, draft_key, content_hash)
           VALUES (gen_random_uuid(), $1, $2, 'q-9', $3)`,
          [made.workspace.id, made.user.id, 'b'.repeat(64)]
        ),
      /foreign key|violates/i,
      'the database refuses an approval whose session does not exist'
    );
  });

  // ------------------------------------------- answer-confirmation integrity
  /**
   * One valid answer confirmation: the workspace, its teacher, a review session
   * and the record of a confirmed key, written the way the server writes it.
   * `signature` only has to be a 64-character value here — the HMAC itself is
   * proved by the CMQ import suites, this block is about the schema.
   */
  async function confirmedFixture(slug: string, teacherUserId?: string) {
    const made = await fixture(slug);
    const [confirmation] = await dataSource.query(
      `INSERT INTO cmq_answer_confirmations
         (review_id, workspace_id, teacher_id, draft_key, answer_fingerprint, content_hash, signature)
       VALUES ($1, $2, $3, 'q-1', $4, $5, $6) RETURNING id`,
      [made.review.id, made.workspace.id, teacherUserId || made.user.id, 'f'.repeat(64), 'a'.repeat(64), '0'.repeat(64)]
    );
    return { ...made, confirmation };
  }

  const confirmationRow = (id: string) =>
    dataSource.query(
      `SELECT id, review_id, workspace_id, teacher_id, draft_key, answer_fingerprint, content_hash,
              confirmed_at, signature
         FROM cmq_answer_confirmations WHERE id = $1`,
      [id]
    );

  const confirmationKeys = async () =>
    (
      await dataSource.query(
        `SELECT conname, confdeltype FROM pg_constraint
          WHERE conname LIKE 'cmq_answer_confirmations_%_fk' ORDER BY conname`
      )
    ).map((row: any) => `${row.conname}:${row.confdeltype}`);

  await t.test('the answer-confirmation foreign keys exist with the documented delete behaviour', async () => {
    assert.deepEqual(
      await confirmationKeys(),
      [
        'cmq_answer_confirmations_review_fk:c',
        'cmq_answer_confirmations_teacher_fk:c',
        'cmq_answer_confirmations_workspace_fk:c'
      ],
      'a confirmation goes with the session, the workspace and the teacher that issued it'
    );
  });

  await t.test('an answer confirmation can not name a parent that does not exist', async () => {
    const made = await fixture('confirmation-fk');
    for (const [column, value] of [
      ['review_id', 'review'],
      ['workspace_id', 'workspace'],
      ['teacher_id', 'teacher']
    ] as Array<[string, string]>) {
      const params: any[] = [made.review.id, made.workspace.id, made.user.id];
      params[['review_id', 'workspace_id', 'teacher_id'].indexOf(column)] = randomUUID();
      await assert.rejects(
        () =>
          dataSource.query(
            `INSERT INTO cmq_answer_confirmations
               (review_id, workspace_id, teacher_id, draft_key, answer_fingerprint, content_hash, signature)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [params[0], params[1], params[2], `q-dangling-${column}`, 'f'.repeat(64), 'a'.repeat(64), '0'.repeat(64)]
          ),
        /foreign key|violates/i,
        `the database refuses a confirmation whose ${value} does not exist`
      );
    }
  });

  await t.test('a deleted session, workspace or teacher takes its answer confirmations with it', async () => {
    // The session that issued the confirmation.
    const byReview = await confirmedFixture('confirmation-review-cascade');
    await dataSource.query('DELETE FROM cmq_import_reviews WHERE id = $1', [byReview.review.id]);
    assert.equal(await count('SELECT count(*)::int AS n FROM cmq_answer_confirmations WHERE id = $1', [byReview.confirmation.id]), 0, 'a confirmation can not outlive its session');

    // The workspace the confirmation is scoped to.
    const byWorkspace = await confirmedFixture('confirmation-workspace-cascade');
    await dataSource.query('DELETE FROM cmq_source_documents WHERE workspace_id = $1', [byWorkspace.workspace.id]);
    await dataSource.query('DELETE FROM workspaces WHERE id = $1', [byWorkspace.workspace.id]);
    assert.equal(await count('SELECT count(*)::int AS n FROM cmq_answer_confirmations WHERE id = $1', [byWorkspace.confirmation.id]), 0, 'a confirmation can not outlive its workspace');

    // The teacher who confirmed it.
    const byTeacher = await confirmedFixture('confirmation-teacher-cascade');
    const [confirmer] = await dataSource.query(
      `INSERT INTO users (name, email, password_hash) VALUES ('Confirming teacher', 'confirmer@example.test', 'x') RETURNING id`
    );
    await dataSource.query('UPDATE cmq_answer_confirmations SET teacher_id = $2 WHERE id = $1', [
      byTeacher.confirmation.id,
      confirmer.id
    ]);
    await dataSource.query('DELETE FROM users WHERE id = $1', [confirmer.id]);
    assert.equal(await count('SELECT count(*)::int AS n FROM cmq_answer_confirmations WHERE id = $1', [byTeacher.confirmation.id]), 0, 'a confirmation can not outlive the teacher it names');
  });

  await t.test('re-applying the answer-confirmation integrity migration keeps every valid row', async () => {
    const made = await confirmedFixture('confirmation-idempotent');
    const before = await confirmationRow(made.confirmation.id);
    assert.equal(before.length, 1, 'the confirmation exists');

    const migration = new CmqAnswerConfirmationIntegrity1700000004700();
    for (let run = 1; run <= 2; run += 1) {
      const runner = dataSource.createQueryRunner();
      try {
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      assert.deepEqual(
        await confirmationRow(made.confirmation.id),
        before,
        `run ${run} leaves the valid confirmation exactly as it was`
      );
    }
    assert.equal((await confirmationKeys()).length, 3, 'and exactly the three keys are there');

    // The tests below roll the chain back, and migration 46's rollback gate
    // refuses to drop a populated table, so this fixture row is removed again.
    await dataSource.query('DELETE FROM cmq_answer_confirmations WHERE id = $1', [made.confirmation.id]);
  });

  await t.test('rolling back the answer-confirmation integrity migration drops only its three keys', async () => {
    const made = await confirmedFixture('confirmation-rollback');
    const rowsBefore = await count('SELECT count(*)::int AS n FROM cmq_answer_confirmations');
    const migration = new CmqAnswerConfirmationIntegrity1700000004700();

    let runner = dataSource.createQueryRunner();
    try {
      await migration.down(runner);
    } finally {
      await runner.release();
    }
    assert.deepEqual(await confirmationKeys(), [], 'the rollback removes the three keys');
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_answer_confirmations'),
      rowsBefore,
      'and deletes no confirmation row'
    );
    assert.deepEqual((await confirmationRow(made.confirmation.id)).length, 1, 'the row itself is untouched');

    // Without the keys the table accepts a dangling reference again — the state
    // a drifted database is in. The migration must detect it, refuse to touch it
    // and change nothing.
    const [probe] = await dataSource.query(
      `INSERT INTO cmq_answer_confirmations
         (review_id, workspace_id, teacher_id, draft_key, answer_fingerprint, content_hash, signature)
       VALUES (gen_random_uuid(), $1, $2, 'q-orphan', $3, $4, $5) RETURNING id`,
      [made.workspace.id, made.user.id, 'e'.repeat(64), 'b'.repeat(64), '1'.repeat(64)]
    );
    runner = dataSource.createQueryRunner();
    try {
      await assert.rejects(
        () => migration.up(runner),
        (error: Error) => {
          assert.match(error.message, /Refusing to add referential integrity to cmq_answer_confirmations/);
          assert.match(error.message, /1 row\(s\) reference a parent that does not exist/);
          assert.match(error.message, /1 review session\(s\), 0 workspace\(s\), 0 teacher\(s\)/);
          assert.match(error.message, /Nothing was changed by this attempt\./);
          return true;
        },
        'an orphan stops the migration with an actionable message'
      );
    } finally {
      await runner.release();
    }
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_answer_confirmations WHERE id = $1', [probe.id]),
      1,
      'the orphan is neither deleted nor rewritten'
    );
    assert.deepEqual(await confirmationKeys(), [], 'and no key was added');
    assert.deepEqual((await confirmationRow(made.confirmation.id)).length, 1, 'the valid row is still there too');

    // With the deliberate decision made (here: the probe is discarded), the
    // migration applies and every valid row survives it.
    await dataSource.query('DELETE FROM cmq_answer_confirmations WHERE id = $1', [probe.id]);
    runner = dataSource.createQueryRunner();
    try {
      await migration.up(runner);
    } finally {
      await runner.release();
    }
    assert.equal((await confirmationKeys()).length, 3, 'the three keys are back');
    assert.deepEqual((await confirmationRow(made.confirmation.id)).length, 1, 'and the valid confirmation survives');

    // Migration 46's rollback gate refuses a populated table and the tests below
    // roll the chain back, so the fixture row this block created goes again.
    await dataSource.query('DELETE FROM cmq_answer_confirmations WHERE id = $1', [made.confirmation.id]);
  });

  await t.test('deleting a source document ungrounds its review and keeps the session', async () => {
    const made = await fixture('doc-delete');
    await dataSource.query('DELETE FROM cmq_source_documents WHERE id = $1', [made.document.id]);
    const reviews = await dataSource.query(
      'SELECT id, source_document_id, teacher_id FROM cmq_import_reviews WHERE id = $1',
      [made.review.id]
    );
    assert.equal(reviews.length, 1, 'the review session survives');
    assert.equal(reviews[0].source_document_id, null, 'and names no document any more');
    assert.equal(reviews[0].teacher_id, made.user.id, 'its other facts are untouched');
    const approvals = await count('SELECT count(*)::int AS n FROM cmq_import_approvals WHERE review_id = $1', [
      made.review.id
    ]);
    assert.equal(approvals, 1, 'its approvals are untouched');
  });

  await t.test('a workspace that still holds a source document is not hard-deleted', async () => {
    const made = await fixture('workspace-restrict');
    await assert.rejects(
      () => dataSource.query('DELETE FROM workspaces WHERE id = $1', [made.workspace.id]),
      /cmq_source_documents_workspace_fk|foreign key|violates/i,
      'the database refuses to destroy uploaded content as a side effect'
    );
    const workspaces = await count('SELECT count(*)::int AS n FROM workspaces WHERE id = $1', [made.workspace.id]);
    assert.equal(workspaces, 1, 'the workspace itself is still there');
    const document = await dataSource.query(
      'SELECT id, workspace_id, pages FROM cmq_source_documents WHERE id = $1',
      [made.document.id]
    );
    assert.equal(document.length, 1, 'the document survives the refused delete');
    assert.equal(document[0].workspace_id, made.workspace.id, 'and keeps its workspace');
    assert.match(JSON.stringify(document[0].pages), /نیروی/, 'and its extracted page text is intact');
  });

  await t.test('once its documents are deleted deliberately, a workspace takes its review sessions and approvals with it', async () => {
    const made = await fixture('workspace-cascade');
    await dataSource.query('DELETE FROM cmq_source_documents WHERE workspace_id = $1', [made.workspace.id]);
    await dataSource.query('DELETE FROM workspaces WHERE id = $1', [made.workspace.id]);
    for (const [table, column] of [
      ['cmq_import_reviews', 'workspace_id'],
      ['cmq_import_approvals', 'workspace_id']
    ] as Array<[string, string]>) {
      const left = await count(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [made.workspace.id]);
      assert.equal(left, 0, `${table} keeps no row of the deleted workspace`);
    }
    const orphans = await count(ORPHAN_COUNT_SQL);
    assert.equal(orphans, 0, 'no CMQ row references a parent that is gone');
  });

  // ------------------------------------------------------- orphan quarantine
  // The keeper fixture exists before the undo and must come out of the repair
  // exactly as it went in; the orphan ids are reused by the idempotency test
  // that follows.
  const keeper = await fixture('keeper');
  const keeperDocumentBefore = await dataSource.query(
    `SELECT id, workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count,
            extraction_status, extraction_reason, empty_pages, pages, char_count, created_at
       FROM cmq_source_documents WHERE id = $1`,
    [keeper.document.id]
  );
  const keeperReviewBefore = await dataSource.query(
    `SELECT id, workspace_id, teacher_id, source_file, status, imported_count, expires_at, created_at, updated_at
       FROM cmq_import_reviews WHERE id = $1`,
    [keeper.review.id]
  );
  const keeperApprovalBefore = await dataSource.query(
    `SELECT id, review_id, workspace_id, teacher_id, draft_key, content_hash, position, approved_at, consumed_at
       FROM cmq_import_approvals WHERE id = $1`,
    [keeper.approval.id]
  );
  const keeperSnapshot = async () =>
    Promise.all([
      dataSource.query(
        `SELECT id, workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count,
                extraction_status, extraction_reason, empty_pages, pages, char_count, created_at
           FROM cmq_source_documents WHERE id = $1`,
        [keeper.document.id]
      ),
      dataSource.query(
        `SELECT id, workspace_id, teacher_id, source_file, status, imported_count, expires_at, created_at, updated_at
           FROM cmq_import_reviews WHERE id = $1`,
        [keeper.review.id]
      ),
      dataSource.query(
        `SELECT id, review_id, workspace_id, teacher_id, draft_key, content_hash, position, approved_at, consumed_at
           FROM cmq_import_approvals WHERE id = $1`,
        [keeper.approval.id]
      )
    ]);

  const ORPHAN_PAGE_TEXT = 'متن استخراج‌شده صفحه سندی که به کارگاه موجودی اشاره نمی‌کند.';
  let orphanReviewId = '';
  let orphanDocumentId = '';
  let orphanDocumentHash = '';
  let orphanApprovalNoReviewId = '';
  let orphanApprovalNoWorkspaceId = '';

  /**
   * Rolls back to the source-document migration, undoing the integrity
   * constraints and everything applied after them — the state a drifted
   * database is in, and the state the repair migration has to cope with. The
   * registry migration is newer than the constraints, so one
   * `undoLastMigration` no longer reaches them.
   */
  async function undoThroughIntegrityConstraints(): Promise<string[]> {
    const undone: string[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const last = await dataSource.query('SELECT name FROM migrations ORDER BY id DESC LIMIT 1');
      const name = String(last[0]?.name || '');
      if (!name || name === 'CmqSourceDocuments1700000004300') return undone;
      await dataSource.undoLastMigration({ transaction: 'each' });
      undone.push(name);
    }
    throw new Error('could not roll back to the source-document migration');
  }

  /**
   * (Re-)insert the four orphans directly, with no foreign keys in the way. An
   * empty id means "mint one"; a known id means the idempotency run re-creates
   * exactly the row that was quarantined before.
   */
  async function insertOrphans() {
    const [orphanReview] = await dataSource.query(
      `INSERT INTO cmq_import_reviews (id, workspace_id, teacher_id, source_file, expires_at)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), gen_random_uuid(), $2, 'orphan-review.pdf', now() + interval '1 hour')
       RETURNING id`,
      [orphanReviewId || null, keeper.user.id]
    );
    orphanReviewId = orphanReview.id;
    orphanDocumentHash = randomBytes(32).toString('hex');
    const [orphanDocument] = await dataSource.query(
      `INSERT INTO cmq_source_documents (id, workspace_id, uploaded_by, file_name, file_hash, page_count, extraction_status, pages)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), gen_random_uuid(), $2, 'orphan-document.pdf', $3, 1, 'complete', $4::jsonb)
       RETURNING id`,
      [orphanDocumentId || null, keeper.user.id, orphanDocumentHash, JSON.stringify([{ page: 1, text: ORPHAN_PAGE_TEXT }])]
    );
    orphanDocumentId = orphanDocument.id;
    const [orphanApprovalNoReview] = await dataSource.query(
      `INSERT INTO cmq_import_approvals (id, review_id, workspace_id, teacher_id, draft_key, content_hash)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), gen_random_uuid(), $2, $3, 'orphan-no-review', $4) RETURNING id`,
      [orphanApprovalNoReviewId || null, keeper.workspace.id, keeper.user.id, 'c'.repeat(64)]
    );
    orphanApprovalNoReviewId = orphanApprovalNoReview.id;
    const [orphanApprovalNoWorkspace] = await dataSource.query(
      `INSERT INTO cmq_import_approvals (id, review_id, workspace_id, teacher_id, draft_key, content_hash)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, gen_random_uuid(), $3, 'orphan-no-workspace', $4) RETURNING id`,
      [orphanApprovalNoWorkspaceId || null, keeper.review.id, keeper.user.id, 'd'.repeat(64)]
    );
    orphanApprovalNoWorkspaceId = orphanApprovalNoWorkspace.id;
  }

  await t.test('the quarantine run archives and deletes every orphan without touching a valid row', async () => {
    // Remove the integrity migration's constraints so the orphans can be
    // inserted directly — exactly the state a drifted database is in.
    await undoThroughIntegrityConstraints();

    await insertOrphans();

    // A valid review session, grounded in the orphan document through a
    // workspace that does exist: the lossless repair must clear that reference
    // before the document is quarantined, so the session is not left dangling.
    const [groundedReview] = await dataSource.query(
      `INSERT INTO cmq_import_reviews (workspace_id, teacher_id, source_file, source_document_id, expires_at)
       VALUES ($1, $2, 'grounded.pdf', $3, now() + interval '1 hour') RETURNING id`,
      [keeper.workspace.id, keeper.user.id, orphanDocumentId]
    );

    const orphanCountBefore = await count(ORPHAN_COUNT_SQL);
    assert.equal(orphanCountBefore, 4, 'the four orphans are all that is wrong with the data');

    // The repair must complete instead of aborting, and re-apply only what was
    // rolled back — the constraints, the registry that builds on them, and the
    // answer confirmations that follow it.
    const applied = await dataSource.runMigrations({ transaction: 'each' });
    assert.deepEqual(
      applied.map((migration: any) => migration.name),
      [
        'CmqIntegrityConstraints1700000004400',
        'CmqQuestionRegistry1700000004500',
        'CmqAnswerConfirmations1700000004600',
        'CmqAnswerConfirmationIntegrity1700000004700'
      ],
      'the migrations complete and are the only ones re-applied'
    );

    // The orphans are gone from their tables...
    assert.equal(
      await count(ORPHAN_COUNT_SQL),
      0,
      'no CMQ row references a parent that is gone any more'
    );
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_import_reviews WHERE id = $1', [orphanReviewId]),
      0,
      'the orphan review is deleted'
    );
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_source_documents WHERE id = $1', [orphanDocumentId]),
      0,
      'the orphan document is deleted'
    );
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_import_approvals WHERE id IN ($1, $2)', [
        orphanApprovalNoReviewId,
        orphanApprovalNoWorkspaceId
      ]),
      0,
      'both orphan approvals are deleted'
    );

    // ...but each one is in the archive, whole, with the reason it was put there.
    const archive = await dataSource.query(
      `SELECT table_name, row_id, reason, payload, quarantined_at
         FROM cmq_orphan_archive
        WHERE row_id IN ($1, $2, $3, $4)
        ORDER BY table_name, row_id`,
      [orphanReviewId, orphanDocumentId, orphanApprovalNoReviewId, orphanApprovalNoWorkspaceId]
    );
    assert.equal(archive.length, 4, 'every orphan was archived');
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_orphan_archive'),
      4,
      'and nothing else was'
    );
    const byRow: Map<string, any> = new Map(archive.map((row: any) => [row.row_id, row]));

    const archivedReview = byRow.get(orphanReviewId);
    assert.equal(archivedReview.table_name, 'cmq_import_reviews');
    assert.equal(archivedReview.reason, 'workspace_missing');
    assert.equal(archivedReview.payload.id, orphanReviewId, 'the payload holds the whole row');
    assert.notEqual(archivedReview.payload.workspace_id, keeper.workspace.id, 'the archived workspace is the missing one');
    assert.equal(archivedReview.payload.teacher_id, keeper.user.id);
    assert.equal(archivedReview.payload.source_file, 'orphan-review.pdf');
    assert.ok(archivedReview.quarantined_at instanceof Date, 'the archive records when it quarantined the row');
    const reviewColumns = await dataSource.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'cmq_import_reviews' ORDER BY ordinal_position`
    );
    for (const column of reviewColumns) {
      assert.ok(column.column_name in archivedReview.payload, `the payload holds ${column.column_name}`);
    }

    const archivedDocument = byRow.get(orphanDocumentId);
    assert.equal(archivedDocument.table_name, 'cmq_source_documents');
    assert.equal(archivedDocument.reason, 'workspace_missing');
    assert.equal(archivedDocument.payload.file_name, 'orphan-document.pdf');
    assert.equal(archivedDocument.payload.file_hash, orphanDocumentHash);
    assert.equal(archivedDocument.payload.uploaded_by, keeper.user.id);
    assert.equal(archivedDocument.payload.pages[0].text, ORPHAN_PAGE_TEXT, 'the extracted page text is preserved');
    const documentColumns = await dataSource.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'cmq_source_documents' ORDER BY ordinal_position`
    );
    for (const column of documentColumns) {
      assert.ok(column.column_name in archivedDocument.payload, `the payload holds ${column.column_name}`);
    }

    const archivedApprovalNoReview = byRow.get(orphanApprovalNoReviewId);
    assert.equal(archivedApprovalNoReview.table_name, 'cmq_import_approvals');
    assert.equal(archivedApprovalNoReview.reason, 'review_missing');
    assert.equal(archivedApprovalNoReview.payload.draft_key, 'orphan-no-review');

    const archivedApprovalNoWorkspace = byRow.get(orphanApprovalNoWorkspaceId);
    assert.equal(archivedApprovalNoWorkspace.table_name, 'cmq_import_approvals');
    assert.equal(archivedApprovalNoWorkspace.reason, 'workspace_missing');
    assert.equal(archivedApprovalNoWorkspace.payload.draft_key, 'orphan-no-workspace');

    // The lossless repair ran before the quarantine deletes: the valid session
    // that named the orphan document lost only the reference.
    const grounded = await dataSource.query(
      'SELECT source_document_id, workspace_id, teacher_id FROM cmq_import_reviews WHERE id = $1',
      [groundedReview.id]
    );
    assert.equal(grounded.length, 1, 'the valid grounded session survives');
    assert.equal(grounded[0].source_document_id, null, 'and is not left dangling by the quarantined document');

    // No valid row was touched, and the constraints came back exactly as
    // documented (a re-run converges on the definitions, not on stale ones).
    const [keeperDocument, keeperReview, keeperApproval] = await keeperSnapshot();
    assert.deepEqual(keeperDocument, keeperDocumentBefore, 'the keeper document is unchanged');
    assert.deepEqual(keeperReview, keeperReviewBefore, 'the keeper review is unchanged');
    assert.deepEqual(keeperApproval, keeperApprovalBefore, 'the keeper approval is unchanged');
    const workspaceFk = await dataSource.query(
      `SELECT confdeltype FROM pg_constraint WHERE conname = 'cmq_source_documents_workspace_fk'`
    );
    assert.equal(workspaceFk[0].confdeltype, 'r', 'the re-applied document/workspace key is the RESTRICT one');
  });

  await t.test('a second repair over the same orphans archives nothing new', async () => {
    const archiveBefore = await dataSource.query(
      `SELECT table_name, row_id, reason, payload, quarantined_at::text AS quarantined_at
         FROM cmq_orphan_archive ORDER BY table_name, row_id`
    );
    assert.equal(archiveBefore.length, 4, 'the first repair left four archived rows');

    await undoThroughIntegrityConstraints();
    // The same four orphans, with the same ids, drift in again — the archive's
    // unique key and its ON CONFLICT DO NOTHING must keep them from being
    // archived (or counted) a second time.
    await insertOrphans();

    const applied = await dataSource.runMigrations({ transaction: 'each' });
    assert.deepEqual(
      applied.map((migration: any) => migration.name),
      [
        'CmqIntegrityConstraints1700000004400',
        'CmqQuestionRegistry1700000004500',
        'CmqAnswerConfirmations1700000004600',
        'CmqAnswerConfirmationIntegrity1700000004700'
      ],
      'the second repair completes too'
    );

    const archiveAfter = await dataSource.query(
      `SELECT table_name, row_id, reason, payload, quarantined_at::text AS quarantined_at
         FROM cmq_orphan_archive ORDER BY table_name, row_id`
    );
    assert.deepEqual(archiveAfter, archiveBefore, 'the archive is exactly what it was, duplicates included nowhere');
    const duplicates = await dataSource.query(
      `SELECT count(*)::int AS n, count(DISTINCT (table_name, row_id))::int AS d FROM cmq_orphan_archive`
    );
    assert.equal(duplicates[0].n, duplicates[0].d, 'no (table, row) pair is archived twice');
    assert.equal(await count(ORPHAN_COUNT_SQL), 0, 'and the live tables hold no orphan any more');
    assert.equal(
      await count('SELECT count(*)::int AS n FROM cmq_source_documents WHERE id = $1', [orphanDocumentId]),
      0,
      'the re-inserted orphan document is deleted again'
    );

    const [keeperDocument, keeperReview, keeperApproval] = await keeperSnapshot();
    assert.deepEqual(keeperDocument, keeperDocumentBefore, 'the keeper document is still unchanged');
    assert.deepEqual(keeperReview, keeperReviewBefore, 'the keeper review is still unchanged');
    assert.deepEqual(keeperApproval, keeperApprovalBefore, 'the keeper approval is still unchanged');
  });

  await t.test('the import-approval rollback gate refuses and then proceeds when acknowledged', async () => {
    await admin.query(`CREATE DATABASE ${GATE_DB_NAME}`);
    let gate = buildDataSource(withDatabase(BASE_URL, GATE_DB_NAME));
    try {
      await gate.initialize();
      await gate.runMigrations({ transaction: 'each' });
      const [user] = await gate.query(
        `INSERT INTO users (name, email, password_hash) VALUES ('Gate owner', 'gate@example.test', 'x') RETURNING id`
      );
      const [workspace] = await gate.query(
        `INSERT INTO workspaces (name, slug, owner_user_id) VALUES ('Gate', 'gate-workspace', $1) RETURNING id`,
        [user.id]
      );
      const [review] = await gate.query(
        `INSERT INTO cmq_import_reviews (workspace_id, teacher_id, source_file, expires_at)
         VALUES ($1, $2, 'gate.pdf', now() + interval '1 hour') RETURNING id`,
        [workspace.id, user.id]
      );
      await gate.query(
        `INSERT INTO cmq_import_approvals (review_id, workspace_id, teacher_id, draft_key, content_hash)
         VALUES ($1, $2, $3, 'q-1', $4)`,
        [review.id, workspace.id, user.id, 'e'.repeat(64)]
      );

      // A populated rollback stops with an actionable message and changes
      // nothing: the count queries and the guard run before any DROP.
      const migration = new CmqImportApproval1700000003400();
      let runner = gate.createQueryRunner();
      await assert.rejects(
        () => migration.down(runner),
        (error: Error) => {
          assert.match(error.message, /Refusing to roll back the CMQ import-approval migration/);
          assert.match(error.message, /1 review session\(s\) and 1 approval\(s\)/, 'the message names the counts');
          assert.match(error.message, /pg_dump --table=cmq_import_reviews --table=cmq_import_approvals/);
          assert.match(error.message, /ALTER DATABASE <database> SET cmq\.allow_destructive_rollback = 'on'/);
          assert.match(error.message, /Nothing was changed by this attempt\./);
          return true;
        },
        'a populated rollback stops with an actionable message and changes nothing'
      );
      await runner.release();
      const tablesAfterRefusal = await gate.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name IN ('cmq_import_reviews', 'cmq_import_approvals')`
      );
      assert.equal(tablesAfterRefusal.length, 2, 'a refused rollback drops nothing');
      const [countsAfterRefusal] = await gate.query(
        `SELECT (SELECT count(*)::int FROM cmq_import_reviews) AS reviews,
                (SELECT count(*)::int FROM cmq_import_approvals) AS approvals`
      );
      assert.equal(countsAfterRefusal.reviews, 1, 'every review session survives');
      assert.equal(countsAfterRefusal.approvals, 1, 'every approval survives');

      // The operator acknowledges the loss for this database, in a fresh
      // connection pool, exactly as the message tells them to.
      await gate.query(`ALTER DATABASE "${GATE_DB_NAME}" SET cmq.allow_destructive_rollback = 'on'`);
      await gate.destroy();
      gate = buildDataSource(withDatabase(BASE_URL, GATE_DB_NAME));
      await gate.initialize();

      // The answer-confirmation keys are newer than the tables they reference, so
      // an operator undoing the import-approval migration has to undo them first —
      // the same order the chain applies them in. `DROP TABLE cmq_import_reviews`
      // is otherwise refused because a foreign key depends on it.
      runner = gate.createQueryRunner();
      await new CmqAnswerConfirmationIntegrity1700000004700().down(runner);
      await runner.release();

      runner = gate.createQueryRunner();
      await migration.down(runner);
      await runner.release();
      const tablesAfterRollback = await gate.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name IN ('cmq_import_reviews', 'cmq_import_approvals')`
      );
      assert.equal(tablesAfterRollback.length, 0, 'the acknowledged rollback removes both tables');
    } finally {
      if (gate.isInitialized) await gate.destroy();
      await admin.query(`DROP DATABASE IF EXISTS "${GATE_DB_NAME}" WITH (FORCE)`);
    }
  });

  await t.test('rolling back the source-document migration refuses to destroy uploaded text', async () => {
    const made = await fixture('rollback');
    const documentsBefore = await count('SELECT count(*)::int AS n FROM cmq_source_documents');
    assert.ok(documentsBefore > 0, 'the database is populated');

    // Undo everything applied after the source-document migration first: the
    // source-document rollback is the one under test here.
    await undoThroughIntegrityConstraints();

    await assert.rejects(
      () => dataSource.undoLastMigration({ transaction: 'each' }),
      /Refusing to roll back the CMQ source-document migration/,
      'a populated rollback stops with an actionable message'
    );
    const stillThere = await count('SELECT count(*)::int AS n FROM cmq_source_documents');
    assert.equal(stillThere, documentsBefore, 'a refused rollback destroys nothing');
    const page = await dataSource.query('SELECT pages FROM cmq_source_documents WHERE id = $1', [made.document.id]);
    assert.equal(page.length, 1, 'the extracted page text is still there');
    assert.match(JSON.stringify(page[0].pages), /نیروی/, 'and it is the real text');
    const reviewStillBound = await dataSource.query(
      'SELECT source_document_id FROM cmq_import_reviews WHERE id = $1',
      [made.review.id]
    );
    assert.equal(reviewStillBound[0].source_document_id, made.document.id, 'the session still names its document');

    // The operator acknowledges the loss for this database, in a fresh
    // connection pool, exactly as the message tells them to.
    await dataSource.query(`ALTER DATABASE "${DB_NAME}" SET cmq.allow_destructive_rollback = 'on'`);
    await dataSource.destroy();
    dataSource = buildDataSource(testUrl);
    await dataSource.initialize();

    await dataSource.undoLastMigration({ transaction: 'each' });
    const table = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'cmq_source_documents'`
    );
    assert.equal(table.length, 0, 'the acknowledged rollback removes the table');

    // And the chain re-applies cleanly on the rolled-back database.
    const reapplied = await dataSource.runMigrations({ transaction: 'each' });
    assert.deepEqual(
      reapplied.map((migration: any) => migration.name),
      [
        'CmqSourceDocuments1700000004300',
        'CmqIntegrityConstraints1700000004400',
        'CmqQuestionRegistry1700000004500',
        'CmqAnswerConfirmations1700000004600',
        'CmqAnswerConfirmationIntegrity1700000004700'
      ],
      'the five migrations are the ones re-applied'
    );
    const constraints = await dataSource.query(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'cmq_%_fk'`
    );
    // Eight keys from the integrity migration, the registry's workspace key and
    // the three answer-confirmation keys.
    assert.equal(constraints[0].n, 12, 'and their foreign keys come back with them');
  });
});
