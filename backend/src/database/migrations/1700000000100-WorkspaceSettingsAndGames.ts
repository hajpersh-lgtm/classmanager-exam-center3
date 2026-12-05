import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 2 — offline parity for workspace-level data.
 *
 *  - workspaces.settings holds the workspace profile (school, teacher, academic
 *    year), the subject list and the auto-grading rules, exactly like the
 *    standalone app keeps them on the workspace document.
 *  - workspace_games holds the educational-game metadata records the offline
 *    workspace exposes (metadata only; there is no game engine on the server).
 *
 * Purely additive: existing rows keep their data and receive an empty settings
 * object.
 */
export class WorkspaceSettingsAndGames1700000000100 implements MigrationInterface {
  name = 'WorkspaceSettingsAndGames1700000000100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS workspace_games (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title varchar(160) NOT NULL,
        subject varchar(60) NOT NULL DEFAULT '',
        grade varchar(20) NOT NULL DEFAULT '',
        description text NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'metadata_only',
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS workspace_games_workspace_idx ON workspace_games (workspace_id, created_at DESC)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS workspace_games`);
    await q.query(`ALTER TABLE workspaces DROP COLUMN IF EXISTS settings`);
  }
}
