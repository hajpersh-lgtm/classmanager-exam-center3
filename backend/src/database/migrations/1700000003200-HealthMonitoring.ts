import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 32 — operational health monitoring (Phase I-2).
 *
 * Purely additive, one table:
 *
 *  - `health_incidents` is the *operational* incident history (a component was
 *    degraded or unavailable, and later recovered). It is deliberately kept
 *    apart from `audit_events`: an incident is mutable — it is resolved when
 *    the component recovers and its occurrence counter grows — while the
 *    security audit trail is append-only and must never change.
 *  - A partial unique index allows exactly one *open* incident per component,
 *    so a failure repeated on every probe updates that row (`occurrences`)
 *    instead of writing a new incident per check. After recovery the row is
 *    closed and a later failure legitimately starts a new episode.
 */
export class HealthMonitoring1700000003200 implements MigrationInterface {
  name = 'HealthMonitoring1700000003200';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS health_incidents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        component varchar(40) NOT NULL,
        severity varchar(20) NOT NULL,
        signature varchar(120) NOT NULL DEFAULT '',
        detail text NOT NULL DEFAULT '',
        occurrences int NOT NULL DEFAULT 1,
        started_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        resolved_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT health_incidents_severity_chk CHECK (severity IN ('degraded', 'unavailable')),
        CONSTRAINT health_incidents_occurrences_chk CHECK (occurrences >= 1)
      )`);
    // One open incident per component; the row is reused while the failure lasts.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS health_incidents_open_uq
         ON health_incidents (component)
       WHERE resolved_at IS NULL`
    );
    await q.query(`CREATE INDEX IF NOT EXISTS health_incidents_recent_idx ON health_incidents (last_seen_at DESC)`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS health_incidents_component_idx ON health_incidents (component, last_seen_at DESC)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS health_incidents_component_idx`);
    await q.query(`DROP INDEX IF EXISTS health_incidents_recent_idx`);
    await q.query(`DROP INDEX IF EXISTS health_incidents_open_uq`);
    await q.query(`DROP TABLE IF EXISTS health_incidents`);
  }
}
