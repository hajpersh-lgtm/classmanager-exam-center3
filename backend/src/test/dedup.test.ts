import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { TestContext } from './helpers';
import { DedupService } from '../modules/dedup/dedup.service';

/**
 * Duplicate detection — the earliest published row of a content hash is the
 * original, whatever order the rows are inspected in.
 *
 * Proven here against real PostgreSQL:
 *
 *  - a scan can never flip the original into a duplicate of its own later
 *    copy: the earliest row stays public and the newer one is withdrawn;
 *  - the same decision holds one row at a time (the publish path): inspecting
 *    the earliest row reports the later copies instead of an original;
 *  - identical timestamps fall back to the row id, deterministically;
 *  - a grouped true/false question is identified by its statements too: one
 *    shared instruction line is not a duplicate, the same claims are;
 *  - withdrawal only: no row is ever deleted or merged.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'dedup-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'dedup-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_dedup_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('dedup — the earliest published row stays canonical regardless of scan order', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
  // The suite resets a whole schema, so it runs on its own throwaway database:
  // the runner executes test files in parallel, and a shared database would let
  // another file drop the schema underneath this one.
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

  const { prepareDatabase, startApp } = await import('./helpers');
  await prepareDatabase();
  const ctx: TestContext = await startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });
  const dedup = ctx.app.get(DedupService);
  const db = ctx.dataSource;

  // A workspace owns the questions; nothing else is needed for dedup.
  const workspaceId = randomUUID();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)`, [
    workspaceId,
    'فضای آزمون تکرار',
    'dedup-' + workspaceId.slice(0, 8)
  ]);

  // Questions published before duplicate detection existed can hold the same
  // content hash. The original is the earlier row; the scan walks newest first,
  // so the original is always the row inspected last.
  const original = randomUUID();
  const copy = randomUUID();
  const payload = { type: 'mcq', text: 'پایتخت ایران کجاست؟', options: ['تهران', 'شیراز', 'تبریز'], correct: 0 };
  const hash = dedup.questionHash(payload);
  const insertQuestion = `
    INSERT INTO questions (id, workspace_id, type, payload, search_text, status, visibility, publish_status,
                           publication_state, content_hash, shared_at, created_at)
    VALUES ($1, $2, 'mcq', $3, $4, 'active', 'shared', 'published', 'active', $5, $6, $6)`;
  await db.query(insertQuestion, [original, workspaceId, payload, 'پایتخت ایران', hash, '2024-01-02T03:04:05.000Z']);
  await db.query(insertQuestion, [copy, workspaceId, payload, 'پایتخت ایران', hash, '2024-02-03T04:05:06.000Z']);

  // A second group with identical timestamps: the tie-break is the row id.
  const tiePayload = { type: 'tf', text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true };
  const tieHash = dedup.questionHash(tiePayload);
  const tieLow = '11111111-1111-1111-1111-111111111111';
  const tieHigh = '22222222-2222-2222-2222-222222222222';
  const insertTie = `
    INSERT INTO questions (id, workspace_id, type, payload, search_text, status, visibility, publish_status,
                           publication_state, content_hash, shared_at, created_at)
    VALUES ($1, $2, 'tf', $3, $4, 'active', 'shared', 'published', 'active', $5, $6, $6)`;
  await db.query(insertTie, [tieLow, workspaceId, tiePayload, 'آب در ۱۰۰ درجه', tieHash, '2024-03-04T05:06:07.000Z']);
  await db.query(insertTie, [tieHigh, workspaceId, tiePayload, 'آب در ۱۰۰ درجه', tieHash, '2024-03-04T05:06:07.000Z']);

  // A grouped true/false question: its statements are part of its content, so
  // one shared instruction line is not a duplicate, while the same claims are —
  // even when every row generated its own statement ids.
  const grouped = randomUUID();
  const groupedDifferent = randomUUID();
  const groupedCopy = randomUUID();
  const groupedPayload: any = {
    type: 'tf',
    text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
    correct: null,
    points: 2,
    statements: [
      { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
      { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 },
      { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
    ]
  };
  const groupedDifferentPayload = JSON.parse(JSON.stringify(groupedPayload));
  groupedDifferentPayload.statements[1].correct = true;
  const groupedCopyPayload = JSON.parse(JSON.stringify(groupedPayload));
  groupedCopyPayload.statements.forEach((row: any, index: number) => {
    row.id = 'stmt-' + (index + 1);
  });
  const insertGrouped = `
    INSERT INTO questions (id, workspace_id, type, payload, search_text, status, visibility, publish_status,
                           publication_state, content_hash, shared_at, created_at)
    VALUES ($1, $2, 'tf', $3, $4, 'active', 'shared', 'published', 'active', $5, $6, $6)`;
  await db.query(insertGrouped, [grouped, workspaceId, groupedPayload, 'درستی یا نادرستی', dedup.questionHash(groupedPayload), '2024-05-01T00:00:00.000Z']);
  await db.query(insertGrouped, [groupedDifferent, workspaceId, groupedDifferentPayload, 'درستی یا نادرستی', dedup.questionHash(groupedDifferentPayload), '2024-05-02T00:00:00.000Z']);
  await db.query(insertGrouped, [groupedCopy, workspaceId, groupedCopyPayload, 'درستی یا نادرستی', dedup.questionHash(groupedCopyPayload), '2024-05-03T00:00:00.000Z']);

  // ---------------------------------------------------------------- inspect
  // One row at a time (the publish path). The earliest row must not be
  // reported as the duplicate of its own later copy — the later copy is.
  const asOriginal = await dedup.inspect({
    kind: 'question',
    hash,
    text: 'پایتخت ایران',
    excludeId: original,
    selfCreatedAt: '2024-01-02T03:04:05.000Z',
    selfTitle: 'پایتخت ایران کجاست؟'
  });
  assert.equal(asOriginal.exact, null, 'the earliest row is never withdrawn');
  assert.deepEqual(
    asOriginal.later.map((row) => row.id),
    [copy],
    'the later copy is reported instead'
  );

  const asCopy = await dedup.inspect({
    kind: 'question',
    hash,
    text: 'پایتخت ایران',
    excludeId: copy,
    selfCreatedAt: '2024-02-03T04:05:06.000Z'
  });
  assert.ok(asCopy.exact, 'the newer row does have an original');
  assert.equal(asCopy.exact!.id, original);
  assert.equal(asCopy.later.length, 0);

  // ------------------------------------------------------------------ scan
  const report = await dedup.scan(null);
  assert.equal(report.questions, 7);
  assert.equal(report.withdrawn, 3, 'only the later copies are withdrawn');

  const rows: any[] = await db.query(
    `SELECT id, publication_state, canonical_question_id FROM questions WHERE id = ANY($1::uuid[])`,
    [[original, copy, tieLow, tieHigh, grouped, groupedDifferent, groupedCopy]]
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  // Withdraw-only: nothing was deleted or merged.
  assert.equal(rows.length, 7);
  assert.equal(byId.get(original).publication_state, 'active', 'the earliest row of the group stays public');
  assert.equal(byId.get(copy).publication_state, 'duplicate');
  assert.equal(byId.get(copy).canonical_question_id, original);
  assert.equal(byId.get(tieLow).publication_state, 'active', 'the lower id wins the timestamp tie');
  assert.equal(byId.get(tieHigh).publication_state, 'duplicate');
  assert.equal(byId.get(tieHigh).canonical_question_id, tieLow);
  // The grouped question: the same instruction line is not enough, the same
  // claims are, and the statement ids generated per row are not content.
  assert.equal(byId.get(grouped).publication_state, 'active', 'the earlier grouped question stays public');
  assert.equal(byId.get(groupedDifferent).publication_state, 'active', 'a different statement is a different question');
  assert.equal(byId.get(groupedCopy).publication_state, 'duplicate');
  assert.equal(byId.get(groupedCopy).canonical_question_id, grouped);

  // The audit trail holds one exact finding per withdrawn copy, pointing at
  // the row that stayed public.
  const findings: any[] = await db.query(
    `SELECT canonical_id, duplicate_id FROM content_duplicates WHERE kind = 'question' AND match_type = 'exact'`
  );
  assert.deepEqual(
    findings.map((row) => [row.canonical_id, row.duplicate_id]).sort(),
    [
      [original, copy],
      [tieLow, tieHigh],
      [grouped, groupedCopy]
    ].sort()
  );

  // A second scan changes nothing: the outcome is stable and idempotent.
  const second = await dedup.scan(null);
  assert.equal(second.withdrawn, 0);
  const after: any[] = await db.query(
    `SELECT id, publication_state FROM questions WHERE id = ANY($1::uuid[])`,
    [[original, copy, tieLow, tieHigh, grouped, groupedDifferent, groupedCopy]]
  );
  assert.deepEqual(
    after.map((row) => row.publication_state).sort(),
    ['active', 'active', 'active', 'active', 'duplicate', 'duplicate', 'duplicate']
  );
});