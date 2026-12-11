import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 22 — shared game bank and duplicate detection.
 *
 * The game bank already had a `visibility = 'shared'` flag, but nothing froze a
 * published game, nothing let another teacher take an independent copy, and a
 * newer version of a shared game could not reach the teachers who had already
 * taken it. This migration adds the same versioning/provenance shape the exam
 * bank already uses, plus one audit table shared by all three content kinds.
 *
 * Non-destructive and idempotent:
 *  - every new column is additive with a safe default, so existing rows keep
 *    working and stay public (`publication_state = 'active'`);
 *  - no row is rewritten, no row is deleted, no foreign key cascades into a
 *    historical record (assignments, attempts, scores, reports);
 *  - `content_duplicates` only records a finding; the withdrawal of a
 *    duplicate is a `publication_state` change on the copy itself.
 */
export class SharedGameBankDedup1700000002200 implements MigrationInterface {
  name = 'SharedGameBankDedup1700000002200';

  public async up(q: QueryRunner): Promise<void> {
    // ---------------------------------------------------------------- games
    // Publication state is separate from `visibility`: a duplicate copy keeps
    // its owner's visibility choice but is hidden from the public listing.
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS publication_state varchar(20) NOT NULL DEFAULT 'active'`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS canonical_game_id uuid`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS origin_game_id uuid`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS origin_designer_name varchar(160) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS origin_version int NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS supersedes_game_id uuid`);
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS shared_at timestamptz`);
    // The public listing reads (visibility, status, publication_state); the
    // existing games_bank_idx no longer covers the third column.
    await q.query(`
      CREATE INDEX IF NOT EXISTS games_bank_public_idx
        ON games (visibility, status, publication_state, game_type)
    `);
    // Provenance of a received copy: which bank entry it came from.
    await q.query(`
      CREATE INDEX IF NOT EXISTS games_origin_idx
        ON games (origin_game_id) WHERE origin_game_id IS NOT NULL
    `);

    // ---------------------------------------------------------------- exams
    await q.query(`ALTER TABLE shared_exams ADD COLUMN IF NOT EXISTS publication_state varchar(20) NOT NULL DEFAULT 'active'`);
    await q.query(`ALTER TABLE shared_exams ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE shared_exams ADD COLUMN IF NOT EXISTS canonical_shared_exam_id uuid`);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exams_public_idx
        ON shared_exams (status, publication_state, published_at DESC)
    `);

    // ------------------------------------------------------------ questions
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS publication_state varchar(20) NOT NULL DEFAULT 'active'`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS content_hash varchar(64) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS canonical_question_id uuid`);
    await q.query(`
      CREATE INDEX IF NOT EXISTS questions_shared_public_idx
        ON questions (visibility, publish_status, publication_state, status)
    `);

    // ---------------------------------------------------------- game versions
    // One immutable row per published version of a bank game. The entry row
    // (games) keeps showing its newest version; a received copy points at the
    // exact version it took, so a later publish never changes what it holds.
    await q.query(`
      CREATE TABLE IF NOT EXISTS game_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        version int NOT NULL,
        snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
        content_hash varchar(64) NOT NULL DEFAULT '',
        title varchar(200) NOT NULL DEFAULT '',
        description text NOT NULL DEFAULT '',
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        chapter varchar(160) NOT NULL DEFAULT '',
        topic varchar(160) NOT NULL DEFAULT '',
        game_type varchar(30) NOT NULL DEFAULT '',
        format varchar(20) NOT NULL DEFAULT 'native',
        result_mode varchar(20) NOT NULL DEFAULT 'server_verified',
        difficulty varchar(20) NOT NULL DEFAULT '',
        designer_name varchar(160) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'published',
        published_by uuid,
        published_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS game_versions_uq
        ON game_versions (game_id, version)
    `);

    // ---------------------------------------------------------- game imports
    // The receipt: which workspace took which version as which own copy.
    await q.query(`
      CREATE TABLE IF NOT EXISTS game_imports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        version_id uuid NOT NULL REFERENCES game_versions(id) ON DELETE CASCADE,
        version_number int NOT NULL DEFAULT 1,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        copy_game_id uuid NOT NULL,
        previous_game_id uuid,
        designer_name varchar(160) NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS game_imports_version_copy_uq
        ON game_imports (version_id, copy_game_id)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS game_imports_workspace_idx
        ON game_imports (workspace_id, created_at DESC)
    `);

    // ---------------------------------------------------------- game updates
    // One notice per (version, received copy): a retried publish or a repeated
    // acceptance can never create a second notification for the same teacher.
    await q.query(`
      CREATE TABLE IF NOT EXISTS game_updates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        version_id uuid NOT NULL REFERENCES game_versions(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        copy_game_id uuid NOT NULL,
        from_version int NOT NULL DEFAULT 0,
        to_version int NOT NULL,
        game_title varchar(200) NOT NULL DEFAULT '',
        designer_name varchar(160) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'pending',
        decided_by uuid,
        decided_at timestamptz,
        successor_game_id uuid,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS game_updates_version_copy_uq
        ON game_updates (version_id, copy_game_id)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS game_updates_workspace_idx
        ON game_updates (workspace_id, status, created_at DESC)
    `);

    // ------------------------------------------------------ content duplicates
    // The auditable finding itself: which two rows, by which metric, when.
    // Nothing is deleted or merged; `status` says what the system did.
    await q.query(`
      CREATE TABLE IF NOT EXISTS content_duplicates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind varchar(20) NOT NULL,
        canonical_id uuid NOT NULL,
        duplicate_id uuid NOT NULL,
        match_type varchar(20) NOT NULL,
        metric varchar(40) NOT NULL DEFAULT '',
        score numeric NOT NULL DEFAULT 0,
        status varchar(20) NOT NULL DEFAULT 'reported',
        canonical_title varchar(200) NOT NULL DEFAULT '',
        duplicate_title varchar(200) NOT NULL DEFAULT '',
        canonical_owner_user_id uuid,
        duplicate_owner_user_id uuid,
        workspace_id uuid,
        details jsonb NOT NULL DEFAULT '{}'::jsonb,
        detected_by uuid,
        detected_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // A pair is recorded once per metric; re-publishing the same content never
    // multiplies the audit trail.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS content_duplicates_pair_uq
        ON content_duplicates (kind, canonical_id, duplicate_id, match_type)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_duplicates_duplicate_idx
        ON content_duplicates (kind, duplicate_id)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_duplicates_status_idx
        ON content_duplicates (kind, status, detected_at DESC)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS content_duplicates`);
    await q.query(`DROP TABLE IF EXISTS game_updates`);
    await q.query(`DROP TABLE IF EXISTS game_imports`);
    await q.query(`DROP TABLE IF EXISTS game_versions`);

    await q.query(`DROP INDEX IF EXISTS questions_shared_public_idx`);
    await q.query(`ALTER TABLE questions DROP COLUMN IF EXISTS canonical_question_id`);
    await q.query(`ALTER TABLE questions DROP COLUMN IF EXISTS content_hash`);
    await q.query(`ALTER TABLE questions DROP COLUMN IF EXISTS publication_state`);

    await q.query(`DROP INDEX IF EXISTS shared_exams_public_idx`);
    await q.query(`ALTER TABLE shared_exams DROP COLUMN IF EXISTS canonical_shared_exam_id`);
    await q.query(`ALTER TABLE shared_exams DROP COLUMN IF EXISTS content_hash`);
    await q.query(`ALTER TABLE shared_exams DROP COLUMN IF EXISTS publication_state`);

    await q.query(`DROP INDEX IF EXISTS games_origin_idx`);
    await q.query(`DROP INDEX IF EXISTS games_bank_public_idx`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS shared_at`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS supersedes_game_id`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS origin_version`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS origin_designer_name`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS origin_game_id`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS canonical_game_id`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS content_hash`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS publication_state`);
  }
}
