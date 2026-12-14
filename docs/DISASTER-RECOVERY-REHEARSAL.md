# Disaster recovery rehearsal

- **Purpose:** turn "the restore pipeline is tested" into "a restore of a real archive, on a copy
  of real data, took this long and produced these numbers".
- **Status: not performed.** This document is the procedure and the recording sheet. Running it
  needs a disposable database, a real archive and the backup key — none of which were touched in
  this phase. Nothing here was executed against Production or TNTcloud.
- **Hard rule:** the rehearsal never points at Production. Every command below names the disposable
  copy. If a step cannot be done without the production database, it is skipped and recorded as a
  blocker, not approximated.

Read with [`SUPER_ADMIN_BACKUP.md`](SUPER_ADMIN_BACKUP.md) (how the backup centre works),
[`DISASTER-RECOVERY-CHECKLIST.md`](DISASTER-RECOVERY-CHECKLIST.md) (what is implemented and what is
still unsupported) and [`PRODUCTION-RELEASE-READINESS.md`](PRODUCTION-RELEASE-READINESS.md) (§4).

---

## 1. What is already proven, and what a rehearsal adds

| Question | Answered by | Status |
| --- | --- | --- |
| Does a same-version archive restore? | `backend/src/test/backup-restore.test.ts` | Proven on disposable databases |
| Does an **older** archive restore by replaying real migrations? | `backend/src/test/backup-restore-history.test.ts` | Proven (schema 32 → 33 and back-fill paths) |
| Can replaying migrations touch the live schema? | `backend/src/test/backup-restore-isolation.test.ts` | Proven: structure compared before/after every migration |
| Do archives survive a container rebuild? | `compose.production.yaml` + the CI `docker` job (write into the volume, recreate, read back) | Proven for the declared volume |
| **How long does a restore of the real archive take?** | **This rehearsal** | **Not measured** |
| **Does it hold up on the real data volume and the host's PostgreSQL major?** | **This rehearsal** | **Not measured** |

A `verify` run is not a rehearsal: it decrypts and re-checks the archive, it does not restore it.

## 2. Prerequisites

| # | Item | Notes |
| --- | --- | --- |
| 1 | A disposable PostgreSQL **16 or 18** — a container, never the host | `docker run --rm -d --name cmec-dr-rehearsal -e POSTGRES_PASSWORD=rehearsal -p 55432:5432 postgres:16-alpine` (or `18-alpine` to match the host) |
| 2 | A **copy** of a real archive, taken off-host | Never the only copy; the rehearsal may drop it |
| 3 | `BACKUP_ENCRYPTION_KEY` **as it was when the archive was taken** | A different key makes the archive unreadable by design. Use a rehearsal copy of the key; do not print it, do not paste it into a shell that logs |
| 4 | The two national-code keys the archive was written with | A restore under different keys leaves students unable to sign in — that is a rehearsal finding, not a failure to hide |
| 5 | An API instance pointed at the disposable database | `DATABASE_URL=postgres://postgres:rehearsal@localhost:55432/cmec_rehearsal`, `BACKUP_SCHEDULER=0`, `BACKUP_DIR` set to a scratch directory |
| 6 | A stopwatch and the restore job id | The RTO comes from the job's own timestamps plus the operator's wall clock |

Rehearse **both** archive ages: one taken by the current schema, and one from an older release (the
oldest archive still inside retention). The old one is the case that matters — it is the one that
replays migrations.

## 3. Procedure

1. **Record the start.** Note the wall-clock time, the archive id, its `createdAt`, its schema
   version, the PostgreSQL major of the disposable instance, and the application commit.
2. **Preflight.** `GET /api/v1/admin/backups/:id/restore-preflight` → `compatible: true`,
   `restoreMode` (`current` or `forward`) and `forwardMigrations` (the list the restore will
   replay). A `false` here is a finding: stop and record the reason code.
3. **Verify.** `POST /api/v1/admin/backups/:id/verify` → `status=completed`. This proves the archive
   is intact before the clock starts.
4. **Start the clock and restore.** `POST /api/v1/admin/backups/:id/restore` with the administrator
   password, a written reason, and — on a production-flagged instance — the typed environment name.
   Note the exact time the request returned `202`.
