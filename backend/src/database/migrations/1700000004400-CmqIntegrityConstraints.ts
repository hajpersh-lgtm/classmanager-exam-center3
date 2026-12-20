import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 44 — referential integrity for the CMQ grounding
 * tables.
 *
 * Version 43 introduced `cmq_source_documents` and two columns on
 * `cmq_import_reviews` without foreign keys, which left three ways for the
 * grounding records to drift into an inconsistent state:
 *
 *  - a document could outlive the workspace it belongs to (and be unreachable
 *    forever, because every read is scoped by workspace),
 *  - a review could keep pointing at a document that no longer exists, so a
 *    session would claim a source it can not be checked against, and
 *  - an approval could outlive its review session, which is the only thing that
 *    proves who approved what.
 *
 * The constraints below make those states impossible. Deletion behaviour is
 * deliberate, not incidental:
 *
 *  | relationship                              | on delete of the parent |
 *  | ----------------------------------------- | ----------------------- |
 *  | source document  → workspace              | RESTRICT                |
 *  | source document  → uploading user         | RESTRICT                |
 *  | review session   → workspace              | CASCADE                 |
 *  | review session   → teacher (user)         | CASCADE                 |
 *  | review session   → source document        | SET NULL                |
 *  | approval         → review session          | CASCADE                 |
 *  | approval         → workspace              | CASCADE                 |
 *  | approval         → teacher (user)         | CASCADE                 |
 *
 * A source document holds the page text the server extracted from a file the
 * teacher uploaded: it is the teacher's own content, so it may not be destroyed
 * silently as a side effect of a workspace delete. `workspace_id` is therefore
 * `RESTRICT` — an operator who wants to hard-delete a workspace that still has
 * documents must delete (or deliberately quarantine) those documents first; an
 * uploader may likewise not be hard-deleted while their documents exist (the
 * application soft-deletes users, so this is a safety net, not a workflow). A
 * review session is ephemeral — it expires on its own and only exists to bind
 * an approval — so it goes with its workspace and its teacher, and (with SET
 * NULL) simply loses a deleted document: the session stays readable and grounds
 * nothing, which is exactly the honest state. An approval has no meaning
 * without the session that issued it.
 *
 * Orphan policy: quarantine, never abort. Before any constraint is added, the
 * migration repairs the rows that would violate one, in two different ways:
 *
 *  - lossless repair — a review whose `source_document_id` names a document
 *    that does not exist simply loses that reference (everything else about
 *    the session is untouched). It runs *before* the quarantine deletes (to
 *    clear references that are already dangling) and again *after* them, so
 *    a session that named a document the pass just quarantined is not left
 *    dangling either — exactly what the SET NULL key enforces from then on;
 *  - quarantine — every other orphan (an approval without its session,
 *    workspace or teacher; a review without its workspace or teacher; a
 *    document without its workspace or uploader) is copied — whole row, via
 *    `to_jsonb(t.*)`, including `cmq_source_documents.pages` — into the
 *    `cmq_orphan_archive` table this migration creates, with the table name,
 *    the row id and a short reason code, and only then deleted. Nothing is
 *    deleted without being archived first, so no teacher content is lost; the
 *    archive keeps `quarantined_at` and is never dropped again, which makes
 *    the operation auditable after the fact; and no valid row is touched — a
 *    row is only quarantined when the parent it requires is already gone.
 *
 * A defensive verification at the end re-checks all seven orphan kinds and
 * aborts the migration if any survived the quarantine pass, and a `RAISE
 * NOTICE` line records how many rows were quarantined per table so an operator
 * reading the migration log sees what happened.
 *
 * Idempotency: every schema step is `IF NOT EXISTS`, every constraint is
 * dropped (`IF EXISTS`) and re-added, so a re-run after a partial run — even
 * one that added the old CASCADE flavour of `cmq_source_documents_workspace_fk`
 * — converges on the definitions above, and the archive's
 * `UNIQUE (table_name, row_id)` with `ON CONFLICT DO NOTHING` keeps a re-run
 * from archiving anything twice.
 *
 * Rollback policy: `down()` drops the eight foreign keys only. It keeps
 * `cmq_import_reviews_source_document_idx` — that column survives this
 * rollback because migration 43 still owns it, and the entity metadata
 * declares the index, so dropping it would leave the entity and the schema
 * disagreeing. It also never drops `cmq_orphan_archive`: the archive is
 * retained evidence of what past runs quarantined.
 */
export class CmqIntegrityConstraints1700000004400 implements MigrationInterface {
  name = 'CmqIntegrityConstraints1700000004400';

