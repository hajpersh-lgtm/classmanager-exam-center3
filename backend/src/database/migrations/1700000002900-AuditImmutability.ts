import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 29 — audit-log immutability.
 *
 * `audit_events` is the permanent administrative record of the installation.
 * Application code never updates or deletes a row, but that is a convention,
 * not a guarantee: a future bug, a stray script or a compromised service could
 * rewrite history. This migration turns the convention into a database rule.
 *
 * Two triggers guard the table:
 *
 *  - `audit_events_no_mutation` (row level, BEFORE UPDATE OR DELETE) rejects any
 *    change to an existing row.
 *  - `audit_events_no_truncate` (statement level, BEFORE TRUNCATE) rejects the
 *    one statement that could wipe the table without touching a single row.
 *
 * INSERT is untouched, so every existing `AuditService.record()` call keeps
 * working. No GRANT or ownership is changed: permissions are exactly what they
 * were, and the trigger only *adds* a refusal.
 *
 * Reversible: `down` drops the two triggers and the function and never reads,
 * deletes or rewrites a single audit row. Existing records survive the rollback
 * untouched.
 */
export class AuditImmutability1700000002900 implements MigrationInterface {
  name = 'AuditImmutability1700000002900';

  public async up(q: QueryRunner): Promise<void> {
    // One function, two triggers. RAISE with RESTRICT_VIOLATION (23001) makes
    // the failure a normal SQL error the driver surfaces, rather than a silent
    // no-op that would look like a successful delete.
    await q.query(`
      CREATE OR REPLACE FUNCTION audit_events_immutable() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'audit_events is append-only: % is not permitted', TG_OP
          USING ERRCODE = 'restrict_violation';
      END;
      $$ LANGUAGE plpgsql
    `);
    await q.query(`DROP TRIGGER IF EXISTS audit_events_no_mutation ON audit_events`);
    await q.query(`
      CREATE TRIGGER audit_events_no_mutation
        BEFORE UPDATE OR DELETE ON audit_events
        FOR EACH ROW EXECUTE FUNCTION audit_events_immutable()
    `);
    await q.query(`DROP TRIGGER IF EXISTS audit_events_no_truncate ON audit_events`);
    await q.query(`
      CREATE TRIGGER audit_events_no_truncate
        BEFORE TRUNCATE ON audit_events
        FOR EACH STATEMENT EXECUTE FUNCTION audit_events_immutable()
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Only the guard is removed. The rows are never touched, so a rollback
    // cannot lose or rewrite audit history.
    await q.query(`DROP TRIGGER IF EXISTS audit_events_no_truncate ON audit_events`);
    await q.query(`DROP TRIGGER IF EXISTS audit_events_no_mutation ON audit_events`);
    await q.query(`DROP FUNCTION IF EXISTS audit_events_immutable()`);
  }
}
