import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Initial relational schema (database schema version 1).
 *
 * Rules baked into the schema itself:
 *  - UUID primary keys everywhere.
 *  - Every workspace-owned row carries workspace_id and is removed with it.
 *  - A student code is unique per workspace, never globally.
 *  - Published exam snapshots live on the exam row and are never rewritten.
 *  - Attempts are unique per (assignment, student): one attempt per assignment.
 */
export class InitialSchema1700000000000 implements MigrationInterface {
  name = 'InitialSchema1700000000000';

  public async up(q: QueryRunner): Promise<void> {
    // No extension is required here. `gen_random_uuid()` is a core function since
    // PostgreSQL 13, so the `pgcrypto` extension is never needed for the UUID
    // defaults below. A shared cPanel host ships PostgreSQL without every contrib
    // package: asking for `pgcrypto` there fails with
    // `extension "pgcrypto" is not available` and aborts the whole migration,
    // which is exactly what happened on the TNTcloud deployment.
    await q.query(`
      CREATE TABLE users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(160) NOT NULL,
        email varchar(255) NOT NULL,
        password_hash text NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
        is_platform_admin boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email))`);

    await q.query(`
      CREATE TABLE workspaces (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(160) NOT NULL,
        slug varchar(80) NOT NULL,
        type varchar(20) NOT NULL DEFAULT 'teacher' CHECK (type IN ('teacher','school')),
        owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspaces_slug_uq UNIQUE (slug)
      )`);
    await q.query(`CREATE INDEX workspaces_owner_idx ON workspaces (owner_user_id)`);

    await q.query(`
      CREATE TABLE workspace_memberships (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role varchar(20) NOT NULL DEFAULT 'teacher' CHECK (role IN ('owner','teacher','assistant')),
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT memberships_workspace_user_uq UNIQUE (workspace_id, user_id)
      )`);
    await q.query(`CREATE INDEX memberships_user_idx ON workspace_memberships (user_id)`);

    await q.query(`
      CREATE TABLE classes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name varchar(160) NOT NULL,
        subject varchar(120) NOT NULL DEFAULT '',
        grade varchar(40) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX classes_workspace_idx ON classes (workspace_id)`);

    await q.query(`
      CREATE TABLE students (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        class_id uuid REFERENCES classes(id) ON DELETE SET NULL,
        code varchar(40) NOT NULL,
        full_name varchar(160) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT students_workspace_code_uq UNIQUE (workspace_id, code)
      )`);
    await q.query(`CREATE INDEX students_workspace_idx ON students (workspace_id)`);
    await q.query(`CREATE INDEX students_class_idx ON students (class_id)`);

    await q.query(`
      CREATE TABLE student_credentials (
        student_id uuid PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
        pin_hash text NOT NULL,
        pin_salt text NOT NULL,
        must_change boolean NOT NULL DEFAULT true,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);

    await q.query(`
      CREATE TABLE refresh_sessions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        family_id uuid NOT NULL,
        user_id uuid REFERENCES users(id) ON DELETE CASCADE,
        student_id uuid REFERENCES students(id) ON DELETE CASCADE,
        access_hash text NOT NULL,
        refresh_hash text NOT NULL,
        rotated_from uuid,
        user_agent text NOT NULL DEFAULT '',
        ip varchar(64) NOT NULL DEFAULT '',
        expires_at timestamptz NOT NULL,
        refresh_expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        CHECK ((user_id IS NOT NULL) <> (student_id IS NOT NULL))
      )`);
    await q.query(`CREATE INDEX refresh_sessions_access_idx ON refresh_sessions (access_hash)`);
    await q.query(`CREATE INDEX refresh_sessions_refresh_idx ON refresh_sessions (refresh_hash)`);
    await q.query(`CREATE INDEX refresh_sessions_family_idx ON refresh_sessions (family_id)`);
    await q.query(`CREATE INDEX refresh_sessions_user_idx ON refresh_sessions (user_id)`);

    await q.query(`
      CREATE TABLE questions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        type varchar(20) NOT NULL CHECK (type IN ('mcq','multi','tf','essay','fill','matching','numeric','short')),
        payload jsonb NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX questions_workspace_idx ON questions (workspace_id)`);

    await q.query(`
      CREATE TABLE exams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title varchar(200) NOT NULL,
        description text NOT NULL DEFAULT '',
        duration_minutes int NOT NULL DEFAULT 0 CHECK (duration_minutes >= 0),
        type varchar(20) NOT NULL DEFAULT 'graded' CHECK (type IN ('graded','practice')),
        settings jsonb NOT NULL DEFAULT '{}'::jsonb,
        status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
        published_snapshot jsonb,
        published_at timestamptz,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX exams_workspace_idx ON exams (workspace_id)`);

    await q.query(`
      CREATE TABLE exam_questions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        question_id uuid NOT NULL REFERENCES questions(id) ON DELETE RESTRICT,
        position int NOT NULL DEFAULT 0,
        points numeric(8,2) NOT NULL DEFAULT 1 CHECK (points >= 0),
        CONSTRAINT exam_questions_uq UNIQUE (exam_id, question_id)
      )`);
    await q.query(`CREATE INDEX exam_questions_exam_idx ON exam_questions (exam_id, position)`);

    await q.query(`
      CREATE TABLE exam_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        class_id uuid REFERENCES classes(id) ON DELETE SET NULL,
        student_id uuid REFERENCES students(id) ON DELETE CASCADE,
        type varchar(20) NOT NULL DEFAULT 'graded' CHECK (type IN ('graded','practice')),
        due_at timestamptz,
        active boolean NOT NULL DEFAULT true,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (class_id IS NOT NULL OR student_id IS NOT NULL)
      )`);
    await q.query(`CREATE INDEX assignments_workspace_idx ON exam_assignments (workspace_id, exam_id)`);
    await q.query(`CREATE INDEX assignments_class_idx ON exam_assignments (class_id)`);

    await q.query(`
      CREATE TABLE exam_attempts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        assignment_id uuid NOT NULL REFERENCES exam_assignments(id) ON DELETE CASCADE,
        exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        status varchar(20) NOT NULL DEFAULT 'in_progress'
          CHECK (status IN ('in_progress','submitted','graded','expired')),
        started_at timestamptz NOT NULL,
        expires_at timestamptz,
        last_seen_at timestamptz NOT NULL,
        submitted_at timestamptz,
        snapshot jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT attempts_assignment_student_uq UNIQUE (assignment_id, student_id)
      )`);
    await q.query(`CREATE INDEX attempts_student_idx ON exam_attempts (student_id)`);
    await q.query(`CREATE INDEX attempts_exam_idx ON exam_attempts (exam_id)`);

    await q.query(`
      CREATE TABLE exam_answers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        attempt_id uuid NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
        question_id uuid NOT NULL,
        answer jsonb,
        flagged boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT answers_attempt_question_uq UNIQUE (attempt_id, question_id)
      )`);
    await q.query(`CREATE INDEX answers_attempt_idx ON exam_answers (attempt_id)`);

    await q.query(`
      CREATE TABLE grading_records (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        attempt_id uuid NOT NULL UNIQUE REFERENCES exam_attempts(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        auto_score numeric(8,2) NOT NULL DEFAULT 0,
        manual_score numeric(8,2),
        total numeric(8,2) NOT NULL DEFAULT 0,
        max_score numeric(8,2) NOT NULL DEFAULT 0,
        status varchar(24) NOT NULL DEFAULT 'pending_manual'
          CHECK (status IN ('pending_manual','graded','finalized')),
        details jsonb NOT NULL DEFAULT '{}'::jsonb,
        graded_by uuid REFERENCES users(id) ON DELETE SET NULL,
        finalized_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);

    await q.query(`
      CREATE TABLE published_results (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        attempt_id uuid NOT NULL UNIQUE REFERENCES exam_attempts(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        released_by uuid REFERENCES users(id) ON DELETE SET NULL,
        released_at timestamptz NOT NULL DEFAULT now(),
        payload jsonb NOT NULL
      )`);
    await q.query(`CREATE INDEX published_results_student_idx ON published_results (student_id)`);

    await q.query(`
      CREATE TABLE audit_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
        actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        actor_student_id uuid REFERENCES students(id) ON DELETE SET NULL,
        action varchar(80) NOT NULL,
        entity varchar(60) NOT NULL DEFAULT '',
        entity_id varchar(64) NOT NULL DEFAULT '',
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        ip varchar(64) NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX audit_workspace_created_idx ON audit_events (workspace_id, created_at DESC)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of [
      'audit_events',
      'published_results',
      'grading_records',
      'exam_answers',
      'exam_attempts',
      'exam_assignments',
      'exam_questions',
      'exams',
      'questions',
      'refresh_sessions',
      'student_credentials',
      'students',
      'classes',
      'workspace_memberships',
      'workspaces',
      'users'
    ]) {
      await q.query(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
  }
}
