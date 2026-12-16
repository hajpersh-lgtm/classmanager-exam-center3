# Disaster recovery — operational readiness checklist

- **Revision:** `disaster-recovery-baseline` on top of `main` at `fde526c`
- **Scope:** the platform backup centre (`backend/src/modules/backup/`), the migration
  runner, and the health centre (`backend/src/modules/health/`).
- **Rule for this document:** every row says what was *observed*, not what was intended. If a
  step needs a host, a second server or a person's decision, it says so instead of claiming it
  was done. No production host, FTP account, cron, database or TNTcloud resource was accessed
  while producing it.

Read this together with [`SUPER_ADMIN_BACKUP.md`](SUPER_ADMIN_BACKUP.md) (how the feature
works) and [`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md) (the workspace-level JSON backup, a
different mechanism). The rehearsal that produces the missing RTO number — on an isolated copy,
never on Production — is [`DISASTER-RECOVERY-REHEARSAL.md`](DISASTER-RECOVERY-REHEARSAL.md).

---

## 1. Implemented in code

| Capability | Where | Notes |
| --- | --- | --- |
| Consistent encrypted snapshot of every table and every `bytea` asset | `backup.snapshot.ts` (`exportSnapshot`), `backup.crypto.ts` | One `REPEATABLE READ` transaction, server-side cursor, AES-256-GCM with the backup id as authenticated data. |
| Verification that recomputes every table checksum, row count and asset byte total | `backup.snapshot.ts` (`verifyArchive`), `backup.executor.ts` | A backup is `completed` only after its written bytes were re-read and re-checked. |
| Restore of a **same-version** archive inside one transaction | `backup.snapshot.ts` (`applyArchive`), `backup-restore.service.ts` | Truncate + insert in dependency order + validation + commit. |
| Restore of an **older** archive by replaying the real migrations | `backup-restore-forward.ts` | Staging schema `cmec_restore_<12 hex>`, replay to the archive's version, load, forward-migrate, validate, promote. |
| Refusal of a newer or unknown schema, with an actionable message | `backup-restore-forward.ts` (`planForwardRestore`) | `SCHEMA_AHEAD`, `UNKNOWN_SCHEMA_VERSION`, `INVALID_SCHEMA_VERSION`, `SCHEMA_NOT_CURRENT`. |
| Verified safety backup before any cutover | `backup.executor.ts` (`startSafetyBackup`) | The restore refuses to start if the safety snapshot does not complete and verify. |
| One restore at a time, across API instances | `backup-restore.service.ts`, migration `1700000003300` | Partial unique index on active jobs plus `pg_advisory_xact_lock`. |
| Bounded statements and lock waits | `backup-restore.service.ts` | `lock_timeout` 15 s; `statement_timeout` 15 min (30 min on the forward path). |
| Staging-schema lifecycle | `backup-restore-forward.ts`, `backup-runner.service.ts` | Dropped before the job is reported `completed`; a leftover is swept at startup. Only `cmec_restore_<12 hex>` names are ever dropped. |
| Tenant-boundary and asset-reference validation of the restored rows | `backup-restore-forward.ts` (`tenantChecks`), `backup.snapshot.ts` (`referenceChecks`) | Workspace/class/student/enrollment/attempt/grading ownership plus the five asset reference checks. |
| **Live-schema isolation while migrations are replayed** | `backup-restore-forward.ts` (`schemaState`, `assertLiveSchemaUntouched`, `assertRowCountersEnabled`, `extensionsInSchema`) | `search_path` is `staging, public`, so a name that exists in staging always resolves there. The live schema's structure (tables, columns, constraints, indexes, sequences, triggers, enums, and functions **by definition**, not just by signature) **and** its row counters are captured once and compared after **every** replayed migration, after the archive load and after every forward migration. A single difference aborts the restore with the migration and the object named; all DDL/DML is transactional, so the abort rolls it back. An extension installed into the staging schema is refused before the load, and a server that is not collecting row counters (`track_counts` off) refuses the restore before it creates anything — half a guard is not run. |
| **Schema parity beyond table and column names** | `backup-restore-forward.ts` (`compareSchemas`) | Compares column **type**, **nullability**, **identity/generated**, defaults, primary/foreign/unique/check constraints (by definition), indexes, sequences and triggers. *Blocking*: a table or column only one side has, a type/nullability/identity/generated mismatch, a differing constraint definition, and an object this release creates that the live schema lacks. *Reported, enforced live*: a live constraint, index, trigger or sequence staging does not have, and column defaults — promotion writes every writable column explicitly and the live table enforces its own constraints during the insert. |
| **Promotion safety** | `backup-restore-forward.ts` (`promoteStaging`, `cascadeExtraTables`, `resyncSequences`), `backup.snapshot.ts` (`restoreArchiveInto`) | `TRUNCATE … CASCADE` is refused if the cascade would reach a table outside the restore set (the backup history, the migration table) — on the staged promotion **and** on the same-version restore, which truncates the live tables directly. Tables outside the backup are counted before and after and must not change, on either path. Every sequence owned by a restored column is moved past the highest restored id. Row counts per table are re-checked and the tenant/asset invariants are re-run on the promoted rows. Everything stays inside the caller's single transaction. |
| **Migration registry integrity** | `backup-restore-forward.ts` (`registeredMigrations`) | Refuses a missing timestamp, a duplicate timestamp, a duplicate class, an empty registry and an array order that disagrees with the timestamps. `planForwardRestore` only accepts a version that is exactly one of the registered timestamps. |
| Schema state reported by migration **name** | `health.service.ts` (`checkMigrations`) | `current`, `pending`, `inconsistent`, `uninitialised`, `unavailable` — a renamed migration is not hidden by a row count. |
| Structured restore logs with an operation id and no secrets | `backup-restore.service.ts` | `restore.validated`, `restore.completed`, `restore.failed`, `restore.cleanup_failed`; the reason text is never logged, only its length. |
| Audit trail for every backup/restore action | `backup.service.ts`, `backup-restore.service.ts`, `backup-runner.service.ts` | Reuses the existing `audit_events`; a restore replays its own two events after the cutover, idempotently. |

## 2. Verified by automated tests

Run inside the project's compose stack against disposable databases; PostgreSQL **16** locally
and **16 + 18** in CI (`.github/workflows/ci.yml`, backend matrix).

| Suite | What it proves |
| --- | --- |
| `backend/src/test/backup-restore-history.test.ts` (new) | A genuine schema-33 archive and a genuine schema-32 archive are restored by forward migration; the live schema version does not move; the restored rows are the archive's rows; no staging schema survives. Refusals: newer schema, unknown boundary, truncated archive, unexpected table, tenant-boundary violation, promotion that violates a live constraint. A failed forward migration rolls back and drops its staging schema. The abandoned-schema sweep keeps a live restore's schema and removes a dead one. |
| `backend/src/test/backup-restore-isolation.test.ts` (new) | Replaying **every** registered migration, loading an archive and promoting it leaves the live schema structurally identical (structure compared before/after, not just row counts); 706 columns, 242 constraints, 203 indexes and 2 triggers are compared. A migration that reaches a live-only object (`ALTER TABLE migrations …`) is refused, naming the migration, and the live schema is unchanged after the rollback; the same for a migration that only changes live **rows** (row-counter guard) and for a change to a live function's **body** (definition fingerprint). A connection that is not collecting row counters (`track_counts` off) refuses the restore before creating anything. Sequences owned by restored columns move past the restored ids. The registry refuses ambiguous history. A cascade reaching outside the restore set is refused on both promotion paths, a preserved table that moves is refused, and a staged restore never empties a table it must keep. |
| `backend/src/test/migration-isolation.test.ts` (new) | Statically walks every migration's `up()` in registry order and proves each unqualified DDL/DML target is created earlier in the same replay (so staging answers first), refuses schema-qualified references, bare `CREATE EXTENSION`, `CREATE SCHEMA` and `GRANT`/`REVOKE`, and proves the registry lists exactly the migration files that exist. |
| `backend/src/test/backup-restore.test.ts` (existing, extended coverage retained) | Same-version restore, safety backup, corrupted archive demotion, single-use download grants, retention, crash reconciliation, migration rollback/re-apply, authorization. |
| `backend/src/test/health-monitoring.test.ts` (extended) | Healthy/degraded/unavailable, pending-by-name, **skipped migration detected by name**, **unknown applied migration → inconsistent**, uninitialised schema, readiness follows connectivity only. |
| `backend/src/test/migrations.*.test.ts` | Migration gate, resilience, audit rollback, PostgreSQL integration. |
| `node --test tests/*.test.js` | Frontend and release-package logic. |
| `deploy/cpanel/build.sh` | The deployment package still builds with the changed backend. |

Commands used (from the repository root, inside the API container):

```sh
cd backend && npx tsc -p tsconfig.json
DATABASE_URL_TEST=postgres://…@db:5432/cmec_test node --test dist/test/backup-restore-history.test.js
DATABASE_URL_TEST=postgres://…@db:5432/cmec_test node --test dist/test/backup-restore.test.js
DATABASE_URL_TEST=postgres://…@db:5432/cmec_test node --test dist/test/health-monitoring.test.js
```

The two isolation suites are run the same way:

```sh
DATABASE_URL_TEST=postgres://******@db:5432/cmec_test node --test dist/test/backup-restore-isolation.test.js
node --test dist/test/migration-isolation.test.js
```

### 2.1 What the isolation guarantees, and what it does not

**Guaranteed.** No forward restore can commit a change to the live schema before promotion. Every
replayed migration runs with the live schema in `public` on the same connection, so the mechanism is
twofold: ordering (a name that exists in staging always resolves there, and every name the registry
references is created earlier in the replay — proven statically by `migration-isolation.test.ts`,
which also follows the table a `CREATE INDEX … ON` or `CREATE TRIGGER … ON` attaches to and refuses
a quoted target instead of silently skipping a statement it cannot follow) and detection (a
per-migration structural and row-counter comparison of `public`, whose failure aborts the
transaction). The structural half fingerprints each function's **definition**, so a change to a live
function's body or configuration is seen even when its signature is unchanged. The counter half needs
`track_counts`, so a server that is not collecting statistics refuses the restore before creating
anything rather than running with half a guard. PostgreSQL DDL and DML are transactional, so an
abort leaves nothing behind.

**Not prevented, only detected.** PostgreSQL offers no read-only schema in `search_path`, and
creating an event trigger to veto DDL needs superuser rights the application role does not have on
shared hosting; a separate database is unavailable there too. A migration that somehow reaches a
live object therefore holds a lock on it until the abort rolls back — an availability cost during
the restore, never a data change. `public` also stays on the path because the `gin_trgm_ops`
operator class from `pg_trgm` lives there and cannot be resolved without it.

**Not reproduced in staging.** A migration that tests for an object by bare name
(`pg_constraint WHERE conname = …`, `information_schema.columns WHERE table_name = …`) sees the
live schema too, so it can skip creating an object in staging. This is why `compareSchemas`
classifies a *live-only* constraint or trigger as **reported**, not blocking: the promoted rows are
inserted into the live table, whose own constraints are enforced, so violating data fails the
promotion and the transaction rolls back. The two `questions_*_chk` constraints are the current
example, and the restore report records them as reported differences. A **staged-only** constraint
or trigger — an object this release creates that the live schema lacks — is blocking, because the
promotion would leave data unchecked.

## 3. Requires a disposable environment

These cannot be proven here; each needs a second PostgreSQL instance or a copy of the data.

- **A real restore rehearsal on a copy of the production database.** The suite proves the
  pipeline on databases it created; it does not prove the timing or the lock impact on a real
  data volume.
- **Recovery-time measurement (RTO).** How long a restore of the real archive takes (safety
  backup + replay + load + forward migrations + promotion) has not been measured. Measure it
  during the rehearsal and record the number here.
- **A "verify by restoring" job.** Restoring an archive into a disposable database and
  validating the result without touching the live one is the natural next step; it needs a
  second instance (shared hosting cannot `CREATE DATABASE`), so it is not implemented.
- **PostgreSQL 18 rehearsal.** CI runs the suite on 18; the local sandbox used 16. A rehearsal
  should be done on the version the host actually runs.

## 4. Requires real host access

- **Release key identity** for the installed agent: agent `2.1.0` (manifest format 2) is on the host
  with a reported passing preflight, but which `release-signing.pub` is installed, and whether
  `RELEASE_PROVENANCE_KEY` holds its private half, is not recorded. Confirm it before a publish; the
  cron is enabled, so a package the workflow uploads is applied within about five minutes of arriving.
- **`BACKUP_DIR` on durable storage** (the Docker image expects the named volume
  `/var/lib/xdars-backups`; cPanel needs a path outside the served root). Confirm the path, its
  permissions (`0700`) and that it survives a deploy.
- **`BACKUP_ENCRYPTION_KEY` in the host secret store**, backed up separately from the archives.
- **The release cron** is **enabled** (`*/5 * * * *`) and stays as it is; this phase neither enabled
  nor changed it.
- **An off-host copy** of the archives (and the key) is still a manual, external step.

## 5. Requires explicit human approval

- **Any restore against production**: the administrator password (`backup.restore`), a written
  reason, the typed environment name, and — in production — the separate checkbox and the
  literal `RESTORE`.
- **A maintenance window.** The cutover transaction holds locks; writes block until it commits.
- **Deleting an archive**, changing retention, or shortening `keepMinimum`.
- **Merging this PR and publishing a release** (owner-gated; never automatic).

## 6. Still unsupported or not verified

| Item | Status |
| --- | --- |
| Downgrading a database to an older schema | **Not supported, by design.** An archive from a newer release is refused (`SCHEMA_AHEAD`). |
| Point-in-time recovery (WAL archiving) | **Not implemented.** Recovery granularity is the newest verified archive. |
| Rollback of a shipped migration | **No automatic rollback.** Migrations are forward-only; recovery is restoring an archive. |
| Atomic promotion across several databases or an object store | **Not applicable today** (one PostgreSQL database holds everything) and **not implemented** if one is added. |
| Periodic automatic verification of archives | **Not implemented**; `verify` proves archive integrity, not restorability. |
| Key rotation | **Not implemented.** Replacing `BACKUP_ENCRYPTION_KEY` makes existing archives unreadable. |
| Compression | Archives are not compressed beyond what PostgreSQL and JSON give. |
| RPO / RTO numbers | **Not measured.** RPO is the age of the newest verified archive; the default schedule is *disabled* (`scheduleEnabled: false`), so it is operator-driven until someone enables it. |
| Real-host rehearsal of a restore | **Not performed** and not claimed. |
| Concurrent restore from two API instances | Prevented by the partial unique index and the advisory lock; proven by construction and the existing suite, not by a multi-instance load test. |
| Automatic legacy `students.workspace_id` → membership conversion | **Not implemented.** Legacy accounts keep workspace access through that column, and a restore can bring the column back. The audit, the idempotent conversion and the independent test that would cover it are planned in [`BACKUP-COMPATIBILITY.md`](BACKUP-COMPATIBILITY.md). |
| Blocking a restore that would re-activate a removed membership | **Not implemented, by decision.** A restore is a full restore of the historical state and is allowed to re-activate memberships; the post-restore membership check in the pre-flight below is the control. |

---

## Pre-flight for a real restore (operator)

1. Confirm the archive is `completed` and verified, and that the preflight shows
   `compatible: true`. Read `restoreMode` and `forwardMigrations`.
2. Confirm the two national-code keys and `BACKUP_ENCRYPTION_KEY` are the ones the archive was
   taken with. An archive restored under a different key leaves students unable to sign in.
3. Take an off-host copy of the archive you are about to restore, and of the current safety
   backup once it exists.
4. Announce the maintenance window: sessions are invalidated and writes block during the
   cutover.
5. Run the restore, watch the stages, and read the job's `validation` block on success.
6. Check **مرکز سلامت**: schema state `current`, no open incident.
7. Sign in as a teacher and as one student; open one exam result and one student photo.
8. **Mandatory after every restore: verify active memberships and each student's workspace
   access.** The restore writes the historical state, so a membership that was removed after
   the archive was taken is active again — this is allowed and not blocked by the restore, and
   it is why the check is not optional. List the `active` memberships of the workspace, list
   the legacy `students.workspace_id` accounts that hold access without a membership row, and
   open the workspace as one restored student. Remove anything that should no longer be active.
   A workspace-level version 1 import restores no memberships at all, and no automatic
   legacy-to-membership conversion runs.
9. If the job ended `failed` or `rolled_back`, the database is unchanged — read the error code
   (`TENANT_MISMATCH`, `INCOMPATIBLE`, `CHECKSUM_MISMATCH`, `MIGRATION_FAILED`, …) and fix the
   cause before retrying.
