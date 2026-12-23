import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 48 — the monitoring events of one attempt.
 *
 * An exam may monitor the behaviours a teacher should know about while it runs:
 * a hidden tab, a paste into an answer box, a dropped connection, a refused
 * write. Each is one row here, and the row carries the *fact* only:
 *
 *  - `kind` — what happened, from a fixed list the API validates,
 *  - `occurred_at` — the **server's** clock, never a time the browser supplied,
 *  - `duration_ms` — how long the student was away, when the event has an extent,
 *  - `attempt_id` / `workspace_id` — which sheet the evidence belongs to.
 *
 * What is deliberately *not* stored: the clipboard's content, the text of the
 * page behind the tab, keystrokes, or anything else the student did outside the
 * answer boxes. The feature reports behaviour to a teacher; it never records
 * what the student was reading or copying.
 *
 * The table is additive and starts empty. An exam that does not enable
 * monitoring writes no row at all, and every historical attempt has none — the
 * teacher's sheet shows the section as empty rather than implying an absence of
 * events is proof of honest behaviour.
 *
 * `ON DELETE CASCADE` from `exam_attempts` matches `exam_answers`: deleting an
 * attempt (a workspace teardown, a backup restore) takes its own evidence with
 * it and can never leave an orphan.
 *
 * Rollback: `down()` drops the table, which deletes recorded evidence for
 * attempts that already ran. It is only valid together with a code rollback —
 * the current application writes and reads the table — and an operator who
 * wants the evidence should take `pg_dump --table=exam_proctoring_events
 * --data-only` first.
 */
export class ExamProctoringEvents1700000004800 implements MigrationInterface {
  name = 'ExamProctoringEvents1700000004800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS exam_proctoring_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        attempt_id uuid NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL,
        kind varchar(40) NOT NULL,
        duration_ms integer,
        occurred_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // The only read this table serves: one attempt's events, in time order.
    await q.query(`
      CREATE INDEX IF NOT EXISTS exam_proctoring_events_attempt_idx
        ON exam_proctoring_events (attempt_id, occurred_at)
    `);
    // The per-attempt cap the API enforces is counted before every insert.
    await q.query(`
      CREATE INDEX IF NOT EXISTS exam_proctoring_events_workspace_idx
        ON exam_proctoring_events (workspace_id, occurred_at)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS exam_proctoring_events');
  }
}
