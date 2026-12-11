import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 27 — super-admin moderation of shared content.
 *
 * Shared exams and games gain an administrative moderation state that is kept
 * separately from their publication state:
 *
 *  - `moderation_status` is '' (no administrative decision), 'approved',
 *    'rejected', 'suspended' or 'revoked';
 *  - `moderation_reason` carries the written reason a destructive decision
 *    requires (never the teacher's own data);
 *  - `moderated_by` / `moderated_at` record who decided and when.
 *
 * Nothing here rewrites a published snapshot, a version, a recipient, an
 * assignment, an attempt, a score or an owner: the columns only add a decision
 * that the public bank reads. Existing rows get '' and NULL, which means "no
 * administrative decision yet" — no historical data is fabricated.
 *
 * The two indexes serve the admin directory, which always filters a
 * (moderation_status, status) pair on these tables.
 *
 * Safe rollback: `down` refuses to remove moderation columns once any decision
 * has been recorded. This prevents a schema rollback from silently erasing the
 * current moderation state; export/restore that state explicitly before a
 * deliberate destructive rollback.
 */
export class ContentModeration1700000002700 implements MigrationInterface {
  name = 'ContentModeration1700000002700';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE shared_exams
        ADD COLUMN IF NOT EXISTS moderation_status varchar(20) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS moderation_reason text NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS moderated_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS moderated_at timestamptz
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS shared_exams_moderation_status_idx
        ON shared_exams (moderation_status, status)
    `);

    await q.query(`
      ALTER TABLE games
        ADD COLUMN IF NOT EXISTS moderation_status varchar(20) NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS moderation_reason text NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS moderated_by uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS moderated_at timestamptz
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS games_moderation_status_idx
        ON games (moderation_status, status)
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Check both tables before executing any DDL. If either contains a decision,
    // abort the entire rollback rather than silently deleting administrative
    // state. The audit trail is not a substitute for the current moderation
    // state consumed by public-bank reads.
    const [sharedExamState, gameState] = await Promise.all([
      q.query(`
        SELECT EXISTS (
          SELECT 1 FROM shared_exams
          WHERE moderation_status <> ''
             OR moderation_reason <> ''
             OR moderated_by IS NOT NULL
             OR moderated_at IS NOT NULL
        ) AS has_decisions
      `),
      q.query(`
        SELECT EXISTS (
          SELECT 1 FROM games
          WHERE moderation_status <> ''
             OR moderation_reason <> ''
             OR moderated_by IS NOT NULL
             OR moderated_at IS NOT NULL
        ) AS has_decisions
      `)
    ]);

    if (sharedExamState?.[0]?.has_decisions || gameState?.[0]?.has_decisions) {
      throw new Error(
        'Refusing to roll back ContentModeration: moderation decisions exist. ' +
        'Export and explicitly preserve moderation state before a destructive schema rollback.'
      );
    }

    await q.query(`DROP INDEX IF EXISTS games_moderation_status_idx`);
    await q.query(`
      ALTER TABLE games
        DROP COLUMN IF EXISTS moderated_at,
        DROP COLUMN IF EXISTS moderated_by,
        DROP COLUMN IF EXISTS moderation_reason,
        DROP COLUMN IF EXISTS moderation_status
    `);

    await q.query(`DROP INDEX IF EXISTS shared_exams_moderation_status_idx`);
    await q.query(`
      ALTER TABLE shared_exams
        DROP COLUMN IF EXISTS moderated_at,
        DROP COLUMN IF EXISTS moderated_by,
        DROP COLUMN IF EXISTS moderation_reason,
        DROP COLUMN IF EXISTS moderation_status
    `);
  }
}
