import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { buildDataSource } from '../database/data-source';
import { undoMigrationsNewerThan } from './helpers';

/**
 * Rollback of the two migrations this audit changed.
 *
 * Both `down()` methods used to abort in the middle of a rollback:
 *
 *  - `ExactExamPoints.down()` narrowed `exam_questions.points` back to
 *    numeric(8,2) and died on a score the narrower type cannot hold, naming no
 *    row and no cause;
 *  - `AccountsAndIdentity.down()` restored the old status domains while rows
 *    were still `pending`/`rejected`, so the ALTER failed on the first such
 *    account and the rollback could not complete at all.
 *
 * Each case is exercised as a real rollback — TypeORM's own undo, then the
 * chain re-applied — on a throwaway database, never against a deployment one.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'rollback-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'rollback-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_migrollback_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('the audited migrations roll back and re-apply without losing rows', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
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

  const dataSource = buildDataSource(testUrl);
  await dataSource.initialize();
  t.after(async () => {
    await dataSource.destroy();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });
  await dataSource.runMigrations({ transaction: 'each' });

  // ------------------------------------------------------------- fixtures
  const [user] = await dataSource.query(
    `INSERT INTO users (name, email, password_hash) VALUES ('Rollback Owner', 'rollback.owner@example.test', 'x')
     RETURNING id`
  );
  const [workspace] = await dataSource.query(
    `INSERT INTO workspaces (name, slug, owner_user_id) VALUES ('Rollback', 'rollback-workspace', $1) RETURNING id`,
    [user.id]
  );
  const [question] = await dataSource.query(
    `INSERT INTO questions (workspace_id, type, payload) VALUES ($1, 'mcq', '{}'::jsonb) RETURNING id`,
    [workspace.id]
  );
  const [exam] = await dataSource.query(
    `INSERT INTO exams (workspace_id, title) VALUES ($1, 'Rollback exam') RETURNING id`,
    [workspace.id]
  );
  const [examQuestion] = await dataSource.query(
    `INSERT INTO exam_questions (exam_id, question_id, position, points) VALUES ($1, $2, 0, 250.5) RETURNING id`,
    [exam.id, question.id]
  );

  const pointsColumn = async () =>
    (
      await dataSource.query(
        `SELECT data_type, numeric_precision, numeric_scale FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'exam_questions' AND column_name = 'points'`
      )
    )[0];
  const pointsOf = async () =>
    Number(
      (await dataSource.query(`SELECT points::text AS points FROM exam_questions WHERE id = $1`, [examQuestion.id]))[0]
        .points
    );

  // -------------------------------------------------- ExactExamPoints.down()

  const exactType = await pointsColumn();
  assert.equal(exactType.numeric_precision, null, 'the exact-score migration removed the precision');

  // A score the old numeric(8,2) cannot represent blocks the rollback with an
  // actionable message instead of aborting halfway through the ALTER.
  await dataSource.query(`UPDATE exam_questions SET points = 1500000 WHERE id = $1`, [examQuestion.id]);
  await undoMigrationsNewerThan(dataSource, 'ExactExamPoints1700000001000');
  await assert.rejects(
    () => dataSource.undoLastMigration({ transaction: 'each' }),
    /ExactExamPoints cannot be rolled back: 1 exam question/,
    'the guard names the cause before the ALTER can fail'
  );
  assert.deepEqual(await pointsColumn(), exactType, 'a refused rollback leaves the column untouched');
  assert.equal(await pointsOf(), 1500000, 'and leaves the row untouched');

  // Once the score fits, the rollback completes and the value is preserved.
  await dataSource.query(`UPDATE exam_questions SET points = 250.5 WHERE id = $1`, [examQuestion.id]);
  await dataSource.undoLastMigration({ transaction: 'each' });
  const narrowed = await pointsColumn();
  assert.equal(narrowed.numeric_precision, 8, 'down restores numeric(8,2)');
  assert.equal(narrowed.numeric_scale, 2);
  assert.equal(await pointsOf(), 250.5, 'the score survives the narrowing');

  await dataSource.runMigrations({ transaction: 'each' });
  const widened = await pointsColumn();
  assert.equal(widened.numeric_precision, null, 're-applying restores the exact numeric type');
  assert.equal(await pointsOf(), 250.5, 'the score survives the round trip');

  // --------------------------------------------- AccountsAndIdentity.down()

  // The states the rollback used to choke on: a pending workspace and a
  // rejected account, both legal while this migration is applied.
  await dataSource.query(`UPDATE workspaces SET status = 'pending' WHERE id = $1`, [workspace.id]);
  await dataSource.query(`UPDATE users SET status = 'rejected' WHERE id = $1`, [user.id]);

  const counts = async () =>
    (
      await dataSource.query(
        `SELECT
           (SELECT count(*)::int FROM users) AS users,
           (SELECT count(*)::int FROM workspaces) AS workspaces,
           (SELECT count(*)::int FROM questions) AS questions,
           (SELECT count(*)::int FROM exam_questions) AS exam_questions`
      )
    )[0];
  const before = await counts();

  await undoMigrationsNewerThan(dataSource, 'AccountsAndIdentity1700000001200');
  // This is the regression: with a pending/rejected row present, down() used
  // to fail and leave the rollback impossible.
  await dataSource.undoLastMigration({ transaction: 'each' });

  const droppedColumns = await dataSource.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
        AND column_name IN ('rejection_reason','approved_at','approved_by','deleted_at')`
  );
  assert.equal(droppedColumns.length, 0, 'down removes the columns it added');

  const pendingWorkspace = await dataSource.query(`SELECT status FROM workspaces WHERE id = $1`, [workspace.id]);
  assert.equal(pendingWorkspace[0].status, 'archived', 'a pending workspace is normalised, not deleted');
  const rejectedUser = await dataSource.query(`SELECT status FROM users WHERE id = $1`, [user.id]);
  assert.equal(rejectedUser[0].status, 'suspended', 'a rejected account is normalised, not deleted');
  assert.deepEqual(await counts(), before, 'no row is lost by the rollback');

  await dataSource.runMigrations({ transaction: 'each' });
  const restoredColumns = await dataSource.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
        AND column_name IN ('rejection_reason','approved_at','approved_by','deleted_at')`
  );
  assert.equal(restoredColumns.length, 4, 're-applying restores the columns');
  assert.deepEqual(await counts(), before, 'no row is lost by the re-application');
  const afterReapply = await dataSource.query(`SELECT status FROM users WHERE id = $1`, [user.id]);
  assert.equal(afterReapply[0].status, 'suspended', 'the normalised state stays valid after re-applying');
});