  /** name → [table, constraint definition]; applied in this order, dropped in reverse. */
  private static readonly CONSTRAINTS: Array<[string, string, string]> = [
    [
      'cmq_source_documents_workspace_fk',
      'cmq_source_documents',
      'FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT'
    ],
    [
      'cmq_source_documents_uploaded_by_fk',
      'cmq_source_documents',
      'FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE RESTRICT'
    ],
    [
      'cmq_import_reviews_workspace_fk',
      'cmq_import_reviews',
      'FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE'
    ],
    [
      'cmq_import_reviews_teacher_fk',
      'cmq_import_reviews',
      'FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE'
    ],
    [
      'cmq_import_reviews_source_document_fk',
      'cmq_import_reviews',
      'FOREIGN KEY (source_document_id) REFERENCES cmq_source_documents(id) ON DELETE SET NULL'
    ],
    [
      'cmq_import_approvals_review_fk',
      'cmq_import_approvals',
      'FOREIGN KEY (review_id) REFERENCES cmq_import_reviews(id) ON DELETE CASCADE'
    ],
    [
      'cmq_import_approvals_workspace_fk',
      'cmq_import_approvals',
      'FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE'
    ],
    [
      'cmq_import_approvals_teacher_fk',
      'cmq_import_approvals',
      'FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE'
    ]
  ];

