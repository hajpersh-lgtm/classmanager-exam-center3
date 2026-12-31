import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { buildDataSource } from '../database/data-source';
import { MIGRATIONS } from '../database/migrations';

/**
 * Migration proof against a real PostgreSQL server.
 *
 * A release is only safe to apply if the whole migration chain builds a schema
 * from nothing and then refuses to apply anything twice. That is what this test
 * does, on its own throwaway database, so it never touches the suite's database
 * and never touches a deployment database:
 *
 *   1. CREATE DATABASE cmec_migrations_<pid>_<random>
 *   2. run every migration, in order, in that empty database
 *   3. assert the `migrations` table and a schema snapshot
 *   4. run the whole chain again: 0 applied, byte-identical snapshot
 *   5. DROP DATABASE ... WITH (FORCE)
 *
 * It runs in CI against PostgreSQL 16 and 18 (see .github/workflows/ci.yml);
 * the CI role has CREATEDB. A role without CREATEDB skips the test instead of
 * failing, because creating a database is the only privilege it needs.
 */
const TEST_DB = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';

const DATABASE_NAME = `cmec_migrations_${process.pid}_${randomBytes(4).toString('hex')}`;

/** Replaces the database in DATABASE_URL_TEST, keeping credentials and options. */
function connectionString(database: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(TEST_DB);
  if (!match) {
    throw new Error(`DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database, got "${TEST_DB.replace(/:[^:@/]+@/, ':***@')}"`);
  }
  return `${match[1]}${database}${match[2] || ''}`;
}

/** A stable, ordered description of everything the migrations created. */
async function schemaSnapshot(dataSource: DataSource) {
  const tables = await dataSource.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`
  );
  const columns = await dataSource.query(
    `SELECT table_name, column_name, data_type, is_nullable,
            coalesce(column_default, '') AS column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position`
  );
  const indexes = await dataSource.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public'
      ORDER BY tablename, indexname`
  );
  const enums = await dataSource.query(
    `SELECT t.typname AS enum_name, e.enumlabel AS label
       FROM pg_type t
       JOIN pg_enum e ON e.enumtypid = t.oid
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public'
      ORDER BY t.typname, e.enumsortorder`
  );
  const extensions = await dataSource.query(
    `SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto', 'pg_trgm') ORDER BY extname`
  );
  return { tables, columns, indexes, enums, extensions };
}

const migrationNames = MIGRATIONS.map((migration: any) => migration.name);

