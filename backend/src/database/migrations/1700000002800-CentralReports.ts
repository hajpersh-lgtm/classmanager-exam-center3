import { MigrationInterface, QueryRunner } from 'typeorm';
import { backfillQuestionReports } from '../backfills/central-reports';

/**
 * Database schema version 28 — the central reports & moderation center.
 *
 * A single `content_reports` table unifies reports about shared content
 * (questions, shared exams and games) so one super-admin inbox can triage them.
 * It is purely additive:
 *
 *  - the legacy `question_reports` table and its API keep working untouched;
 *  - every historical question report is backfilled exactly once, keyed by
 *    `legacy_id` (a unique index), so re-running the backfill cannot duplicate;
 *  - a report points at its subject through a polymorphic
 *    `(entity_type, entity_id)` pair. No foreign key is possible across three
 *    tables, so the moderation centre resolves the subject at read time and
 *    never deletes content from this path;
 *  - `legacy_id` keeps a real foreign key to `question_reports` with
 *    `ON DELETE SET NULL`: a legacy row can never be orphaned into a broken id.
 *
 * `content_report_events` is the immutable timeline (assignment, review,
 * decisions, moderation actions). Every sensitive transition writes one row in
 * the same transaction as the state change, so history survives a failed
 * operation (nothing commits) and cannot be silently skipped.
 *
 * Safe rollback: `down` refuses to drop anything once a report that is not a
 * pure backfill row exists, or once any timeline event exists. The backfilled
 * rows are derived from `question_reports`, which is never touched, so dropping
 * them loses no report history; anything created or decided in the centre is
 * refused instead of erased.
 */

export class CentralReports1700000002800 implements MigrationInterface {
  name = 'CentralReports1700000002800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS content_reports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        entity_type varchar(40) NOT NULL,
        entity_id uuid NOT NULL,
        category varchar(40) NOT NULL DEFAULT 'content',
        severity varchar(20) NOT NULL DEFAULT 'medium',
        description text NOT NULL DEFAULT '',
        evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
        reporter_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        reporter_workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
        reporter_anonymous boolean NOT NULL DEFAULT false,
        reporter_ip varchar(64) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'open',
        assigned_to uuid REFERENCES users(id) ON DELETE SET NULL,
        assigned_at timestamptz,
        decision varchar(20) NOT NULL DEFAULT '',
        decision_reason text NOT NULL DEFAULT '',
        resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
        resolved_at timestamptz,
        legacy_source varchar(40) NOT NULL DEFAULT '',
        legacy_id uuid REFERENCES question_reports(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT content_reports_status_chk
          CHECK (status IN ('open','under_review','accepted','rejected','referred','resolved')),
        CONSTRAINT content_reports_severity_chk
          CHECK (severity IN ('low','medium','high','critical')),
        CONSTRAINT content_reports_entity_type_chk
          CHECK (entity_type IN ('question','shared_exam','game'))
      )
    `);

    // One unified row per legacy report, whatever path created it. This is the
    // hard guarantee that neither the backfill nor a live mirror can duplicate.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS content_reports_legacy_uq
        ON content_reports (legacy_id) WHERE legacy_id IS NOT NULL
    `);
    // The inbox always filters a status and sorts by recency.
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_reports_status_idx
        ON content_reports (status, created_at DESC)
    `);
    // Detail and duplicate detection resolve the subject by (type, id).
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_reports_entity_idx
        ON content_reports (entity_type, entity_id)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_reports_severity_idx
        ON content_reports (severity, status)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_reports_assigned_idx
        ON content_reports (assigned_to, status)
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS content_report_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        report_id uuid NOT NULL REFERENCES content_reports(id) ON DELETE CASCADE,
        action varchar(40) NOT NULL,
        actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        reason text NOT NULL DEFAULT '',
        from_status varchar(20) NOT NULL DEFAULT '',
        to_status varchar(20) NOT NULL DEFAULT '',
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS content_report_events_report_idx
        ON content_report_events (report_id, created_at)
    `);

    await backfillQuestionReports(q);
  }

  public async down(q: QueryRunner): Promise<void> {
    const state = await q.query(`
      SELECT
        (SELECT COUNT(*)::int FROM content_reports
          WHERE legacy_source IS DISTINCT FROM 'question_report') AS non_backfill,
        (SELECT COUNT(*)::int FROM content_report_events) AS events
    `);
    const row = Array.isArray(state) ? state[0] : null;
    if (Number(row?.non_backfill) > 0 || Number(row?.events) > 0) {
      throw new Error(
        'Refusing to roll back CentralReports: reports created or decided in the ' +
        'moderation centre exist. Export and explicitly preserve them before a ' +
        'destructive schema rollback. Backfilled legacy question reports remain ' +
        'available in question_reports.'
      );
    }

    await q.query(`DROP TABLE IF EXISTS content_report_events`);
    await q.query(`DROP TABLE IF EXISTS content_reports`);
  }
}
