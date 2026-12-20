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
 *  | source document  → workspace              | CASCADE                 |
 *  | source document  → uploading user         | RESTRICT                |
 *  | review session   → workspace              | CASCADE                 |
 *  | review session   → teacher (user)         | CASCADE                 |
 *  | review session   → source document        | SET NULL                |
 *  | approval         → review session         | CASCADE                 |
 *  | approval         → workspace              | CASCADE                 |
 *  | approval         → teacher (user)         | CASCADE                 |
 *
 * A document belongs to its workspace and has no meaning outside it, so it goes
 * with the workspace. An uploader may not be hard-deleted while the documents
 * they uploaded still exist (the application soft-deletes users, so this is a
 * safety net, not a workflow). A review session is ephemeral — it expires on its
 * own and only exists to bind an approval — so it goes with its workspace, its
 * teacher and (with SET NULL) simply loses a deleted document: the session stays
 * readable and grounds nothing, which is exactly the honest state. An approval
 * has no meaning without the session that issued it.
 *
 * Rows that would violate a constraint are repaired before it is added:
 *
 *  - a review whose document is gone loses only the dangling reference (its
 *    other facts, including the teacher's own session, are untouched),
 *  - an approval whose session is gone is deleted: it can authorize nothing,
 *    because the session is what proves who approved what,
 *  - and a document whose workspace is gone is *not* deleted. Its page text is
 *    the teacher's own uploaded content, so destroying it silently would be data
 *    loss. The migration stops and reports the counts instead; see
 *    `docs/CMQ_STANDARD_SPEC.md` §12 for the two deliberate ways forward.
 */
export class CmqIntegrityConstraints1700000004400 implements MigrationInterface {
  name = 'CmqIntegrityConstraints1700000004400';

  /** name → [table, constraint definition]; applied in this order, dropped in reverse. */
  private static readonly CONSTRAINTS: Array<[string, string, string]> = [
    [
      'cmq_source_documents_workspace_fk',
      'cmq_source_documents',
      'FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE'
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
    // 1. A review that names a document which no longer exists can not be
    //    grounded in anything. Dropping the reference is lossless: the session,
    //    its teacher and its approvals stay exactly as they were.
    await q.query(`
      UPDATE cmq_import_reviews r
         SET source_document_id = NULL
       WHERE r.source_document_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM cmq_source_documents d WHERE d.id = r.source_document_id)
    `);
    // 2. An approval is authorized by its session: without one it can never be
    //    consumed, and it holds no teacher content of its own.
    await q.query(`
      DELETE FROM cmq_import_approvals a
       WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews r WHERE r.id = a.review_id)
    `);
    // 3. A document whose workspace is gone can not satisfy the new key. Its
    //    page text is uploaded content, so the migration refuses to delete it
    //    and names what it found instead.
    await q.query(`
      DO $$
      DECLARE orphan_documents int;
      DECLARE orphan_reviews int;
      DECLARE orphan_approvals int;
      BEGIN
        SELECT count(*) INTO orphan_documents FROM cmq_source_documents d
         WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = d.workspace_id);
        SELECT count(*) INTO orphan_reviews FROM cmq_import_reviews r
         WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id);
        SELECT count(*) INTO orphan_approvals FROM cmq_import_approvals a
         WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = a.workspace_id);
        IF orphan_documents > 0 OR orphan_reviews > 0 OR orphan_approvals > 0 THEN
          RAISE EXCEPTION
            'CMQ integrity migration stopped: % source document(s), % review session(s) and % approval(s) reference a workspace that no longer exists. Restore those workspaces, or delete the rows deliberately, then run the migration again (docs/CMQ_STANDARD_SPEC.md section 12).',
            orphan_documents, orphan_reviews, orphan_approvals;
        END IF;
      END $$;
    `);
    // 4. The constraints themselves. Each is added only when it is absent, so a
    //    migration re-run after an interrupted attempt is harmless.
    for (const [name, table, definition] of CmqIntegrityConstraints1700000004400.CONSTRAINTS) {
      await q.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN
            ALTER TABLE ${table} ADD CONSTRAINT ${name} ${definition};
          END IF;
        END $$;
      `);
    }
    // 5. The one lookup the foreign keys need that nothing else serves: the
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
    await q.query('DROP INDEX IF EXISTS cmq_import_reviews_source_document_idx');
    for (const [name, table] of CmqIntegrityConstraints1700000004400.CONSTRAINTS.slice().reverse()) {
      await q.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`);
    }
  }
}
