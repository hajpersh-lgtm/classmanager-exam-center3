import { QueryRunner } from 'typeorm';

/**
 * Shared constants and data statements for the central reports migration
 * (schema version 28).
 *
 * They live outside the migration file on purpose: the migration registry test
 * requires every `NNNNNNNNNNNNN-*.ts` file to export exactly one migration
 * class, and the backfill statement is also exercised directly by the
 * integration suite to prove it is idempotent.
 */
export const CONTENT_REPORT_ENTITY_TYPES = ['question', 'shared_exam', 'game'] as const;
export const CONTENT_REPORT_STATUSES = ['open', 'under_review', 'accepted', 'rejected', 'referred', 'resolved'] as const;
export const CONTENT_REPORT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

/**
 * Backfills every legacy question report that does not yet have a unified row.
 *
 * Exported so the integration suite can prove the statement is idempotent
 * against a real database: running it twice must insert zero the second time.
 * The `NOT EXISTS` guard and the unique index on `legacy_id` are independent
 * protections; either alone prevents a duplicate.
 */
export async function backfillQuestionReports(q: Pick<QueryRunner, 'query'>): Promise<number> {
  const rows = await q.query(`
    INSERT INTO content_reports
      (entity_type, entity_id, category, severity, description, evidence,
       reporter_user_id, reporter_workspace_id, reporter_anonymous,
       status, resolved_by, resolved_at, legacy_source, legacy_id, created_at, updated_at)
    SELECT 'question',
           qr.question_id,
           'content',
           'medium',
           qr.note,
           jsonb_build_object('legacyReason', qr.reason),
           qr.reporter_user_id,
           qr.workspace_id,
           false,
           CASE qr.status
             WHEN 'resolved' THEN 'resolved'
             WHEN 'dismissed' THEN 'rejected'
             ELSE 'open'
           END,
           qr.resolved_by,
           qr.resolved_at,
           'question_report',
           qr.id,
           qr.created_at,
           COALESCE(qr.resolved_at, qr.created_at)
      FROM question_reports qr
     WHERE NOT EXISTS (
       SELECT 1 FROM content_reports cr WHERE cr.legacy_id = qr.id
     )
     ON CONFLICT DO NOTHING
     RETURNING id
  `);
  return Array.isArray(rows) ? rows.length : 0;
}
