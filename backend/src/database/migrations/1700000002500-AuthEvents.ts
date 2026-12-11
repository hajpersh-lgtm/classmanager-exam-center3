import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 25 — authentication event log.
 *
 * `auth_events` is the security history of the installation: successful and
 * refused sign-ins, sign-outs, expired sessions and sessions revoked by a
 * security operation. It is deliberately separate from `audit_events`:
 *
 *  - audit rows describe *administrative* actions and are kept forever;
 *  - auth rows describe *authentication* attempts and are pruned after a
 *    bounded retention window (90 days by default), so the table cannot grow
 *    without limit and a successful cleanup can never touch an audit row.
 *
 * Only non-sensitive values are stored. A password, a refresh/access token, a
 * recovery code or a national code has no column here, and the writing service
 * keeps `metadata` to primitive values it explicitly passes.
 *
 * The account columns are nullable on purpose: a refused attempt against an
 * unknown identity belongs to no account (that is what prevents the log from
 * becoming an account-existence oracle), and deleting an account must never
 * delete the security history around it — hence `ON DELETE SET NULL`.
 *
 * Additive and reversible: `down` drops exactly this table and its indexes.
 */
export class AuthEvents1700000002500 implements MigrationInterface {
  name = 'AuthEvents1700000002500';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS auth_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        student_id uuid REFERENCES students(id) ON DELETE SET NULL,
        event_type varchar(40) NOT NULL,
        outcome varchar(16) NOT NULL DEFAULT 'success' CHECK (outcome IN ('success','failure')),
        reason varchar(60) NOT NULL DEFAULT '',
        ip varchar(64) NOT NULL DEFAULT '',
        user_agent varchar(400) NOT NULL DEFAULT '',
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // The panel and the retention job both walk the table newest-first.
    await q.query(`CREATE INDEX IF NOT EXISTS auth_events_created_idx ON auth_events (created_at DESC)`);
    // Filter by event type (the panel's main filter).
    await q.query(
      `CREATE INDEX IF NOT EXISTS auth_events_type_idx ON auth_events (event_type, created_at DESC)`
    );
    // "Show me this account's history": one partial index per identity column.
    await q.query(
      `CREATE INDEX IF NOT EXISTS auth_events_user_idx ON auth_events (user_id, created_at DESC) WHERE user_id IS NOT NULL`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS auth_events_student_idx ON auth_events (student_id, created_at DESC) WHERE student_id IS NOT NULL`
    );
    // Detecting failed sign-ins is the most common admin query; a partial index
    // keeps it cheap without indexing the (much larger) success side.
    await q.query(
      `CREATE INDEX IF NOT EXISTS auth_events_failure_idx ON auth_events (created_at DESC) WHERE outcome = 'failure'`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS auth_events_failure_idx`);
    await q.query(`DROP INDEX IF EXISTS auth_events_student_idx`);
    await q.query(`DROP INDEX IF EXISTS auth_events_user_idx`);
    await q.query(`DROP INDEX IF EXISTS auth_events_type_idx`);
    await q.query(`DROP INDEX IF EXISTS auth_events_created_idx`);
    await q.query(`DROP TABLE IF EXISTS auth_events`);
  }
}