test('migrations: a fresh database migrates completely and a second run applies nothing', async (t) => {
  const admin = buildDataSource(connectionString('postgres'));
  try {
    await admin.initialize();
  } catch (error: any) {
    await admin.destroy().catch(() => undefined);
    assert.fail(`cannot reach the test PostgreSQL server to create a database: ${error.message}`);
  }

  let created = false;
  let dataSource: DataSource | null = null;
  try {
    try {
      await admin.query(`CREATE DATABASE "${DATABASE_NAME}"`);
      created = true;
    } catch (error: any) {
      if (error?.code === '42501') {
        t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
        return;
      }
      throw error;
    }

    dataSource = buildDataSource(connectionString(DATABASE_NAME));
    await dataSource.initialize();

    // 1. The whole chain applies to an empty database, in registry order.
    const firstRun = await dataSource.runMigrations({ transaction: 'each' });
    assert.deepEqual(
      firstRun.map((migration) => migration.name),
      migrationNames,
      'a fresh database must apply every registered migration, in order'
    );

    // 2. The migrations table records exactly that chain.
    const recorded = await dataSource.query('SELECT name FROM migrations ORDER BY id');
    assert.deepEqual(recorded.map((row: any) => row.name), migrationNames);

    // 3. The schema the chain built, recorded for the idempotency comparison.
    const firstSnapshot = await schemaSnapshot(dataSource);
    assert.ok(firstSnapshot.tables.length >= 10, `expected a full schema, got ${firstSnapshot.tables.length} tables`);
    const tableNames = firstSnapshot.tables.map((row: any) => row.table_name);
    for (const table of ['users', 'workspaces', 'students', 'questions', 'migrations']) {
      assert.ok(tableNames.includes(table), `the migrated schema must contain ${table}`);
    }
    // pgcrypto must never be required: `gen_random_uuid()` is core since
    // PostgreSQL 13, and a shared host without the contrib package answers
    // `extension "pgcrypto" is not available` (the 3.0.0 TNTcloud failure).
    assert.deepEqual(
      firstSnapshot.extensions.map((row: any) => row.extname).filter((name: string) => name === 'pgcrypto'),
      [],
      'no migration may install pgcrypto'
    );
    // pg_trgm is optional; the plain btree that carries the search always exists.
    assert.ok(
      firstSnapshot.indexes.some((row: any) => row.indexname === 'questions_search_idx'),
      'the search btree index is created with or without pg_trgm'
    );
    // The UUID defaults work on a server that never had pgcrypto.
    await dataSource.query(`INSERT INTO users (name, email, password_hash) VALUES ('Probe', 'probe@example.test', 'x')`);
    const generated = await dataSource.query(`SELECT id FROM users WHERE email = 'probe@example.test'`);
    assert.match(
      generated[0].id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      'gen_random_uuid() must produce a UUID without pgcrypto'
    );

    // 4. Re-running the same chain is a no-op: nothing applied, nothing changed.
    const secondRun = await dataSource.runMigrations({ transaction: 'each' });
    assert.equal(secondRun.length, 0, 'a second run on a migrated database must apply 0 migrations');
    const secondSnapshot = await schemaSnapshot(dataSource);
    assert.deepEqual(secondSnapshot, firstSnapshot, 'a second run must leave the schema byte-identical');
    const afterSecondRun = await dataSource.query('SELECT count(*)::int AS n FROM migrations');
    assert.equal(afterSecondRun[0].n, migrationNames.length, 'no migration may be recorded twice');

    const approvalConstraintBeforeRollback = await dataSource.query(
      `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE conname = 'ai_exam_grading_batch_items_status_chk'`
    );
    assert.equal(approvalConstraintBeforeRollback.length, 1);
    assert.ok(approvalConstraintBeforeRollback[0].definition.includes('approved'), 'approval migration allows the approved item state');

    // 4y. The class-allowance migration (#57) is the latest one: it adds the
    // super-admin permission to own more than one class to the teacher profile.
    // Its rollback removes that column and keeps the profile itself.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const classAllowanceArtifacts = await dataSource.query(
      `SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'teacher_profiles'
           AND column_name = 'allow_multiple_classes'`
    );
    assert.deepEqual(
      classAllowanceArtifacts.map((row: any) => row.name),
      [],
      'class-allowance rollback removes only its permission column'
    );
    const teacherProfilesAfterRollback = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'teacher_profiles'`
    );
    assert.equal(teacherProfilesAfterRollback.length, 1, 'and leaves the teacher profile table itself');

    // 4z. Provider cost consent (#56) was added after the teacher-approval
    // migration (#55). Roll it back next so the following rollback targets #55.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const providerCostConsentArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name IN ('ai_provider_cost_consents', 'ai_provider_catalog')`
    );
    assert.deepEqual(
      providerCostConsentArtifacts.map((row: any) => row.name),
      [],
      'provider-cost-consent rollback removes its two tables'
    );

    // The teacher-approval migration (#55) is now the latest migration.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const approvalConstraint = await dataSource.query(
      `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE conname = 'ai_exam_grading_batch_items_status_chk'`
    );
    assert.equal(approvalConstraint.length, 1);
    assert.ok(!approvalConstraint[0].definition.includes('approved'), 'approval rollback restores the original item states');

    // 4zz. Roll back the newest exam-wide AI grading batch migration next.
    // The task-spend-budget migration (#53) must remain intact until the next rollback.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const aiBatchArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name IN (
           'ai_exam_grading_batches', 'ai_exam_grading_batch_items')
       UNION ALL
       SELECT indexname AS name FROM pg_indexes
         WHERE schemaname = 'public' AND indexname IN (
           'ai_exam_grading_batches_one_active_exam_uq',
           'ai_exam_grading_batch_items_queue_idx',
           'ai_exam_grading_batch_items_batch_idx')`
    );
    assert.deepEqual(aiBatchArtifacts.map((row: any) => row.name), [], 'exam-wide AI batch rollback removes both tables and all three indexes');

    // 4zz. Task-spend budgets are now the latest migration.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const spendBudgetArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name IN (
           'ai_provider_price_cards', 'ai_task_spend_budgets',
           'ai_task_spend_daily', 'ai_task_spend_reservations')
       UNION ALL
       SELECT indexname AS name FROM pg_indexes
         WHERE schemaname = 'public' AND indexname = 'ai_task_spend_reservations_expiry_idx'`
    );
    assert.deepEqual(
      spendBudgetArtifacts.map((row: any) => row.name),
      [],
      'task-spend-budget rollback removes its four tables and expiry index'
    );

    // The circuit-breaker migration is now the latest migration.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const circuitBreakerArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'ai_provider_circuit_breakers'
       UNION ALL
       SELECT indexname AS name FROM pg_indexes
         WHERE schemaname = 'public' AND indexname = 'ai_provider_circuit_breakers_open_idx'`
    );
    assert.deepEqual(
      circuitBreakerArtifacts.map((row: any) => row.name),
      [],
      'circuit-breaker rollback removes its table and partial index'
    );

    // The task-routing migration is now the latest migration. Its rollback
    // removes only its policy table and default-model column.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const aiRoutingArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'ai_task_routes'
       UNION ALL
       SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'ai_content_provider_credentials'
           AND column_name = 'default_model'`
    );
    assert.deepEqual(aiRoutingArtifacts.map((row: any) => row.name), [], 'AI routing rollback removes its table and model column');

    // Roll back the per-provider credential activation migration next.
    // It restores the previous one-active-key-per-scope rule without deleting rows.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const credentialActivationArtifacts = await dataSource.query(
      `SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'ai_content_provider_credentials'
           AND column_name = 'activated_at'
       UNION ALL
       SELECT indexname AS name FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname = 'ai_content_provider_credentials_one_active_provider_idx'`
    );
    assert.deepEqual(
      credentialActivationArtifacts.map((row: any) => row.name),
      [],
      'credential rollback removes only its activation timestamp and per-provider index'
    );
    const legacyCredentialIndex = await dataSource.query(
      `SELECT indexname FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname = 'ai_content_provider_credentials_one_active_idx'`
    );
    assert.equal(legacyCredentialIndex.length, 1, 'credential rollback restores the original scoped uniqueness rule');

    // The following three migrations are the exam controls: assignment window,
    // proctoring log and navigation progress. Their rollback leaves each parent
    // table and its historical data intact.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const assignmentWindowArtifacts = await dataSource.query(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'exam_assignments'
          AND column_name IN ('starts_at', 'duration_minutes', 'settings')
       UNION ALL
       SELECT conname AS name FROM pg_constraint WHERE conname = 'exam_assignments_window_check'`
    );
    assert.deepEqual(
      assignmentWindowArtifacts.map((row: any) => row.name),
      [],
      'assignment-window rollback removes its columns and its constraint'
    );
    const assignmentsAfterWindowRollback = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'exam_assignments'`
    );
    assert.equal(assignmentsAfterWindowRollback.length, 1, 'and leaves the assignments table itself');
    // The `due_at` end time predates this migration and is never dropped.
    const dueAtAfterWindowRollback = await dataSource.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'exam_assignments' AND column_name = 'due_at'`
    );
    assert.equal(dueAtAfterWindowRollback.length, 1, 'the existing end time is untouched by the rollback');

    await dataSource.undoLastMigration({ transaction: 'each' });
    const proctoringArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'exam_proctoring_events'
       UNION ALL
       SELECT indexname AS name FROM pg_indexes
        WHERE schemaname = 'public' AND indexname IN (
          'exam_proctoring_events_attempt_idx', 'exam_proctoring_events_workspace_idx')`
    );
    assert.deepEqual(
      proctoringArtifacts.map((row: any) => row.name),
      [],
      'proctoring rollback removes its table and both of its indexes'
    );

    await dataSource.undoLastMigration({ transaction: 'each' });
    const progressColumn = await dataSource.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'exam_attempts'
          AND column_name = 'furthest_index'`
    );
    assert.equal(progressColumn.length, 0, 'navigation-progress rollback removes only furthest_index');
    const attemptsAfterProgressRollback = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'exam_attempts'`
    );
    assert.equal(attemptsAfterProgressRollback.length, 1, 'and leaves the attempts table itself');

    // 4a. The next migration is the CMQ answer confirmation. Its down removes
    //     only its own table (the throwaway database holds no confirmation row,
    //     so the data-safety guard allows it) and leaves the review and approval
    //     tables it belongs beside exactly as they were.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const confirmationArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'cmq_answer_confirmations'`
    );
    assert.deepEqual(
      confirmationArtifacts.map((row: any) => row.name),
      [],
      'answer-confirmation rollback removes its table'
    );
    const approvalsAfterConfirmationRollback = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'cmq_import_approvals'`
    );
    assert.equal(
      approvalsAfterConfirmationRollback.length,
      1,
      'and leaves the approvals table the review still needs'
    );

    // 4b. The next migration is the CMQ question registry. Its down removes
    //     the table, both of its triggers and both of its functions, and it
    //     leaves every `questions` row untouched. Re-applying `up()` rebuilds
    //     the registry from the payloads — step 6 runs that path.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const registryArtifacts = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'cmq_question_registry'
       UNION ALL
       SELECT tgname FROM pg_trigger
        WHERE tgname IN ('cmq_question_registry_guard_trg', 'cmq_question_tombstone_registry_trg')
       UNION ALL
       SELECT proname FROM pg_proc
        WHERE proname IN ('cmq_question_registry_guard', 'cmq_question_tombstone_registry')`
    );
    assert.deepEqual(
      registryArtifacts.map((row: any) => row.name),
      [],
      'registry rollback removes its table, its triggers and its functions'
    );

    // 5. Next is the CMQ foreign-key migration. Its down removes only
    //    the constraints and the one index it created; every row and every other
    //    index stay exactly as they were.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const cmqConstraints = await dataSource.query(
      `SELECT conname FROM pg_constraint WHERE conname IN (
         'cmq_source_documents_workspace_fk','cmq_source_documents_uploaded_by_fk',
         'cmq_import_reviews_workspace_fk','cmq_import_reviews_teacher_fk',
         'cmq_import_reviews_source_document_fk','cmq_import_approvals_review_fk',
         'cmq_import_approvals_workspace_fk','cmq_import_approvals_teacher_fk')`
    );
    assert.equal(cmqConstraints.length, 0, 'integrity rollback removes the CMQ foreign keys');
    const sourceDocumentIndexAfterIntegrityRollback = await dataSource.query(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'cmq_import_reviews_source_document_idx'`
    );
    // The index is deliberately kept by that rollback: the column it serves is
    // owned by the source-document migration (which still runs at this point),
    // and the entity metadata declares the index, so dropping it would leave the
    // entity and the schema disagreeing. It disappears with the column when that
    // migration is rolled back below.
    assert.equal(
      sourceDocumentIndexAfterIntegrityRollback.length,
      1,
      'the index that serves the surviving source_document_id column stays'
    );

    // 5b. Next is the uploaded source document a CMQ review is grounded in. Its
    //     down drops the table and the two columns it added and leaves the
    //     review table itself intact (the database is empty of CMQ rows here, so
    //     the data-safety guard allows it).
    await dataSource.undoLastMigration({ transaction: 'each' });
    const sourceDocumentArtifacts = await dataSource.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'cmq_import_reviews'
          AND column_name IN ('source_document_id', 'source_claimed_hash')
       UNION ALL
       SELECT table_name, '' AS column_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'cmq_source_documents'`
    );
    assert.equal(sourceDocumentArtifacts.length, 0, 'source-document rollback removes its table and columns');

    // 5c. Roll back the CMQ policy migration next. It must remove only its own
    //     column and leave the review table intact.
    await dataSource.undoLastMigration({ transaction: 'each' });
    const cmqPolicyColumn = await dataSource.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'cmq_import_reviews'
          AND column_name = 'auto_grade_only'`
    );
    assert.equal(cmqPolicyColumn.length, 0, 'CMQ policy rollback removes only auto_grade_only');

    // 6. The credential migration rolls back without losing request, usage
    //    or source rows; then content revision rolls back without losing
    //    source rows or explicit license rights. All three re-apply below.
    const [rollbackSource] = await dataSource.query(
      `INSERT INTO educational_sources
         (title, license_status, allow_internal_use, allow_derivative_creation,
          allow_external_ai_processing, allow_public_distribution, permission_revision, content_revision)
       VALUES ('Rollback source', 'internal_only', true, false, false, false, 7, 9)
       RETURNING id`
    );
    const rollbackCredentialId = '00000000-0000-4000-8000-000000000041';
    const [rollbackRequest] = await dataSource.query(
      `INSERT INTO ai_content_requests
         (requested_by, status, requested_count, provider, model, credential_id)
       VALUES (gen_random_uuid(), 'failed', 1, 'studio-test', 'model', $1)
       RETURNING id`,
      [rollbackCredentialId]
    );
    const [rollbackUsage] = await dataSource.query(
      `INSERT INTO ai_content_usage
         (actor_user_id, provider, model, status, credential_id)
       VALUES (gen_random_uuid(), 'studio-test', 'model', 'failed', $1)
       RETURNING id`,
      [rollbackCredentialId]
    );
    await dataSource.undoLastMigration({ transaction: 'each' });
    const credentialArtifacts = await dataSource.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND ((table_name = 'ai_content_requests' AND column_name = 'credential_id')
            OR (table_name = 'ai_content_usage' AND column_name = 'credential_id'))
       UNION ALL
       SELECT table_name, '' AS column_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'ai_content_provider_credentials'`
    );
    assert.equal(credentialArtifacts.length, 0, 'down removes the credential table and credential_id columns');
    const requestAfterCredentialRollback = await dataSource.query(
      `SELECT id FROM ai_content_requests WHERE id = $1`,
      [rollbackRequest.id]
    );
    const usageAfterCredentialRollback = await dataSource.query(
      `SELECT id FROM ai_content_usage WHERE id = $1`,
      [rollbackUsage.id]
    );
    assert.equal(requestAfterCredentialRollback.length, 1, 'credential rollback must not delete request rows');
    assert.equal(usageAfterCredentialRollback.length, 1, 'credential rollback must not delete usage rows');

    await dataSource.undoLastMigration({ transaction: 'each' });
    const droppedRevisionColumns = await dataSource.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND ((table_name = 'educational_sources' AND column_name = 'content_revision')
            OR (table_name = 'ai_content_request_sources' AND column_name = 'content_revision')
            OR (table_name = 'source_send_leases' AND column_name = 'content_revision'))`
    );
    assert.equal(droppedRevisionColumns.length, 0, 'down removes the content-revision columns');
    const sourceAfterRollback = await dataSource.query(
      `SELECT license_status, allow_internal_use, allow_derivative_creation,
              allow_external_ai_processing, allow_public_distribution, permission_revision
         FROM educational_sources WHERE id = $1`,
      [rollbackSource.id]
    );
    assert.equal(sourceAfterRollback.length, 1, 'down must not delete source rows');
    assert.equal(sourceAfterRollback[0].license_status, 'internal_only');
    assert.equal(sourceAfterRollback[0].allow_internal_use, true);
    assert.equal(sourceAfterRollback[0].allow_derivative_creation, false);
    assert.equal(sourceAfterRollback[0].allow_external_ai_processing, false);
    assert.equal(sourceAfterRollback[0].allow_public_distribution, false);
    assert.equal(Number(sourceAfterRollback[0].permission_revision), 7);

    const reapplied = await dataSource.runMigrations({ transaction: 'each' });
    // The eighteen migrations rolled back above are the newest eighteen in
    // the registry: class allowance, provider cost consent, teacher approval, exam-wide AI grading
    // batches, task spend budgets, circuit breakers, AI task routing, per-provider
    // credential activation, assignment window, proctoring, navigation progress,
    // answer confirmation, question registry, CMQ integrity, source documents,
    // review policy, credential storage and content revision.
    assert.deepEqual(
      reapplied.map((migration: any) => migration.name),
      migrationNames.slice(-18),
      're-applying restores class allowance, provider cost consent, teacher approval, exam-wide AI grading batches, task-spend-budget, circuit-breaker, AI-task-routing, credential-activation, assignment-window, proctoring, navigation-progress, answer-confirmation, registry, CMQ integrity, source-document, review-policy, credential-storage and content-revision migrations in order'
    );
    // The registry round trip rebuilds the table and both of its triggers.
    const rebuiltRegistry = await dataSource.query(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'cmq_question_registry'
       UNION ALL
       SELECT tgname FROM pg_trigger
        WHERE tgname IN ('cmq_question_registry_guard_trg', 'cmq_question_tombstone_registry_trg')`
    );
    assert.deepEqual(
      rebuiltRegistry.map((row: any) => row.name).sort(),
      ['cmq_question_registry', 'cmq_question_registry_guard_trg', 'cmq_question_tombstone_registry_trg'],
      're-applying rebuilds the registry table and both of its triggers'
    );
    const sourceAfterReapply = await dataSource.query(
      `SELECT content_revision, allow_internal_use, allow_derivative_creation,
              allow_external_ai_processing, allow_public_distribution
         FROM educational_sources WHERE id = $1`,
      [rollbackSource.id]
    );
    assert.equal(Number(sourceAfterReapply[0].content_revision), 1);
    assert.equal(sourceAfterReapply[0].allow_internal_use, true);
    assert.equal(sourceAfterReapply[0].allow_derivative_creation, false);
    assert.equal(sourceAfterReapply[0].allow_external_ai_processing, false);
    assert.equal(sourceAfterReapply[0].allow_public_distribution, false);
  } finally {
    if (dataSource && dataSource.isInitialized) await dataSource.destroy();
    if (created) {
      // WITH (FORCE) closes any connection a crashed run left behind (PG13+).
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${DATABASE_NAME}" WITH (FORCE)`);
      } catch (error: any) {
        console.error(`cleanup: could not drop the throwaway database ${DATABASE_NAME}: ${error.message}`);
      }
    }
    if (admin.isInitialized) await admin.destroy();
  }
});
