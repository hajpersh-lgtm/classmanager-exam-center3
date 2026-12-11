import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 12 — global student identity and account approval.
 *
 *  - `users` gains the teacher approval workflow columns. Existing accounts keep
 *    `status = 'active'`, so nobody is locked out by the upgrade.
 *  - A partial unique index makes a second platform admin impossible at the
 *    database level, not only in application code.
 *  - `students` becomes a global person: the national code is stored as an HMAC
 *    (unique lookup) plus AES-GCM ciphertext and its last four digits. The
 *    legacy workspace/class/code columns stay and are made nullable, so every
 *    existing row and every exam/answer/grade relationship is preserved.
 *  - `student_enrollments` records the teacher/class memberships and is
 *    backfilled from the current single-workspace rows. No row is deleted.
 *  - `student_invites` supports a safe, expiring invitation to a new teacher.
 *  - `auth_rate_limits` moves login throttling to shared storage so it works
 *    with more than one API instance.
 */
export class AccountsAndIdentity1700000001200 implements MigrationInterface {
  name = 'AccountsAndIdentity1700000001200';

  public async up(q: QueryRunner): Promise<void> {
    // ------------------------------------------------------------ teachers
    // The original schema only knew `active`/`suspended` for a user and
    // `active`/`archived` for a workspace. The approval workflow stores
    // `pending`, `rejected` and `deleted`, so the old checks must be widened
    // before any account is written in one of those states.
    await q.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check`);
    await q.query(
      `ALTER TABLE users ADD CONSTRAINT users_status_check
         CHECK (status IN ('pending','active','rejected','suspended','deleted'))`
    );
    await q.query(`ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_status_check`);
    await q.query(
      `ALTER TABLE workspaces ADD CONSTRAINT workspaces_status_check
         CHECK (status IN ('pending','active','suspended','archived'))`
    );

    await q.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS rejection_reason text NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at timestamptz`);
    await q.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES users(id) ON DELETE SET NULL`);
    await q.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz`);
    await q.query(`CREATE INDEX IF NOT EXISTS users_teacher_status_idx ON users (status) WHERE is_platform_admin = false`);

    // Exactly one platform admin. Fail loudly instead of silently demoting an
    // account if a database somehow already contains more than one.
    const [{ admins }] = await q.query(`SELECT count(*)::int AS admins FROM users WHERE is_platform_admin = true`);
    if (Number(admins) > 1) {
      throw new Error(
        `Refusing to migrate: ${admins} platform admins exist. Resolve them manually before applying the single-super-admin constraint.`
      );
    }
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS users_single_platform_admin_uq ON users ((is_platform_admin)) WHERE is_platform_admin = true`
    );

    // ------------------------------------------------------------- students
    await q.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS national_code_hmac varchar(64)`);
    await q.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS national_code_enc text`);
    await q.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS national_code_last4 varchar(4)`);
    await q.query(`ALTER TABLE students ALTER COLUMN workspace_id DROP NOT NULL`);
    await q.query(`ALTER TABLE students ALTER COLUMN code DROP NOT NULL`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS students_national_code_hmac_uq ON students (national_code_hmac) WHERE national_code_hmac IS NOT NULL`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS student_enrollments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        class_id uuid REFERENCES classes(id) ON DELETE SET NULL,
        local_code varchar(40),
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','removed')),
        requested_at timestamptz,
        approved_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT student_enrollments_student_workspace_uq UNIQUE (student_id, workspace_id)
      )`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS student_enrollments_local_code_uq ON student_enrollments (workspace_id, local_code) WHERE local_code IS NOT NULL`
    );
    await q.query(`CREATE INDEX IF NOT EXISTS student_enrollments_workspace_idx ON student_enrollments (workspace_id, status)`);
    await q.query(`CREATE INDEX IF NOT EXISTS student_enrollments_class_idx ON student_enrollments (class_id)`);

    // Every existing student already belongs to one workspace: keep that
    // membership, its class and its local code exactly as they were.
    await q.query(`
      INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
      SELECT id, workspace_id, class_id, code,
             CASE WHEN status = 'active' THEN 'active' ELSE 'removed' END,
             now()
      FROM students
      WHERE workspace_id IS NOT NULL
      ON CONFLICT (student_id, workspace_id) DO NOTHING`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS student_invites (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        class_id uuid REFERENCES classes(id) ON DELETE SET NULL,
        code varchar(24) NOT NULL UNIQUE,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        expires_at timestamptz NOT NULL,
        max_uses int NOT NULL DEFAULT 1,
        used_count int NOT NULL DEFAULT 0,
        status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS student_invites_workspace_idx ON student_invites (workspace_id, status)`);

    // ------------------------------------------------------- shared limiter
    await q.query(`
      CREATE TABLE IF NOT EXISTS auth_rate_limits (
        key varchar(240) PRIMARY KEY,
        count int NOT NULL DEFAULT 0,
        reset_at timestamptz NOT NULL
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS auth_rate_limits_reset_idx ON auth_rate_limits (reset_at)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS auth_rate_limits`);
    await q.query(`DROP TABLE IF EXISTS student_invites`);
    await q.query(`DROP TABLE IF EXISTS student_enrollments`);
    await q.query(`DROP INDEX IF EXISTS students_national_code_hmac_uq`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS national_code_last4`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS national_code_enc`);
    await q.query(`ALTER TABLE students DROP COLUMN IF EXISTS national_code_hmac`);
    await q.query(`DROP INDEX IF EXISTS users_single_platform_admin_uq`);
    await q.query(`DROP INDEX IF EXISTS users_teacher_status_idx`);
    await q.query(`ALTER TABLE users DROP COLUMN IF EXISTS deleted_at`);
    await q.query(`ALTER TABLE users DROP COLUMN IF EXISTS approved_by`);
    await q.query(`ALTER TABLE users DROP COLUMN IF EXISTS approved_at`);
    await q.query(`ALTER TABLE users DROP COLUMN IF EXISTS rejection_reason`);

    // Restore the original status domains. The wider states this migration
    // introduced cannot be represented by the old checks, so a rollback must
    // normalise them first: otherwise the ALTER fails on the first pending or
    // rejected teacher and the whole rollback is impossible. Neither mapping
    // grants access — every mapped account stays unable to sign in.
    await q.query(`UPDATE workspaces SET status = 'archived' WHERE status NOT IN ('active','archived')`);
    await q.query(`ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_status_check`);
    await q.query(
      `ALTER TABLE workspaces ADD CONSTRAINT workspaces_status_check CHECK (status IN ('active','archived'))`
    );
    await q.query(`UPDATE users SET status = 'suspended' WHERE status NOT IN ('active','suspended')`);
    await q.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check`);
    await q.query(`ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('active','suspended'))`);
  }
}
