import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prepareDatabase, startApp, TestContext } from './helpers';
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
 *  - withdrawal only: no row is ever deleted or merged.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'dedup-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'dedup-national-code-encryption-key-2026';

test('dedup — the earliest published row stays canonical regardless of scan order', async (t) => {
  await prepareDatabase();
  const ctx: TestContext = await startApp();
  t.after(async () => {
    await ctx.app.close();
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
  assert.equal(report.questions, 4);
  assert.equal(report.withdrawn, 2, 'only the two later copies are withdrawn');

  const rows: any[] = await db.query(
    `SELECT id, publication_state, canonical_question_id FROM questions WHERE id = ANY($1::uuid[])`,
    [[original, copy, tieLow, tieHigh]]
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  // Withdraw-only: nothing was deleted or merged.
  assert.equal(rows.length, 4);
  assert.equal(byId.get(original).publication_state, 'active', 'the earliest row of the group stays public');
  assert.equal(byId.get(copy).publication_state, 'duplicate');
  assert.equal(byId.get(copy).canonical_question_id, original);
  assert.equal(byId.get(tieLow).publication_state, 'active', 'the lower id wins the timestamp tie');
  assert.equal(byId.get(tieHigh).publication_state, 'duplicate');
  assert.equal(byId.get(tieHigh).canonical_question_id, tieLow);

  // The audit trail holds one exact finding per withdrawn copy, pointing at
  // the row that stayed public.
  const findings: any[] = await db.query(
    `SELECT canonical_id, duplicate_id FROM content_duplicates WHERE kind = 'question' AND match_type = 'exact'`
  );
  assert.deepEqual(
    findings.map((row) => [row.canonical_id, row.duplicate_id]).sort(),
    [
      [original, copy],
      [tieLow, tieHigh]
    ].sort()
  );

  // A second scan changes nothing: the outcome is stable and idempotent.
  const second = await dedup.scan(null);
  assert.equal(second.withdrawn, 0);
  const after: any[] = await db.query(
    `SELECT id, publication_state FROM questions WHERE id = ANY($1::uuid[])`,
    [[original, copy, tieLow, tieHigh]]
  );
  assert.deepEqual(
    after.map((row) => row.publication_state).sort(),
    ['active', 'active', 'duplicate', 'duplicate']
  );
});