  public async up(q: QueryRunner): Promise<void> {
    // 1. The quarantine table every orphan is archived into. Idempotent, and
    //    never dropped again by anything (it is retained evidence).
    await q.query(`
      CREATE TABLE IF NOT EXISTS cmq_orphan_archive (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        table_name varchar(64) NOT NULL,
        row_id uuid NOT NULL,
        reason varchar(120) NOT NULL,
        payload jsonb NOT NULL,
        quarantined_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT cmq_orphan_archive_row_uq UNIQUE (table_name, row_id)
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_orphan_archive_table_idx
        ON cmq_orphan_archive (table_name, quarantined_at DESC)
    `);

    // 2. A review that names a document which no longer exists can not be
    //    grounded in anything. Dropping the reference is lossless: the session,
    //    its teacher and its approvals stay exactly as they were. This first
    //    pass clears the references that are dangling already; step 4 repeats
    //    it after the quarantine deletes, so a review that named a document
    //    the pass just quarantined is not left dangling either.
    await q.query(`
      UPDATE cmq_import_reviews r
         SET source_document_id = NULL
       WHERE r.source_document_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM cmq_source_documents d WHERE d.id = r.source_document_id)
    `);

    // 3. Quarantine every orphan: copy the whole row into cmq_orphan_archive
    //    first, delete it only after the archive insert succeeded. Approvals
    //    go before reviews (an approval whose only defect is its missing
    //    session must not be cascaded away by a review delete), reviews before
    //    documents — no foreign key exists yet, so the order is explicit and
    //    no cascade is relied upon. The archive insert wins any conflict with
    //    an earlier partial run (the row was archived then already), and the
    //    delete still removes the orphan from the live table.
    const [approvalsQuarantined] = await q.query(`
      WITH orphans AS (
          SELECT t.*
            FROM cmq_import_approvals t
           WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews r WHERE r.id = t.review_id)
              OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = t.workspace_id)
              OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = t.teacher_id)
      ), archived AS (
          INSERT INTO cmq_orphan_archive (table_name, row_id, reason, payload)
          SELECT 'cmq_import_approvals',
                 o.id,
                 CASE
                   WHEN NOT EXISTS (SELECT 1 FROM cmq_import_reviews r WHERE r.id = o.review_id) THEN 'review_missing'
                   WHEN NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = o.workspace_id) THEN 'workspace_missing'
                   ELSE 'teacher_missing'
                 END,
                 to_jsonb(o.*)
            FROM orphans o
              ON CONFLICT (table_name, row_id) DO NOTHING
          RETURNING row_id
      ), deleted AS (
          DELETE FROM cmq_import_approvals t
           WHERE t.id IN (SELECT id FROM orphans)
          RETURNING t.id
      )
      SELECT (SELECT count(*) FROM archived)::int AS archived,
             (SELECT count(*) FROM deleted)::int AS deleted
    `);
    const [reviewsQuarantined] = await q.query(`
      WITH orphans AS (
          SELECT t.*
            FROM cmq_import_reviews t
           WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = t.workspace_id)
              OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = t.teacher_id)
      ), archived AS (
          INSERT INTO cmq_orphan_archive (table_name, row_id, reason, payload)
          SELECT 'cmq_import_reviews',
                 o.id,
                 CASE
                   WHEN NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = o.workspace_id) THEN 'workspace_missing'
                   ELSE 'teacher_missing'
                 END,
                 to_jsonb(o.*)
            FROM orphans o
              ON CONFLICT (table_name, row_id) DO NOTHING
          RETURNING row_id
      ), deleted AS (
          DELETE FROM cmq_import_reviews t
           WHERE t.id IN (SELECT id FROM orphans)
          RETURNING t.id
      )
      SELECT (SELECT count(*) FROM archived)::int AS archived,
             (SELECT count(*) FROM deleted)::int AS deleted
    `);
    const [documentsQuarantined] = await q.query(`
      WITH orphans AS (
          SELECT t.*
            FROM cmq_source_documents t
           WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = t.workspace_id)
              OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = t.uploaded_by)
      ), archived AS (
          INSERT INTO cmq_orphan_archive (table_name, row_id, reason, payload)
          SELECT 'cmq_source_documents',
                 o.id,
                 CASE
                   WHEN NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = o.workspace_id) THEN 'workspace_missing'
                   ELSE 'teacher_missing'
                 END,
                 to_jsonb(o.*)
            FROM orphans o
              ON CONFLICT (table_name, row_id) DO NOTHING
          RETURNING row_id
      ), deleted AS (
          DELETE FROM cmq_source_documents t
           WHERE t.id IN (SELECT id FROM orphans)
          RETURNING t.id
      )
      SELECT (SELECT count(*) FROM archived)::int AS archived,
             (SELECT count(*) FROM deleted)::int AS deleted
    `);

    // 4. The lossless repair again, after the quarantine deletes: a review
    //    that named a document the pass just quarantined must lose that
    //    reference too (exactly what the SET NULL key will do from now on), or
    //    it would be left dangling and the key below could not be added.
    await q.query(`
      UPDATE cmq_import_reviews r
         SET source_document_id = NULL
       WHERE r.source_document_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM cmq_source_documents d WHERE d.id = r.source_document_id)
    `);

    // 5. What an operator reading the migration log sees: one notice per
    //    table, with the count of the rows this run quarantined into the
    //    archive (the archived count, not the deleted count — a row deleted by
    //    a re-run was archived by an earlier one already).
    await q.query(`
      DO $$
      BEGIN
        RAISE NOTICE
          'CMQ integrity migration: quarantined % orphan row(s) from cmq_import_approvals into cmq_orphan_archive (full payload, reason recorded).',
          ${Number(approvalsQuarantined.archived)};
        RAISE NOTICE
          'CMQ integrity migration: quarantined % orphan row(s) from cmq_import_reviews into cmq_orphan_archive (full payload, reason recorded).',
          ${Number(reviewsQuarantined.archived)};
        RAISE NOTICE
          'CMQ integrity migration: quarantined % orphan row(s) from cmq_source_documents into cmq_orphan_archive (full payload, including the extracted page text).',
          ${Number(documentsQuarantined.archived)};
        RAISE NOTICE
          'CMQ integrity migration: no valid row was touched.';
      END $$;
    `);

    // 6. Defensive verification: the quarantine pass above must have left no
    //    orphan of any of the seven kinds. If one somehow survived, the
    //    migration stops here, before any constraint is added — and the
    //    archive table records what was already quarantined.
    await q.query(`
      DO $$
      DECLARE orphan_documents int;
      DECLARE orphan_reviews int;
      DECLARE orphan_approvals int;
      BEGIN
        SELECT count(*) INTO orphan_documents FROM cmq_source_documents d
         WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = d.workspace_id)
            OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = d.uploaded_by);
        SELECT count(*) INTO orphan_reviews FROM cmq_import_reviews r
         WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id)
            OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = r.teacher_id);
        SELECT count(*) INTO orphan_approvals FROM cmq_import_approvals a
         WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews rr WHERE rr.id = a.review_id)
            OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = a.workspace_id)
            OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.teacher_id);
        IF orphan_documents > 0 OR orphan_reviews > 0 OR orphan_approvals > 0 THEN
          RAISE EXCEPTION
            'CMQ integrity migration stopped: % source document(s), % review session(s) and % approval(s) still reference a parent row that does not exist after the quarantine pass. cmq_orphan_archive records every row that was quarantined (full payload and reason); restore the missing parents or quarantine the remaining rows deliberately, then run the migration again (docs/CMQ_STANDARD_SPEC.md section 12).',
            orphan_documents, orphan_reviews, orphan_approvals;
        END IF;
      END $$;
    `);

    // 7. The constraints themselves. Drop-then-add rather than add-if-absent:
    //    an earlier partial run may have left the old CASCADE flavour of
    //    `cmq_source_documents_workspace_fk` behind, and a re-run must converge
    //    on the definitions documented in this file's header.
    for (const [name, table, definition] of CmqIntegrityConstraints1700000004400.CONSTRAINTS) {
      await q.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`);
      await q.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${definition}`);
    }

    // 8. The one lookup the foreign keys need that nothing else serves: the
    //    document side of `cmq_import_reviews.source_document_id` (a document
    //    delete must find the reviews that name it). The other referencing
    //    columns already lead an existing index — `(workspace_id, created_at)`
    //    for documents, `(workspace_id, teacher_id)` for reviews and
    //    `(review_id, draft_key)` for approvals — so adding a second index for
    //    the same key would only cost writes.
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_import_reviews_source_document_idx
        ON cmq_import_reviews (source_document_id)
        WHERE source_document_id IS NOT NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Only the eight foreign keys are dropped. Two things deliberately stay:
    //
    //  - `cmq_import_reviews_source_document_idx`: the column it indexes is
    //    still owned by migration 43 (which stays applied), and the entity
    //    metadata declares this index, so dropping it here would leave the
    //    entity and the schema disagreeing;
    //  - `cmq_orphan_archive`: the archive is retained evidence of what past
    //    runs quarantined, so it is never dropped again.
    for (const [name, table] of CmqIntegrityConstraints1700000004400.CONSTRAINTS.slice().reverse()) {
      await q.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`);
    }
  }
}
