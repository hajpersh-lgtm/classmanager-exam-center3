import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 7 — uploaded HTML5 games.
 *
 * Purely additive:
 *  - `games` gains `format` (native | html5), `result_mode`
 *    (server_verified | self_reported | none) and `package_id`.
 *  - `game_attempts` gains the bridge nonce and the content capability token
 *    used to stream package files into the sandboxed iframe.
 *  - `game_packages` / `game_package_files` store an uploaded package and its
 *    files (in the database, so backups and deployments keep them together).
 *  - `game_content_tokens` issues short-lived, scoped access to package files
 *    for the sandboxed player, which has an opaque origin and cannot use the
 *    session cookie.
 *
 * Existing rows keep working: `format` defaults to 'native' and
 * `result_mode` to 'server_verified', which is exactly the previous behaviour.
 */
export class Html5GamePackages1700000000700 implements MigrationInterface {
  name = 'Html5GamePackages1700000000700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS format varchar(20) NOT NULL DEFAULT 'native'`);
    await q.query(
      `ALTER TABLE games ADD COLUMN IF NOT EXISTS result_mode varchar(20) NOT NULL DEFAULT 'server_verified'`
    );
    await q.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS package_id uuid`);
    await q.query(`ALTER TABLE game_attempts ADD COLUMN IF NOT EXISTS bridge_nonce varchar(80)`);
    await q.query(`ALTER TABLE game_attempts ADD COLUMN IF NOT EXISTS content_token varchar(80)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS game_packages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        game_id uuid REFERENCES games(id) ON DELETE SET NULL,
        version int NOT NULL DEFAULT 1,
        original_name varchar(255) NOT NULL DEFAULT '',
        kind varchar(10) NOT NULL DEFAULT 'zip',
        entry_path varchar(300) NOT NULL DEFAULT 'index.html',
        size_bytes bigint NOT NULL DEFAULT 0,
        file_count int NOT NULL DEFAULT 0,
        manifest jsonb NOT NULL DEFAULT '[]'::jsonb,
        validation jsonb NOT NULL DEFAULT '{}'::jsonb,
        status varchar(20) NOT NULL DEFAULT 'validated',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_packages_workspace_idx ON game_packages (workspace_id, created_at DESC)`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_packages_game_idx ON game_packages (game_id)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS game_package_files (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        package_id uuid NOT NULL REFERENCES game_packages(id) ON DELETE CASCADE,
        path varchar(400) NOT NULL,
        content_type varchar(120) NOT NULL DEFAULT 'application/octet-stream',
        size_bytes bigint NOT NULL DEFAULT 0,
        content bytea NOT NULL,
        CONSTRAINT game_package_files_package_path_uq UNIQUE (package_id, path)
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_package_files_package_idx ON game_package_files (package_id)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS game_content_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        token varchar(80) NOT NULL UNIQUE,
        package_id uuid NOT NULL REFERENCES game_packages(id) ON DELETE CASCADE,
        user_id uuid REFERENCES users(id) ON DELETE CASCADE,
        student_id uuid REFERENCES students(id) ON DELETE CASCADE,
        attempt_id uuid REFERENCES game_attempts(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_content_tokens_expiry_idx ON game_content_tokens (expires_at)`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_content_tokens_attempt_idx ON game_content_tokens (attempt_id)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS game_content_tokens`);
    await q.query(`DROP TABLE IF EXISTS game_package_files`);
    await q.query(`DROP TABLE IF EXISTS game_packages`);
    await q.query(`ALTER TABLE game_attempts DROP COLUMN IF EXISTS content_token`);
    await q.query(`ALTER TABLE game_attempts DROP COLUMN IF EXISTS bridge_nonce`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS package_id`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS result_mode`);
    await q.query(`ALTER TABLE games DROP COLUMN IF EXISTS format`);
  }
}
