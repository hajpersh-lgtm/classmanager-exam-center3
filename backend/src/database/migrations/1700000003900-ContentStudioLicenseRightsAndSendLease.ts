import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 39 — independent license rights, permission revision,
 * source send leases and auditable quota reservation expiry.
 *
 * Backward-compatible and fail-closed:
 *  - `educational_sources` gains four independent rights. Existing rows are
 *    backfilled ONLY from the old enum where the meaning is unambiguous:
 *      internal_only       -> allow_internal_use
 *      derivative_allowed  -> allow_derivative_creation
 *      public_allowed / public_distribution_allowed -> NO right (ambiguous
 *        legal scope; require explicit human review/assignment)
 *      needs_review / prohibited -> NO right
 *    The old `external_provider_allowed` flag is deliberately NOT copied into
 *    `allow_external_ai_processing`: external processing requires an explicit
 *    new grant.
 *  - `educational_sources.permission_revision` increments on every license /
 *    rights / active / archive change; generation claims record the revision
 *    and re-check it before sending and before persisting.
 *  - `source_send_leases` is a short-lived, auditable lease
 *    that blocks license/archive/deactivate changes while source text is being
 *    sent to a provider, without holding a database lock across the network call.
 *  - `ai_content_request_sources.permission_revision` records the revision
 *    claimed for each source.
 *  - `ai_content_usage.reserved_until` / `run_token` let quota recovery decide
 *    whether an expired reservation still belongs to an active run.
 */
export class ContentStudioLicenseRightsAndSendLease1700000003900 implements MigrationInterface {
  name = 'ContentStudioLicenseRightsAndSendLease1700000003900';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS allow_internal_use boolean NOT NULL DEFAULT false`
    );
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS allow_derivative_creation boolean NOT NULL DEFAULT false`
    );
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS allow_external_ai_processing boolean NOT NULL DEFAULT false`
    );
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS allow_public_distribution boolean NOT NULL DEFAULT false`
    );
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS permission_revision bigint NOT NULL DEFAULT 1`
    );

    // Conservative one-time backfill from the legacy enum only.
    await q.query(`
      UPDATE educational_sources
         SET allow_internal_use = (license_status = 'internal_only'),
             allow_derivative_creation = (license_status = 'derivative_allowed'),
             allow_external_ai_processing = false,
             allow_public_distribution = false,
             permission_revision = GREATEST(permission_revision, 2)
    `);

    await q.query(
      `ALTER TABLE ai_content_request_sources ADD COLUMN IF NOT EXISTS permission_revision bigint`
    );
    await q.query(`
      UPDATE ai_content_request_sources rs
         SET permission_revision = s.permission_revision
        FROM educational_sources s
       WHERE rs.source_id = s.id AND rs.permission_revision IS NULL
    `);

    await q.query(
      `ALTER TABLE ai_content_usage ADD COLUMN IF NOT EXISTS reserved_until timestamptz`
    );
    await q.query(
      `ALTER TABLE ai_content_usage ADD COLUMN IF NOT EXISTS run_token uuid`
    );
    await q.query(`
      UPDATE ai_content_usage
         SET reserved_until = created_at + interval '10 minutes'
       WHERE status = 'reserved' AND reserved_until IS NULL
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS source_send_leases (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        source_id uuid NOT NULL,
        request_id uuid NOT NULL,
        run_token uuid NOT NULL,
        permission_revision bigint NOT NULL,
        provider_kind varchar(20) NOT NULL DEFAULT '',
        acquired_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        released_at timestamptz,
        release_reason varchar(40) NOT NULL DEFAULT ''
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS educational_source_send_leases_source_idx
         ON source_send_leases (source_id)
       WHERE released_at IS NULL`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS educational_source_send_leases_request_idx
         ON source_send_leases (request_id, run_token)`
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS educational_source_send_leases_active_uq
         ON source_send_leases (source_id, request_id, run_token)
       WHERE released_at IS NULL`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS source_send_leases`);
    await q.query(`ALTER TABLE ai_content_usage DROP COLUMN IF EXISTS run_token`);
    await q.query(`ALTER TABLE ai_content_usage DROP COLUMN IF EXISTS reserved_until`);
    await q.query(`ALTER TABLE ai_content_request_sources DROP COLUMN IF EXISTS permission_revision`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS permission_revision`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS allow_public_distribution`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS allow_external_ai_processing`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS allow_derivative_creation`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS allow_internal_use`);
  }
}
