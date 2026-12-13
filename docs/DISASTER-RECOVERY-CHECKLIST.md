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
different mechanism).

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
| Schema state reported by migration **name** | `health.service.ts` (`checkMigrations`) | `current`, `pending`, `inconsistent`, `uninitialised`, `unavailable` — a renamed migration is not hidden by a row count. |
| Structured restore logs with an operation id and no secrets | `backup-restore.service.ts` | `restore.validated`, `restore.completed`, `restore.failed`, `restore.cleanup_failed`; the reason text is never logged, only its length. |
| Audit trail for every backup/restore action | `backup.service.ts`, `backup-restore.service.ts`, `backup-runner.service.ts` | Reuses the existing `audit_events`; a restore replays its own two events after the cutover, idempotently. |

## 2. Verified by automated tests

Run inside the project's compose stack against disposable databases; PostgreSQL **16** locally
and **16 + 18** in CI (`.github/workflows/ci.yml`, backend matrix).

| Suite | What it proves |
| --- | --- |
| `backend/src/test/backup-restore-history.test.ts` (new) | A genuine schema-33 archive and a genuine schema-32 archive are restored by forward migration; the live schema version does not move; the restored rows are the archive's rows; no staging schema survives. Refusals: newer schema, unknown boundary, truncated archive, unexpected table, tenant-boundary violation, promotion that violates a live constraint. A failed forward migration rolls back and drops its staging schema. The abandoned-schema sweep keeps a live restore's schema and removes a dead one. |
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

- **Host agent upgrade to manifest format 2** (`deploy/cpanel/agent/apply-release.mjs`) and the
  install of `release-signing.pub` outside the FTP chroot. Until then a production publish is
  refused by design and the host keeps enforcing only format 1.
- **`BACKUP_DIR` on durable storage** (the Docker image expects the named volume
  `/var/lib/xdars-backups`; cPanel needs a path outside the served root). Confirm the path, its
  permissions (`0700`) and that it survives a deploy.
- **`BACKUP_ENCRYPTION_KEY` in the host secret store**, backed up separately from the archives.
- **The release cron** stays as it is; this phase neither enabled nor changed it.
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
8. If the job ended `failed` or `rolled_back`, the database is unchanged — read the error code
   (`TENANT_MISMATCH`, `INCOMPATIBLE`, `CHECKSUM_MISMATCH`, `MIGRATION_FAILED`, …) and fix the
   cause before retrying.
