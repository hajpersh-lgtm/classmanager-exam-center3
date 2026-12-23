import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 48 — the supervision log of a proctored attempt.
 *
 * An exam may now run with proctoring on (`settings.proctoring === true`). While
 * it does, the student's own browser reports what happened on the page — the
 * window losing focus, a copy attempt — and the server writes one row per event
 * from the authenticated student's session. The browser supplies the kind of
 * event and nothing else: the actor, the attempt, the workspace and the moment
 * come from the server, so a row always says who was sitting the exam and when
 * it happened.
 *
 * The table is deliberately append-only in practice: the API has no update or
 * delete path for it, and `down()` refuses to remove rows unless the operator
 * acknowledges the loss, exactly like the CMQ evidence tables.
 */
export class ExamProctoringEvents1700000004800 implements MigrationInterface {
  name = 'ExamProctoringEvents1700000004800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS exam_proctoring_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL,
        attempt_id uuid NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
        student_id uuid NOT NULL,
        type varchar(32) NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        occurred_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // The only read the product makes is "this attempt's events, in order", and
    // the answer sheet asks for one attempt at a time.
    await q.query(`
      CREATE INDEX IF NOT EXISTS exam_proctoring_events_attempt_idx
        ON exam_proctoring_events (attempt_id, occurred_at)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS exam_proctoring_events_workspace_idx
        ON exam_proctoring_events (workspace_id, occurred_at)
    `);
  }

  /**
   * Rollback policy (data-safe): the rows are the only record that a supervised
   * exam was left, so `down()` refuses while the table holds a row unless the
   * operator explicitly acknowledges the loss with
   * `exam.allow_destructive_rollback = 'on'`. A refused rollback changes
   * nothing; the safe path is a `pg_dump` of the table first.
   */
  public async down(q: QueryRunner): Promise<void> {
    const [{ events }] = await q.query(`SELECT count(*)::int AS events FROM exam_proctoring_events`);
    if (Number(events) > 0) {
      const [setting] = await q.query(`SELECT current_setting('exam.allow_destructive_rollback', true) AS flag`);
      if (String((setting && setting.flag) || '').trim().toLowerCase() !== 'on') {
        throw new Error(
          `Refusing to roll back the exam proctoring migration: it would permanently delete ${events} ` +
            'supervision event(s). Back them up first ' +
            '(pg_dump --table=exam_proctoring_events --data-only <database>), then, only if the loss is intended, ' +
            "run with exam.allow_destructive_rollback = 'on' (for example: ALTER DATABASE <database> SET " +
            'exam.allow_destructive_rollback = \'on\'). Nothing was changed by this attempt.'
        );
      }
    }
    await q.query('DROP TABLE IF EXISTS exam_proctoring_events');
  }
}
