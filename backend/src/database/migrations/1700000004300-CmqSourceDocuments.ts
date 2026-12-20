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
    await q.query('ALTER TABLE cmq_import_reviews DROP COLUMN IF EXISTS source_claimed_hash');
    await q.query('ALTER TABLE cmq_import_reviews DROP COLUMN IF EXISTS source_document_id');
    await q.query('DROP TABLE IF EXISTS cmq_source_documents');
  }
}
