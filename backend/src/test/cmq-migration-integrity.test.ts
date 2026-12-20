import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { buildDataSource } from '../database/data-source';

/**
 * The CMQ grounding tables: referential integrity and a data-safe rollback.
 *
 * Two properties are proven here, on a real PostgreSQL server and a throwaway
 * database of this test's own:
 *
 *  1. The relationships migration 1700000004400 adds are enforced by the
 *     database, with the deletion behaviour it documents: a workspace takes its
 *     documents, review sessions and approvals with it; deleting a document
 *     leaves its review sessions readable but ungrounded; an approval can not
 *     outlive the session that issued it; and no orphaned row is left behind.
 *
 *  2. The rollback of the source-document migration (1700000004300) does not
 *     destroy a teacher's uploaded text by accident. On a populated database it
 *     refuses, leaves every row and the schema untouched, and only proceeds when
 *     the operator acknowledges the loss explicitly.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-migration-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-migration-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_integrity_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('CMQ grounding tables enforce their relationships and refuse a destructive rollback', async (t) => {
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
    assert.equal(behaviour.get('cmq_source_documents_workspace_fk'), 'c', 'a workspace takes its documents with it');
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

  await t.test('deleting a workspace removes its CMQ rows and leaves no orphans', async () => {
    const made = await fixture('workspace-delete');
    await dataSource.query('DELETE FROM workspaces WHERE id = $1', [made.workspace.id]);
    for (const [table, column] of [
      ['cmq_source_documents', 'workspace_id'],
      ['cmq_import_reviews', 'workspace_id'],
      ['cmq_import_approvals', 'workspace_id']
    ] as Array<[string, string]>) {
      const left = await count(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [made.workspace.id]);
      assert.equal(left, 0, `${table} keeps no row of the deleted workspace`);
    }
    const orphans = await count(
      `SELECT (
         (SELECT count(*) FROM cmq_source_documents d WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = d.workspace_id)) +
         (SELECT count(*) FROM cmq_import_reviews r WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id)) +
         (SELECT count(*) FROM cmq_import_approvals a WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews r WHERE r.id = a.review_id))
       )::int AS n`
    );
    assert.equal(orphans, 0, 'no CMQ row references a parent that is gone');
  });

  await t.test('rolling back the source-document migration refuses to destroy uploaded text', async () => {
    const made = await fixture('rollback');
    const documentsBefore = await count('SELECT count(*)::int AS n FROM cmq_source_documents');
    assert.ok(documentsBefore > 0, 'the database is populated');

    // Undo the newest migration (the foreign keys) first: the source-document
    // rollback is the one under test here.
    await dataSource.undoLastMigration({ transaction: 'each' });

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
      ['CmqSourceDocuments1700000004300', 'CmqIntegrityConstraints1700000004400'],
      'the two migrations are the ones re-applied'
    );
    const constraints = await dataSource.query(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'cmq_%_fk'`
    );
    assert.equal(constraints[0].n, 8, 'and their foreign keys come back with them');
  });
});
