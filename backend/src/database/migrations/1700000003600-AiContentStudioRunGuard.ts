import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 36 — Content Studio run ownership and idempotency.
 *
 * Purely additive:
 *  - `ai_content_requests.run_token` / `run_started_at` give each generation
 *    attempt an ownership token and lease so two processes can never continue
 *    the same request concurrently (the claim is a conditional UPDATE inside a
 *    row-locked transaction).
 *  - `ai_content_questions.content_hash` plus a unique `(request_id, content_hash)`
 *    index makes retries idempotent: the same generated question cannot be
 *    inserted twice for one request. Existing rows keep NULL and never conflict.
 */
export class AiContentStudioRunGuard1700000003600 implements MigrationInterface {
  name = 'AiContentStudioRunGuard1700000003600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE ai_content_requests ADD COLUMN IF NOT EXISTS run_token uuid`);
    await q.query(`ALTER TABLE ai_content_requests ADD COLUMN IF NOT EXISTS run_started_at timestamptz`);
    await q.query(`ALTER TABLE ai_content_questions ADD COLUMN IF NOT EXISTS content_hash varchar(64)`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS ai_content_questions_request_hash_uq
         ON ai_content_questions (request_id, content_hash)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS ai_content_questions_request_hash_uq`);
    await q.query(`ALTER TABLE ai_content_questions DROP COLUMN IF EXISTS content_hash`);
    await q.query(`ALTER TABLE ai_content_requests DROP COLUMN IF EXISTS run_started_at`);
    await q.query(`ALTER TABLE ai_content_requests DROP COLUMN IF EXISTS run_token`);
  }
}
