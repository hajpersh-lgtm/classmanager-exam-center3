import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 47 — referential integrity for the answer-confirmation
 * records.
 *
 * Version 46 created `cmq_answer_confirmations` without foreign keys, which left
 * three ways for the record of a teacher's answer confirmation to drift into an
 * inconsistent state:
 *
 *  - a confirmation could outlive the review session that issued it, although
 *    the session is the only thing that proves who confirmed what and when,
 *  - a confirmation could name a workspace that no longer exists, so a row
 *    scoped by workspace could never be read again, and
 *  - a confirmation could name a teacher that no longer exists, so the action it
 *    records would be attributed to nobody.
 *
 * The constraints below make those states impossible:
 *
 *  | relationship                              | on delete of the parent |
 *  | ----------------------------------------- | ----------------------- |
 *  | answer confirmation → review session      | CASCADE                 |
 *  | answer confirmation → workspace           | CASCADE                 |
 *  | answer confirmation → teacher (user)      | CASCADE                 |
 *
 * A confirmation has no meaning without the session that issued it, and it is
 * scoped to a workspace and a teacher exactly like the session is (migration 44
 * gives those two the same CASCADE behaviour), so it goes with each of them. The
 * application soft-deletes users, so the teacher key is a safety net rather than
 * a workflow.
 *
 * Orphan policy: detect, never repair. Before a single constraint is added the
 * migration counts the rows that would violate one. A confirmation row is the
 * only proof that a teacher confirmed an answer, so this migration never deletes
 * one and never rewrites it to fit: if an orphan exists it aborts with a message
 * that names the counts, the query that lists the rows and the two legitimate
 * ways out (restore the missing parent, or quarantine the row deliberately), and
 * it leaves the schema and the data exactly as they were. An abort of the whole
 * chain is the safe outcome — a silently repaired proof of a teacher's action
 * would be a worse one.
 *
 * Idempotency: the orphan check runs first, then every constraint is dropped
 * (`IF EXISTS`) and re-added, so a re-run — after a partial run, or after a
 * rollback of these three keys alone — converges on the definitions above. A
 * valid confirmation row is never touched: adding a key validates the rows and
 * changes none of them.
 *
 * Rollback policy: `down()` drops the three foreign keys only. It keeps the table
 * and every row: the confirmations are proof of teacher actions, and migration
 * 46 owns the table itself, so removing the relationships is the whole of what
 * this version added.
 */
export class CmqAnswerConfirmationIntegrity1700000004700 implements MigrationInterface {
  name = 'CmqAnswerConfirmationIntegrity1700000004700';

  /** name → constraint definition; applied in this order, dropped in reverse. */
  private static readonly CONSTRAINTS: Array<[string, string]> = [
    [
      'cmq_answer_confirmations_review_fk',
      'FOREIGN KEY (review_id) REFERENCES cmq_import_reviews(id) ON DELETE CASCADE'
    ],
    [
      'cmq_answer_confirmations_workspace_fk',
      'FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE'
    ],
    [
      'cmq_answer_confirmations_teacher_fk',
      'FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE'
    ]
  ];

  public async up(q: QueryRunner): Promise<void> {
    // 1. The table this version adds relationships to is migration 46's. If it is
    //    missing the chain is out of order, and saying so is better than adding
    //    nothing silently.
    const [presence] = await q.query(
      `SELECT to_regclass('public.cmq_answer_confirmations') IS NOT NULL AS present`
    );
    if (!presence || presence.present !== true) {
      throw new Error(
        'Refusing to add referential integrity to cmq_answer_confirmations: the table does not exist. ' +
          'Migration 1700000004600 (CmqAnswerConfirmations) has to be applied first.'
      );
    }
    // 2. Detect the rows a key would reject. Nothing is deleted, archived or
    //    rewritten here: a confirmation is the only proof of a teacher's action.
    const [orphans] = await q.query(`
      SELECT
        (SELECT count(*)::int FROM cmq_answer_confirmations c
          WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews r WHERE r.id = c.review_id)) AS review_orphans,
        (SELECT count(*)::int FROM cmq_answer_confirmations c
          WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = c.workspace_id)) AS workspace_orphans,
        (SELECT count(*)::int FROM cmq_answer_confirmations c
          WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = c.teacher_id)) AS teacher_orphans
    `);
    const reviewOrphans = Number((orphans && orphans.review_orphans) || 0);
    const workspaceOrphans = Number((orphans && orphans.workspace_orphans) || 0);
    const teacherOrphans = Number((orphans && orphans.teacher_orphans) || 0);
    const total = reviewOrphans + workspaceOrphans + teacherOrphans;
    if (total > 0) {
      throw new Error(
        `Refusing to add referential integrity to cmq_answer_confirmations: ${total} row(s) reference a parent that does not exist ` +
          `(${reviewOrphans} review session(s), ${workspaceOrphans} workspace(s), ${teacherOrphans} teacher(s)). ` +
          'These rows are the only proof of which teacher confirmed which answer, so this migration never deletes or rewrites them. ' +
          'List them with: SELECT c.* FROM cmq_answer_confirmations c ' +
          'WHERE NOT EXISTS (SELECT 1 FROM cmq_import_reviews r WHERE r.id = c.review_id) ' +
          'OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = c.workspace_id) ' +
          'OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = c.teacher_id); ' +
          'then either restore the missing parent or quarantine the row deliberately, and run the migration again. ' +
          'Nothing was changed by this attempt.'
      );
    }
    // 3. The three keys, idempotently: a re-run drops the same names and adds
    //    them back, so a partial run converges instead of half-failing.
    for (const [name, definition] of CmqAnswerConfirmationIntegrity1700000004700.CONSTRAINTS) {
      await q.query(`ALTER TABLE cmq_answer_confirmations DROP CONSTRAINT IF EXISTS ${name}`);
      await q.query(`ALTER TABLE cmq_answer_confirmations ADD CONSTRAINT ${name} ${definition}`);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const names = CmqAnswerConfirmationIntegrity1700000004700.CONSTRAINTS.map(([name]) => name).reverse();
    for (const name of names) {
      await q.query(`ALTER TABLE cmq_answer_confirmations DROP CONSTRAINT IF EXISTS ${name}`);
    }
  }
}
