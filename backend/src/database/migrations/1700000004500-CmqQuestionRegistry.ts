import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 45 — the CMQ question registry.
 *
 * Until now a question's CMQ identity was inferred from its own payload: the
 * presence of a `payload.cmq` key meant "this came from a CMQ source", and its
 * absence meant "this is an ordinary question". That is a fail-open rule. The
 * payload is editable JSON — by an edit body, a workspace backup file, a
 * restore, a copy or a direct statement — so anyone who could remove one key
 * could turn a source-grounded CMQ question into an ordinary one and walk it
 * into a publishable exam with no source and no approval.
 *
 * This table is the server's own record of what each question is, kept outside
 * the payload that can be edited. The rule the application now follows is:
 *
 *   - a **signed** row is the authority. `classification = 'cmq'` keeps the
 *     full source-grounded gate even when `payload.cmq` has been removed;
 *     `classification = 'ordinary'` means the server created it through the
 *     ordinary path;
 *   - an **unsigned** row is not trusted. The migration can not compute an HMAC
 *     (no key reaches SQL), so every back-filled row starts unsigned and the
 *     application re-derives the classification from the payload until a server
 *     process signs it. A row that somebody inserts by hand is therefore worth
 *     nothing: it can not claim `ordinary`;
 *   - a question with **no row at all** is `legacy_unclassified`, never
 *     ordinary. That is what a question restored from an unsigned backup, or
 *     inserted behind the application's back, looks like.
 *
 * `legacy_unclassified` is refused at exam **publish**: a draft may hold it, but
 * nothing unclassified can reach a publishable exam. A teacher resolves it with
 * one explicit, audited action (`POST /workspaces/:id/questions/classify-legacy`),
 * which is the honest answer — no cryptographic evidence about a pre-registry
 * row's past exists, so the decision has to be a recorded human one.
 *
 * Back-fill policy. Nothing is deleted and nothing is guessed:
 *
 *   - a question whose payload still carries the `cmq` key is registered `cmq`;
 *   - every other existing question is registered `legacy_unclassified`, NOT
 *     `ordinary`. The absence of the marker is exactly the fact this migration
 *     refuses to treat as proof: the marker may have been stripped by any of the
 *     paths above, and the row can not tell us either way.
 *
 * Deletion policy. The registry deliberately has **no foreign key to
 * `questions`**: a `ON DELETE CASCADE` would let the deletion of a question
 * destroy the only independent record of what it was, which is the whole point
 * of the table. Instead:
 *
 *   - a `BEFORE DELETE` trigger on `questions` marks the registry row
 *     `lifecycle = 'tombstoned'` with the moment and a reason, so the question's
 *     identity and classification survive its deletion as an audit trail;
 *   - a guard trigger refuses to delete a registry row that is not tombstoned,
 *     refuses to change the row's question or workspace identity, and refuses to
 *     downgrade a `cmq` classification to anything else.
 *
 * Threat-model honesty (see docs/CMQ_THREAT_MODEL.md): a trigger is not a
 * security boundary against the database owner. A role with `TRIGGER`/superuser
 * rights can drop the trigger, or write the row directly. The trigger closes the
 * application-level and accidental paths, and it makes a deliberate bypass a
 * visible, separate act rather than a side effect of an ordinary delete.
 *
 * Rollback policy. `down()` drops the triggers and the table and does not
 * refuse, because the registry is a *derived* record: re-applying `up()` rebuilds
 * every row from the payloads exactly as the back-fill would, so a rollback and
 * a re-apply is a safe round trip. What it does discard is the decisions the
 * application recorded — a teacher's `classify-legacy` answer and the tombstones
 * of deleted questions — and those are in the audit log. An operator who wants
 * the table's exact contents first:
 *
 *   pg_dump --table=cmq_question_registry --data-only <database> > cmq-registry-backup.sql
 */
export class CmqQuestionRegistry1700000004500 implements MigrationInterface {
  name = 'CmqQuestionRegistry1700000004500';

  public async up(q: QueryRunner): Promise<void> {
    // 1. The registry itself. `question_id` is unique but intentionally not a
    //    foreign key — see the deletion policy above.
    await q.query(`
      CREATE TABLE IF NOT EXISTS cmq_question_registry (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        question_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        classification varchar(24) NOT NULL,
        classification_source varchar(32) NOT NULL DEFAULT 'server_create',
        source_document_id uuid,
        source_document_hash varchar(64),
        content_fingerprint varchar(64),
        review_status varchar(24) NOT NULL DEFAULT 'pending',
        schema_version int NOT NULL DEFAULT 1,
        signature varchar(64),
        lifecycle varchar(16) NOT NULL DEFAULT 'active',
        tombstoned_at timestamptz,
        tombstone_reason varchar(120),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        -- A question id is unique per workspace, not globally: a workspace
        -- backup keeps the ids it exported, so the same id can legitimately
        -- arrive in a second workspace. Each instance gets its own row, and the
        -- tombstone of a deleted one stays behind as its own evidence.
        CONSTRAINT cmq_question_registry_question_uq UNIQUE (workspace_id, question_id),
        CONSTRAINT cmq_question_registry_classification_ck
          CHECK (classification IN ('cmq', 'ordinary', 'legacy_unclassified')),
        CONSTRAINT cmq_question_registry_review_ck
          CHECK (review_status IN ('approved', 'needs_review', 'unclassified', 'pending')),
        CONSTRAINT cmq_question_registry_lifecycle_ck
          CHECK (lifecycle IN ('active', 'tombstoned')),
        CONSTRAINT cmq_question_registry_workspace_fk
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      )
    `);
    // The lookup the exam gate performs: one workspace's rows, by question id.
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_question_registry_workspace_idx
        ON cmq_question_registry (workspace_id, classification)
    `);
    // The lookup the bootstrap uses: rows that still need a signature.
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_question_registry_unsigned_idx
        ON cmq_question_registry (created_at)
        WHERE signature IS NULL
    `);

