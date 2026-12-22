import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 43 — the uploaded source document a CMQ review is
 * grounded in.
 *
 * Until now a question was matched against page text that travelled *inside* the
 * CMQ package. That proves nothing: the questions and their supposed evidence
 * arrive in the same ZIP, so a fabricated package can contain both. This table
 * holds what the server itself read from the file the teacher uploaded — the
 * SHA-256 of the exact bytes plus the extracted text of every page — and
 * `cmq_import_reviews.source_document_id` binds one review session to one such
 * document.
 *
 * Purely additive. Nothing is back-filled: a review opened before this version
 * has no document and simply grounds nothing, which is the honest state.
 *
 * Rollback policy (data-safe, see `docs/CMQ_STANDARD_SPEC.md` §12):
 *
 * The table holds the text the server extracted from files teachers uploaded,
 * and the columns it adds are the binding between a review session and that
 * document. Dropping them is not a schema-only operation — it destroys the only
 * copy of that extracted content, which the application can not rebuild from a
 * question row. `down()` therefore refuses to run while any document or any
 * review reference exists, unless the operator explicitly acknowledges the loss
 * with `cmq.allow_destructive_rollback = 'on'` for the session (or the database).
 * A refused rollback changes nothing: it runs in the migration's own transaction,
 * so the schema and every row are left exactly as they were.
 *
 * Before acknowledging, the operator must take a backup:
 *
 *   pg_dump --table=cmq_source_documents --table=cmq_import_reviews \
 *           --data-only <database> > cmq-source-documents-backup.sql
 *
 * Recovery is that file restored into the same schema (after re-running the
 * migrations up): the rows are keyed by their own uuid, so a restore puts every
 * document and review back where it was.
 */
export class CmqSourceDocuments1700000004300 implements MigrationInterface {
  name = 'CmqSourceDocuments1700000004300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS cmq_source_documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL,
        uploaded_by uuid NOT NULL,
        file_name varchar(200) NOT NULL DEFAULT '',
        file_hash varchar(64) NOT NULL,
        byte_size int NOT NULL DEFAULT 0,
        page_count int NOT NULL DEFAULT 0,
        extraction_status varchar(20) NOT NULL DEFAULT 'none',
        extraction_reason varchar(40),
        empty_pages jsonb NOT NULL DEFAULT '[]'::jsonb,
        pages jsonb NOT NULL DEFAULT '[]'::jsonb,
        char_count int NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT cmq_source_documents_workspace_hash_uq UNIQUE (workspace_id, file_hash)
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_source_documents_owner_idx
        ON cmq_source_documents (workspace_id, created_at DESC)
    `);
    await q.query(`
      ALTER TABLE cmq_import_reviews
      ADD COLUMN IF NOT EXISTS source_document_id uuid
    `);
    await q.query(`
      ALTER TABLE cmq_import_reviews
      ADD COLUMN IF NOT EXISTS source_claimed_hash varchar(64)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    // The rollback destroys data the application can not regenerate, so it is
    // refused unless the operator said so explicitly. Only a populated schema is
    // gated: an empty database (a fresh install, or the migration test's
    // throwaway one) rolls back exactly as before.
    const [{ documents }] = await q.query(
      `SELECT count(*)::int AS documents FROM cmq_source_documents`
    );
    const [{ reviews }] = await q.query(
      `SELECT count(*)::int AS reviews
         FROM cmq_import_reviews
        WHERE source_document_id IS NOT NULL OR source_claimed_hash IS NOT NULL`
    );
    if (Number(documents) > 0 || Number(reviews) > 0) {
      const [setting] = await q.query(
        `SELECT current_setting('cmq.allow_destructive_rollback', true) AS flag`
      );
      if (String((setting && setting.flag) || '').trim().toLowerCase() !== 'on') {
        throw new Error(
          `Refusing to roll back the CMQ source-document migration: it would permanently delete ${documents} uploaded source document(s) ` +
            `and the extracted page text of ${reviews} review session(s). Back them up first ` +
            `(pg_dump --table=cmq_source_documents --table=cmq_import_reviews --data-only <database>), then, only if the loss is intended, ` +
            `run with cmq.allow_destructive_rollback = 'on' (for example: ALTER DATABASE <database> SET cmq.allow_destructive_rollback = 'on'). ` +
            'Nothing was changed by this attempt.'
        );
      }
    }
    await q.query('ALTER TABLE cmq_import_reviews DROP COLUMN IF EXISTS source_claimed_hash');
    await q.query('ALTER TABLE cmq_import_reviews DROP COLUMN IF EXISTS source_document_id');
    await q.query('DROP TABLE IF EXISTS cmq_source_documents');
  }
}
