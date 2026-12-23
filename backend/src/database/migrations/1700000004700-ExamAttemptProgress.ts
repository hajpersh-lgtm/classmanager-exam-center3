import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 47 — the furthest question one attempt has reached.
 *
 * An exam may forbid going back to a previous question. The rule has to be
 * enforced by the server, not by hiding a button: a hand-written request for
 * question 2 after the student reached question 7 must be refused. That needs a
 * per-attempt marker of how far the student got, which the attempt row did not
 * have.
 *
 * `furthest_index` is a position in the attempt's own question order (the order
 * frozen in its snapshot), not a question id: the same exam can be shuffled
 * differently for each student, so a stored id would mean a different position
 * in another attempt.
 *
 * Purely additive, with `DEFAULT 0`:
 *
 *  - every existing attempt starts at 0, which is the first question — exactly
 *    the state an attempt that has not navigated yet is in;
 *  - every existing exam keeps `allowPreviousQuestion` on (the default), so the
 *    column is never consulted for a historical attempt and its behaviour does
 *    not change;
 *  - no row is rewritten and no data is back-filled by a guess.
 *
 * Rollback: dropping the column loses only how far each *running* attempt had
 * got. Attempts already submitted, graded or released do not read it. `down()`
 * therefore drops it without a destructive gate, but it is only valid together
 * with a code rollback, because the current application writes and reads the
 * column on every answer save.
 */
export class ExamAttemptProgress1700000004700 implements MigrationInterface {
  name = 'ExamAttemptProgress1700000004700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE exam_attempts
        ADD COLUMN IF NOT EXISTS furthest_index integer NOT NULL DEFAULT 0
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE exam_attempts DROP COLUMN IF EXISTS furthest_index');
  }
}
