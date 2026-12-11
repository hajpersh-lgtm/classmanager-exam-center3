import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 33 — Backup & Restore Center (Phase I-3).
 *
 * Purely additive. Four tables:
 *
 *  - `backup_records` — one row per full/safety backup and its lifecycle
 *    (`queued → running → completed|failed`, plus `verifying` and `corrupted`).
 *    The encrypted archive itself lives on disk; this row holds only metadata,
 *    the manifest and the checksums needed to verify the file.
 *  - `backup_restore_jobs` — a persistent restore operation with its stage,
 *    real progress, validation result and the safety backup it created.
 *  - `backup_download_tokens` — one-time, short-lived download grants. Only a
 *    SHA-256 hash is stored, so a leaked row cannot be replayed.
 *  - `backup_settings` — the single row of retention/schedule configuration.
 *
 * Two partial unique indexes make duplicate expensive operations impossible at
 * the database level: at most one backup may be queued/running and at most one
 * restore may be queued/running/validating. A retried request therefore hits a
 * constraint instead of starting a second dump or a second destructive import.
 *
 * The backup tables deliberately have no foreign key to application tables, so
 * a restore that truncates and rewrites application data can never cascade into
 * the backup history it is restoring from.
 */
export class BackupRestore1700000003300 implements MigrationInterface {
  name = 'BackupRestore1700000003300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS backup_records (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        kind varchar(20) NOT NULL DEFAULT 'full',
        trigger varchar(20) NOT NULL DEFAULT 'manual',
        status varchar(20) NOT NULL DEFAULT 'queued',
        stage varchar(40) NOT NULL DEFAULT 'queued',
        progress int NOT NULL DEFAULT 0,
        file_name varchar(120) NOT NULL DEFAULT '',
        file_size bigint NOT NULL DEFAULT 0,
        file_checksum varchar(64) NOT NULL DEFAULT '',
        plaintext_checksum varchar(64) NOT NULL DEFAULT '',
        schema_version bigint NOT NULL DEFAULT 0,
        app_version varchar(40) NOT NULL DEFAULT '',
        engine varchar(40) NOT NULL DEFAULT 'postgresql',
        engine_version varchar(40) NOT NULL DEFAULT '',
        format varchar(40) NOT NULL DEFAULT 'xdars-backup',
        format_version int NOT NULL DEFAULT 1,
        encryption varchar(40) NOT NULL DEFAULT 'aes-256-gcm',
        key_id varchar(32) NOT NULL DEFAULT '',
        manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
        table_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
        error_code varchar(60) NOT NULL DEFAULT '',
        error_message text NOT NULL DEFAULT '',
        created_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        completed_at timestamptz,
        verified_at timestamptz,
        verify_requested_at timestamptz,
        heartbeat_at timestamptz,
        expires_at timestamptz,
        deleted_at timestamptz,
        download_count int NOT NULL DEFAULT 0,
        CONSTRAINT backup_records_kind_chk CHECK (kind IN ('full', 'safety')),
        CONSTRAINT backup_records_trigger_chk CHECK (trigger IN ('manual', 'scheduled', 'pre_restore')),
        CONSTRAINT backup_records_status_chk CHECK (status IN ('queued', 'running', 'completed', 'failed', 'verifying', 'corrupted')),
        CONSTRAINT backup_records_progress_chk CHECK (progress BETWEEN 0 AND 100)
      )`);
    // At most one backup may be queued or running at any moment.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS backup_records_active_uq
         ON backup_records ((true))
       WHERE status IN ('queued', 'running')`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS backup_records_created_idx
         ON backup_records (created_at DESC)
       WHERE deleted_at IS NULL`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS backup_restore_jobs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        backup_id uuid NOT NULL REFERENCES backup_records(id),
        safety_backup_id uuid REFERENCES backup_records(id),
        status varchar(20) NOT NULL DEFAULT 'queued',
        stage varchar(40) NOT NULL DEFAULT 'queued',
        progress int NOT NULL DEFAULT 0,
        reason text NOT NULL DEFAULT '',
        actor_user_id uuid,
        actor_session_id uuid,
        target_environment varchar(40) NOT NULL DEFAULT '',
        validation jsonb NOT NULL DEFAULT '{}'::jsonb,
        error_code varchar(60) NOT NULL DEFAULT '',
        error_message text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        completed_at timestamptz,
        heartbeat_at timestamptz,
        cutover_committed_at timestamptz,
        CONSTRAINT backup_restore_jobs_status_chk CHECK (status IN ('queued', 'running', 'validating', 'completed', 'failed', 'rolled_back')),
        CONSTRAINT backup_restore_jobs_progress_chk CHECK (progress BETWEEN 0 AND 100)
      )`);
    // At most one restore may be in flight; a retry cannot start a second one.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS backup_restore_jobs_active_uq
         ON backup_restore_jobs ((true))
       WHERE status IN ('queued', 'running', 'validating')`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS backup_restore_jobs_created_idx
         ON backup_restore_jobs (created_at DESC)`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS backup_download_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        backup_id uuid NOT NULL REFERENCES backup_records(id),
        user_id uuid NOT NULL,
        token_hash varchar(64) NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        used_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS backup_download_tokens_expiry_idx
         ON backup_download_tokens (expires_at)`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS backup_settings (
        id varchar(20) PRIMARY KEY DEFAULT 'default',
        retention_days int NOT NULL DEFAULT 14,
        keep_minimum int NOT NULL DEFAULT 3,
        schedule_enabled boolean NOT NULL DEFAULT false,
        schedule_interval_hours int NOT NULL DEFAULT 24,
        last_scheduled_at timestamptz,
        updated_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT backup_settings_retention_chk CHECK (retention_days BETWEEN 1 AND 3650),
        CONSTRAINT backup_settings_keep_chk CHECK (keep_minimum BETWEEN 1 AND 100),
        CONSTRAINT backup_settings_interval_chk CHECK (schedule_interval_hours BETWEEN 1 AND 8760)
      )`);
    await q.query(
      `INSERT INTO backup_settings (id) VALUES ('default') ON CONFLICT (id) DO NOTHING`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS backup_download_tokens_expiry_idx`);
    await q.query(`DROP TABLE IF EXISTS backup_download_tokens`);
    await q.query(`DROP INDEX IF EXISTS backup_restore_jobs_created_idx`);
    await q.query(`DROP INDEX IF EXISTS backup_restore_jobs_active_uq`);
    await q.query(`DROP TABLE IF EXISTS backup_restore_jobs`);
    await q.query(`DROP INDEX IF EXISTS backup_records_created_idx`);
    await q.query(`DROP INDEX IF EXISTS backup_records_active_uq`);
    await q.query(`DROP TABLE IF EXISTS backup_records`);
    await q.query(`DROP TABLE IF EXISTS backup_settings`);
  }
}