    // 2. Guard trigger. Runs on every UPDATE and DELETE of a registry row.
    await q.query(`
      CREATE OR REPLACE FUNCTION cmq_question_registry_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.lifecycle <> 'tombstoned' THEN
            RAISE EXCEPTION
              'cmq_question_registry row % (question %) can not be deleted: mark it tombstoned first',
              OLD.id, OLD.question_id;
          END IF;
          RETURN OLD;
        END IF;
        IF NEW.question_id <> OLD.question_id OR NEW.workspace_id <> OLD.workspace_id THEN
          RAISE EXCEPTION
            'cmq_question_registry row % identity can not change (question % / workspace %)',
            OLD.id, OLD.question_id, OLD.workspace_id;
        END IF;
        IF OLD.classification = 'cmq' AND NEW.classification <> 'cmq' THEN
          RAISE EXCEPTION
            'question % is registered as CMQ and can not be reclassified as %',
            OLD.question_id, NEW.classification;
        END IF;
        NEW.updated_at := now();
        RETURN NEW;
      END;
      $$;
    `);
    await q.query('DROP TRIGGER IF EXISTS cmq_question_registry_guard_trg ON cmq_question_registry');
    await q.query(`
      CREATE TRIGGER cmq_question_registry_guard_trg
        BEFORE UPDATE OR DELETE ON cmq_question_registry
        FOR EACH ROW EXECUTE FUNCTION cmq_question_registry_guard()
    `);

    // 3. Tombstone trigger on the question side, so deleting a question leaves
    //    its classification behind instead of erasing it.
    await q.query(`
      CREATE OR REPLACE FUNCTION cmq_question_tombstone_registry() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE cmq_question_registry
           SET lifecycle = 'tombstoned',
               tombstoned_at = now(),
               tombstone_reason = 'question_deleted'
         WHERE question_id = OLD.id
           AND workspace_id = OLD.workspace_id
           AND lifecycle = 'active';
        RETURN OLD;
      END;
      $$;
    `);
    await q.query('DROP TRIGGER IF EXISTS cmq_question_tombstone_registry_trg ON questions');
    await q.query(`
      CREATE TRIGGER cmq_question_tombstone_registry_trg
        BEFORE DELETE ON questions
        FOR EACH ROW EXECUTE FUNCTION cmq_question_tombstone_registry()
    `);

    // 4. Back-fill. `payload ? 'cmq'` is the jsonb "key exists" operator, so a
    //    `null` marker still counts as a claim. Everything else is registered
    //    `legacy_unclassified`: unproven, and therefore not ordinary.
    //    `ON CONFLICT DO NOTHING` keeps a re-run from touching a row the
    //    application has already classified.
    await q.query(`
      INSERT INTO cmq_question_registry
        (question_id, workspace_id, classification, classification_source, review_status)
      SELECT q.id,
             q.workspace_id,
             CASE WHEN q.payload ? 'cmq' THEN 'cmq' ELSE 'legacy_unclassified' END,
             'migration_backfill',
             CASE WHEN q.payload ? 'cmq' THEN 'needs_review' ELSE 'unclassified' END
        FROM questions q
      ON CONFLICT (workspace_id, question_id) DO NOTHING
    `);

    // 5. What the operator reading the migration log sees.
    const [counts] = await q.query(`
      SELECT count(*) FILTER (WHERE classification = 'cmq')::int AS cmq,
             count(*) FILTER (WHERE classification = 'legacy_unclassified')::int AS legacy,
             count(*) FILTER (WHERE classification = 'ordinary')::int AS ordinary
        FROM cmq_question_registry
       WHERE classification_source = 'migration_backfill'
    `);
    await q.query(`
      DO $$
      BEGIN
        RAISE NOTICE
          'CMQ registry migration: % question(s) registered as cmq, % as legacy_unclassified, % as ordinary. Legacy rows are refused at exam publish until a teacher classifies them (POST /workspaces/:id/questions/classify-legacy).',
          ${Number(counts.cmq)}, ${Number(counts.legacy)}, ${Number(counts.ordinary)};
      END $$;
    `);
  }

  /**
   * Drops the triggers and the table.
   *
   * Unlike the source-document migration (43), this one does not refuse: the
   * registry is a *derived* record. Re-applying `up()` rebuilds every row from
   * the payloads exactly as the back-fill would — `cmq` where the marker is
   * still there, `legacy_unclassified` everywhere else — so a rollback and a
   * re-apply is a safe round trip that loses no security property (an unknown
   * row is refused at publish either way).
   *
   * What a rollback does lose is the *decisions* the application recorded: a
   * teacher's `classify-legacy` answer, and the tombstones of deleted questions.
   * Both are in the audit log (`cmq.question_classified_ordinary`) and a
   * tombstone only describes a row that no longer exists, so neither is
   * unrecoverable evidence. An operator who wants the table's exact contents
   * should still copy them first:
   *
   *   pg_dump --table=cmq_question_registry --data-only <database> > cmq-registry-backup.sql
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TRIGGER IF EXISTS cmq_question_tombstone_registry_trg ON questions');
    await q.query('DROP FUNCTION IF EXISTS cmq_question_tombstone_registry()');
    await q.query('DROP TRIGGER IF EXISTS cmq_question_registry_guard_trg ON cmq_question_registry');
    await q.query('DROP FUNCTION IF EXISTS cmq_question_registry_guard()');
    await q.query('DROP TABLE IF EXISTS cmq_question_registry');
  }
}
