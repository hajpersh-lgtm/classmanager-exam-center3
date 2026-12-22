import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 46 — the authenticated teacher's answer confirmation
 * for one reviewed CMQ draft.
 *
 * Before this version the answer's origin travelled only as a *claim* inside
 * the package: the offline reader marks a key the teacher rewrote with
 * `provenance: "teacher_confirmed"`, and the server accepted that string as a
 * traceable origin. A string in a request body is not a teacher action, so a
 * direct API request could hand itself an auto-gradable question by writing it.
 *
 * This table is the record of the real action. One row per review session and
 * draft, written only by the server's own answer-confirmation route from the
 * authenticated session, carrying:
 *
 *  - who confirmed (`teacher_id`) and in which session (`review_id`,
 *    `workspace_id`) and for which draft (`draft_key`),
 *  - the SHA-256 of the normalized answer (`answer_fingerprint`) and of the
 *    whole reviewed content (`content_hash`), so a later edit to either one
 *    invalidates the confirmation instead of inheriting it,
 *  - the server clock (`confirmed_at`),
 *  - and the server's HMAC over all of the above (`signature`), so a row that
 *    is not exactly what this server issued proves nothing.
 *
 * It is deliberately a separate table from `cmq_import_approvals`: a teacher's
 * approval of a question's *content* is a different decision from an explicit
 * confirmation that its *answer key* is correct, and neither may authorize the
 * other.
 *
 * Purely additive. Nothing is back-filled: a review session opened before this
 * version has no answer confirmation, so a `teacher_confirmed` claim in it is
 * refused by the automatic-mode gate until the teacher confirms the key — which
 * is the honest state.
 */
export class CmqAnswerConfirmations1700000004600 implements MigrationInterface {
  name = 'CmqAnswerConfirmations1700000004600';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS cmq_answer_confirmations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        review_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        teacher_id uuid NOT NULL,
        draft_key varchar(64) NOT NULL,
        answer_fingerprint varchar(64) NOT NULL,
        content_hash varchar(64) NOT NULL,
        confirmed_at timestamptz NOT NULL DEFAULT now(),
        signature varchar(64) NOT NULL,
        CONSTRAINT cmq_answer_confirmations_review_draft_uq UNIQUE (review_id, draft_key)
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS cmq_answer_confirmations_owner_idx
        ON cmq_answer_confirmations (workspace_id, teacher_id, review_id)
    `);
  }

  /**
   * Rollback policy (data-safe, the same gate as migrations 34 and 43):
   *
   * `down()` drops the only proof of which teacher confirmed which answer, so it
   * is refused while the table holds a row unless the operator explicitly
   * acknowledges the loss with `cmq.allow_destructive_rollback = 'on'`. A
   * refused rollback changes nothing; the safe path is a `pg_dump` of the table
   * first.
   *
   * The rollback also removes a table the *current* application code reads at
   * both approval and import, so it is only valid together with a code rollback
   * — never as a schema-only operation on a live application.
   */
  public async down(q: QueryRunner): Promise<void> {
    const [{ confirmations }] = await q.query(`SELECT count(*)::int AS confirmations FROM cmq_answer_confirmations`);
    if (Number(confirmations) > 0) {
      const [setting] = await q.query(`SELECT current_setting('cmq.allow_destructive_rollback', true) AS flag`);
      if (String((setting && setting.flag) || '').trim().toLowerCase() !== 'on') {
        throw new Error(
          `Refusing to roll back the CMQ answer-confirmation migration: it would permanently delete ${confirmations} ` +
            'answer confirmation(s), the only proof of which teacher confirmed which answer. Back them up first ' +
            '(pg_dump --table=cmq_answer_confirmations --data-only <database>), then, only if the loss is intended, ' +
            "run with cmq.allow_destructive_rollback = 'on' (for example: ALTER DATABASE <database> SET " +
            'cmq.allow_destructive_rollback = \'on\'). Nothing was changed by this attempt.'
        );
      }
    }
    await q.query('DROP TABLE IF EXISTS cmq_answer_confirmations');
  }
}
