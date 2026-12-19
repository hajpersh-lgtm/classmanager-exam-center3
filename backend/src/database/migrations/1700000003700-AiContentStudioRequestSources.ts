import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 37 — multi-source provenance for Content Studio.
 *
 * Purely additive:
 *  - `ai_content_request_sources` records every source attached to a generation
 *    request, in the exact order selected, together with the page range used
 *    for that source. A request keeps `ai_content_requests.source_id` as the
 *    first source for backwards compatibility, while the join table is the
 *    authoritative provenance list.
 *  - Existing single-source requests are backfilled into the join table so
 *    continuation and question attribution work identically for old rows.
 *  - `ai_content_questions.source_id` already exists; the index added here
 *    keeps per-source question lookups fast.
 */
export class AiContentStudioRequestSources1700000003700 implements MigrationInterface {
  name = 'AiContentStudioRequestSources1700000003700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_request_sources (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id uuid NOT NULL,
        source_id uuid NOT NULL,
        position int NOT NULL DEFAULT 0,
        page_from int,
        page_to int,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ai_content_request_sources_request_source_uq UNIQUE (request_id, source_id)
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_content_request_sources_request_idx
         ON ai_content_request_sources (request_id, position)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_content_request_sources_source_idx
         ON ai_content_request_sources (source_id)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS ai_content_questions_source_idx
         ON ai_content_questions (source_id)`
    );

    // Backfill existing single-source requests without touching any question.
    await q.query(`
      INSERT INTO ai_content_request_sources (request_id, source_id, position, page_from, page_to)
      SELECT id, source_id, 0, page_from, page_to
        FROM ai_content_requests
       WHERE source_id IS NOT NULL
      ON CONFLICT (request_id, source_id) DO NOTHING
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS ai_content_questions_source_idx`);
    await q.query(`DROP TABLE IF EXISTS ai_content_request_sources`);
  }
}
