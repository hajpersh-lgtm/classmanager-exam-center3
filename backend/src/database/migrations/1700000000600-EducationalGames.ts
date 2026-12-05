import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 6 — the educational-game ecosystem.
 *
 * Three tables, separate from the exam tables so the two systems never share
 * lifecycle rules:
 *
 *  - `games`            the game bank: reusable definitions owned by a teacher
 *                       (private by default, optionally shared to the bank).
 *  - `game_assignments` a published game given to classes/students. It carries
 *                       its own frozen `snapshot`, so editing the source game
 *                       never changes an assignment already handed out.
 *  - `game_attempts`    one student's play of an assignment, with the saved
 *                       answers, the server-computed score and the finalized
 *                       result payload.
 *
 * Purely additive: the existing exam tables and the legacy `workspace_games`
 * metadata table are untouched.
 */
export class EducationalGames1700000000600 implements MigrationInterface {
  name = 'EducationalGames1700000000600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS games (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        title varchar(200) NOT NULL,
        description text NOT NULL DEFAULT '',
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        chapter varchar(160) NOT NULL DEFAULT '',
        topic varchar(160) NOT NULL DEFAULT '',
        game_type varchar(30) NOT NULL,
        difficulty varchar(20) NOT NULL DEFAULT 'متوسط',
        instructions text NOT NULL DEFAULT '',
        estimated_minutes int NOT NULL DEFAULT 0,
        cover_image text NOT NULL DEFAULT '',
        visibility varchar(20) NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','shared')),
        status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
        content jsonb NOT NULL DEFAULT '{"stages":[]}'::jsonb,
        settings jsonb NOT NULL DEFAULT '{}'::jsonb,
        version int NOT NULL DEFAULT 1,
        published_version int,
        published_at timestamptz,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS games_workspace_idx ON games (workspace_id, updated_at DESC)`);
    await q.query(`CREATE INDEX IF NOT EXISTS games_owner_idx ON games (owner_user_id)`);
    await q.query(`CREATE INDEX IF NOT EXISTS games_bank_idx ON games (visibility, status, game_type)`);
    await q.query(`CREATE INDEX IF NOT EXISTS games_grade_subject_idx ON games (grade, subject)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS game_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        game_id uuid NOT NULL REFERENCES games(id) ON DELETE RESTRICT,
        game_version int NOT NULL DEFAULT 1,
        title varchar(200) NOT NULL DEFAULT '',
        snapshot jsonb NOT NULL,
        class_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
        student_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
        start_at timestamptz,
        end_at timestamptz,
        max_attempts int NOT NULL DEFAULT 1,
        allow_replay boolean NOT NULL DEFAULT false,
        time_limit_seconds int,
        instructions text NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('scheduled','active','completed','archived')),
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_assignments_workspace_idx ON game_assignments (workspace_id, created_at DESC)`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_assignments_game_idx ON game_assignments (game_id)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS game_attempts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        assignment_id uuid NOT NULL REFERENCES game_assignments(id) ON DELETE CASCADE,
        game_id uuid NOT NULL,
        student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        class_id uuid,
        attempt_number int NOT NULL DEFAULT 1,
        status varchar(20) NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','expired')),
        started_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz,
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz,
        score numeric(8,2),
        max_score numeric(8,2),
        correct_count int,
        incorrect_count int,
        unanswered_count int,
        duration_seconds int,
        snapshot jsonb NOT NULL,
        answers jsonb NOT NULL DEFAULT '{}'::jsonb,
        result jsonb,
        finalize_token varchar(80),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT game_attempts_number_uq UNIQUE (assignment_id, student_id, attempt_number)
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_attempts_assignment_idx ON game_attempts (assignment_id, status)`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_attempts_student_idx ON game_attempts (student_id, assignment_id)`);
    await q.query(`CREATE INDEX IF NOT EXISTS game_attempts_workspace_idx ON game_attempts (workspace_id)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS game_attempts`);
    await q.query(`DROP TABLE IF EXISTS game_assignments`);
    await q.query(`DROP TABLE IF EXISTS games`);
  }
}