5. **Watch the job.** `GET /api/v1/admin/backups/restores/:id` until it leaves `running`. Read
   `startedAt`, `completedAt`, `validation` and the stage the logs reached
   (`restore.validated`, `restore.completed`; a failure logs `restore.failed` with a reason
   *length*, never the reason text).
6. **Stop the clock** when the job reports `completed` **and** the health centre shows the schema
   `current`. Two numbers are recorded: the job's own duration (`completedAt − startedAt`) and the
   operator's wall clock (which includes preflight and sign-in checks).
7. **Check the result on the data, not just the status.** Row counts per table match the archive's
   manifest, the tenant/asset invariants re-run on the promoted rows (`validation` block), no
   staging schema survives (`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'cmec_restore_%'` →
   empty), and one teacher and one student can sign in.
8. **Run it three times** (fresh disposable database each time) and record all three. A single run
   is an anecdote; the third number is the one to plan a window around.
9. **Clean up.** Stop and remove the disposable container and its volume. Keep the numbers, not the
   data. The rehearsal copy of the archive and the key are deleted at the end unless the owner says
   otherwise.

### Abort and rollback

If the job ends `failed` or `rolled_back`, the disposable database is unchanged — that is the
guarantee the pipeline makes, and the rehearsal should confirm it rather than assume it: re-read the
row counts and the schema version after the failure. Record the error code (`TENANT_MISMATCH`,
`INCOMPATIBLE`, `CHECKSUM_MISMATCH`, `MIGRATION_FAILED`, …) and stop; do not retry with a different
key or a modified archive.

## 4. Measuring RTO

RTO here is **time to a serving system**, not time to a `completed` job:

```
RTO = archive selection + preflight + restore job + first successful sign-in check
```

| Component | Where it comes from | Why it is counted |
| --- | --- | --- |
| Archive selection | Operator decision | A restore is only as fast as finding the right archive |
| Preflight | `GET …/restore-preflight` | Tells the operator whether a forward restore is needed |
| Restore job | `completedAt − startedAt` on the job | Safety backup + replay + load + forward migrations + promotion |
| Cutover verification | Health centre + two sign-ins | The system is not recovered until it can be used |

RPO is not measured by a rehearsal: it is the age of the newest verified archive, and the in-process
scheduler is **disabled by default**, so RPO is whatever schedule the owner runs. Record the schedule
alongside the RTO or the number means nothing.

## 5. Recording sheet (fill in after a rehearsal)

| Run | Archive | Archive schema | Restore mode | PostgreSQL | Job duration | Wall clock | Validation | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | _not run_ | | | | | | | |
| 2 | _not run_ | | | | | | | |
| 3 | _not run_ | | | | | | | |

| Field | Value |
| --- | --- |
| Date and operator | _not recorded_ |
| Application commit | _not recorded_ |
| Newest archive (`createdAt`) | _not recorded_ |
| Oldest archive rehearsed (`createdAt`) | _not recorded_ |
| RTO, median of three | **not measured** |
| RPO (backup schedule in force) | **operator-driven; scheduler disabled by default** |
| Findings | _none yet — no rehearsal has been run_ |

Do not write a number here that was not measured. An empty row is the honest state and is exactly
what §4 of [`PRODUCTION-RELEASE-READINESS.md`](PRODUCTION-RELEASE-READINESS.md) points at.

## 6. Why this cannot run in CI

The suite already restores genuine old and new archives, but into databases it created itself from
fixtures. A real rehearsal needs a copy of real data, the real key and the host's PostgreSQL major —
three things that must never appear in a CI job, a repository or a log. `tests/release-readiness.test.js`
therefore asserts the opposite guarantee: no test in this repository loads a network client, fetches
an absolute URL or holds a deployment credential, and no CI test job receives a secret. The
rehearsal is the only place a real archive is opened, and it happens on the operator's machine.

## 7. Owner actions

1. Provide a disposable PostgreSQL (16 or 18) and an off-host copy of one current and one older
   archive.
2. Provide the matching `BACKUP_ENCRYPTION_KEY` and national-code keys as rehearsal-only values.
3. Run §3 three times and fill in §5.
4. Record the resulting RTO/RPO in `docs/PRODUCTION-RELEASE-READINESS.md` §4 row 8 and in the
   pre-flight section of `docs/DISASTER-RECOVERY-CHECKLIST.md`.
