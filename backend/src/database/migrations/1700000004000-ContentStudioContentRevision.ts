import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 40 — independent content revision for sources.
 *
 * `permission_revision` tracks license/rights/active changes; this migration
 * adds a separate `content_revision` for changes to extracted source content
 * (page text, headings, scanned flags, reprocessing and version replacement).
 * Send leases record both revisions, and generation re-checks both immediately
 * before the provider call and before persisting the result.
 *
 * Purely additive and backward-compatible:
 *  - existing sources start at content_revision = 1;
 *  - existing request-source rows are backfilled from their source;
 *  - existing send leases default to 1 (they are short-lived and expire on
 *    their own);
 *  - no license right is changed or enabled by this migration.
 */
export class ContentStudioContentRevision1700000004000 implements MigrationInterface {
  name = 'ContentStudioContentRevision1700000004000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS content_revision bigint NOT NULL DEFAULT 1`
    );
    await q.query(
      `UPDATE educational_sources SET content_revision = 1 WHERE content_revision IS NULL OR content_revision < 1`
    );
    await q.query(
      `ALTER TABLE ai_content_request_sources ADD COLUMN IF NOT EXISTS content_revision bigint`
    );
    await q.query(`
      UPDATE ai_content_request_sources rs
         SET content_revision = s.content_revision
        FROM educational_sources s
       WHERE rs.source_id = s.id AND rs.content_revision IS NULL
    `);
    await q.query(
      `ALTER TABLE source_send_leases ADD COLUMN IF NOT EXISTS content_revision bigint NOT NULL DEFAULT 1`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS educational_source_content_revision_idx
         ON educational_sources (content_revision)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS educational_source_content_revision_idx`);
    await q.query(`ALTER TABLE source_send_leases DROP COLUMN IF EXISTS content_revision`);
    await q.query(`ALTER TABLE ai_content_request_sources DROP COLUMN IF EXISTS content_revision`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS content_revision`);
  }
}
