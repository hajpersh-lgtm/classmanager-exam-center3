# Super Admin — Backup & Restore Center (Phase I-3)

The platform-level backup centre, opened from **مدیر کل → پشتیبان‌گیری و بازیابی**
(`/admin/backups` in the API). It takes a consistent snapshot of the whole PostgreSQL
database — every tenant, every workspace, every binary asset — encrypts it, verifies it,
and can restore it transactionally.

This is a different mechanism from the teacher-facing workspace JSON backup
([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)): that one moves one workspace between
installations through the API and never carries identity secrets or photos. This one is the
platform's disaster-recovery path and includes everything a restore of the server needs.

## Permissions

Every route is guarded by the database-backed permission guard; the role is re-read on each
request, so revoking a permission takes effect on the next call.

| Permission | Allows |
| --- | --- |
| `admin.backup.view` | Dashboard, history, restore jobs, preflight |
| `admin.backup.create` | Start a manual full backup |
| `admin.backup.verify` | Re-run integrity verification |
| `admin.backup.download` | Issue a one-time download link and download the archive |
| `admin.backup.restore` | Start a restore (also needs the administrator password) |
| `admin.backup.delete` | Delete an archive (also needs the administrator password) |
| `admin.backup.settings` | Change retention and schedule (also needs the administrator password) |

Restore, delete and settings changes call `POST /admin/reauth` with a scope
(`backup.restore`, `backup.delete`, `backup.settings`) and send the short-lived token in
`x-admin-reauth`. The reason is validated **after** the confirmation, so an unconfirmed
caller cannot probe the payload rules.

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `BACKUP_ENCRYPTION_KEY` | yes | 32 bytes as base64 or 64 hex characters (a secret of ≥32 characters is stretched with scrypt). Read on every use; never stored in an archive or a log. |
| `BACKUP_DIR` | no | Directory for encrypted archives, deliberately outside the served static root. Defaults to `<cwd>/var/backups`; the Docker image sets it to `/var/lib/xdars-backups`, where a named volume belongs. Created with mode `0700` when missing; an unusable path fails the backup cleanly instead of leaving a partial file. |
| `BACKUP_SCHEDULER` | no | `0` disables the in-process scheduler (the test suite sets it). |

A missing or malformed key does not stop the application from booting: it logs one warning,
the dashboard shows a blocking banner, and every create/verify/restore request is refused.

**Back the key up separately from the archives** (a password manager or the host's secret
store). An archive without its key cannot be opened, and the key is not inside the archive.

### Docker: keep the archives on a named volume

`BACKUP_DIR` is the only storage the feature has, so it must outlive the container. The image
sets `BACKUP_DIR=/var/lib/xdars-backups` and creates that directory `0700`; mount a dedicated
named volume there, so a recreated container or a newer image tag still sees every archive:

```sh
docker volume create xdars-backups
docker run -d --name xdars \
  -v xdars-backups:/var/lib/xdars-backups \
  -v xdars-db:/var/lib/postgresql/data \
  ...
```

```yaml
services:
  app:
    volumes:
      - xdars-backups:/var/lib/xdars-backups
volumes:
  xdars-backups:
```

What keeps this durable and safe:

- The volume is mounted at the exact `BACKUP_DIR` path, never inside `/app` (the application
  tree) and never under the served static root, so no archive is reachable over HTTP — the only
  way to fetch one is the authenticated, single-use download token.
- Database state and archive state are separate volumes. Restoring or replacing the PostgreSQL
  volume never touches the archives, and removing a container removes neither.
- The directory is owned by the user the API runs as (uid 0 in the shipped image, hence `0700`
  root-owned). If the API runs as another uid, `chown` the volume once on the host before start.
- No external storage service is involved: no object store, no network file system, nothing that
  has to be reachable for a backup to run.

### Verified with a real volume

The wiring above was exercised end to end on the development stack (Node 22, PostgreSQL 16) with
`BACKUP_DIR=/var/lib/xdars-backups` mounted from a named volume:

- a manual backup completed and verified — 1,626,435 bytes, directory mode `0700 root:root`,
  archive mode `0600`;
- the API container was removed and recreated: the archive's SHA-256 was **identical** afterwards,
  so the bytes live on the volume and not in the container;
- the same backup was re-read through the API, re-verified, and restored
  (`restore status=completed`) from that archive after the recreation;
- `GET /var/lib/xdars-backups/<file>` and `GET /<file>` on the public entry point both answered
  `404`, and the download route answered `401` without a session;
- deleting the backup removed its archive from the volume.

In a Base44-managed development environment the same two lines belong in the shared Compose file
(`BACKUP_DIR=/var/lib/xdars-backups` on the API plus `xdars_backups:/var/lib/xdars-backups` and the
top-level `xdars_backups:` volume). Until that is applied there, the dev API falls back to
`<cwd>/var/backups`, which sits inside the bind-mounted source tree and is not a durable volume.

## What an archive contains

Every table in the `public` schema, row by row, including `bytea` binary assets such as
`student_photos.original_data`, plus a manifest with a SHA-256 checksum and row count for
each table and asset column.

Deliberately excluded, and listed in every archive's manifest:

| Table | Why |
| --- | --- |
| `migrations` | TypeORM bookkeeping; the running release owns the schema version. |
| `refresh_sessions` | Active session hashes; restoring them would resurrect sign-ins. Everyone signs in again after a restore. |
| `auth_rate_limits` | Ephemeral rate-limit counters. |
| `game_content_tokens` | Short-lived capability tokens for the sandboxed game player. |
| `admin_reauth_grants` | Short-lived administrator confirmation tokens. |
| `teacher_recovery_tokens` | Password-recovery token hashes; outstanding links stop working. |
| `student_invites` | Single-use invitation codes; pending invitations must be re-issued. |
| `backup_records`, `backup_restore_jobs`, `backup_download_tokens`, `backup_settings` | The backup centre's own history, grants and configuration. |

A restore empties the session and token tables (`refresh_sessions`, `game_content_tokens`,
`admin_reauth_grants`, `teacher_recovery_tokens`), so no stale sign-in or invitation survives a
cutover.

## Archive format

Binary, self-describing, and independent of `pg_dump` (no PostgreSQL client binary is
needed in the Docker image or on cPanel/Passenger):

```
magic   8 bytes   "XDRSBKP1"
nonce  12 bytes   random per archive
cipher  n bytes   AES-256-GCM over a UTF-8 NDJSON payload
tag    16 bytes   GCM authentication tag
```

The header and the backup id are additional authenticated data, so editing either invalidates
the archive. The record stores a short non-secret key fingerprint (`keyId`), the file
checksum and the plaintext checksum; verification decrypts the archive, re-hashes it, and
compares the manifest checksums table by table.

The snapshot is read inside a `REPEATABLE READ` transaction with a server-side cursor, so a
backup is a consistent point in time even while the application keeps writing.

## Create, verify, download

1. **ایجاد پشتیبان کامل** queues a backup (`POST /admin/backups`, `202`). The runner picks it
   up, reports `stage`/`progress` (per table), and the dashboard polls until it finishes.
2. A backup is only a **recovery point** once verification succeeds (`completed`). A failed
   or interrupted run is shown as `ناموفق` / `متوقف‌شده` and cannot be restored.
3. **بررسی صحت** re-runs verification for an existing archive.
4. **دریافت** asks for a single-use link: `POST /admin/backups/:id/download-link` returns a
   token valid for **5 minutes**, bound to the administrator who requested it. The file is
   streamed by `GET /admin/backups/download/:token`; the grant is spent atomically, so a
   copied link cannot be used twice. No route serves an archive by its id.

An archive is confidential: it holds personal data, national-code ciphertext and photo bytes.
Store downloaded copies encrypted and offline.

## Restore

`POST /admin/backups/:id/restore` (`202`) starts a restore job. The dialog shows the
preflight first (`GET /admin/backups/:id/restore-preflight`), which blocks when the archive is
not verified, its schema version differs from the running database, its file is missing, or
the encryption key is not configured.

Requirements enforced by the API:

- the administrator password (scoped `backup.restore`) and a written reason of ≥10 characters;
- the target environment typed exactly as shown (`development`, `staging`, `production`);
- in production, a separate checkbox **and** the literal text `RESTORE`.

Pipeline (the job's `stage` column reports each step):

1. **تهیهٔ نسخهٔ ایمنی** — a verified safety backup of the current state is taken first. A
   restore cannot start without it.
2. **بازنویسی در محیط موقت** — the archive is applied inside one PostgreSQL transaction.
   Replacement rows are invisible to every other session until the commit.
3. **اعتبارسنجی** — row counts, asset references and constraints are checked inside the
   same transaction.
4. **تعویض اتمی** — the commit is the cutover. Any failure, crash or lost connection leaves
   PostgreSQL to roll the whole transaction back; the job is marked `rolled_back` and the
   previous state is untouched.

Because the cutover transaction holds locks, run a restore in a maintenance window. Sessions
are invalidated (the `refresh_sessions` table is not restored), so every user signs in again.
A restore is recorded in the audit log (`admin.backup.restore.requested`,
`.validated`, `.completed`, `.failed` / `.rolled_back`).

## Retention and schedule

**نگهداری و زمان‌بندی** stores `retentionDays`, `keepMinimum`, `scheduleEnabled` and
`scheduleIntervalHours`. The runner ticks in-process and starts a scheduled backup when the
interval has elapsed.

Retention deletes archives older than `retentionDays` but always keeps the newest
`keepMinimum` verified recovery points, never deletes a safety backup automatically, and never
removes the last valid backup. A manual delete is refused when the archive is the last valid
recovery point. Automatic deletions are audited with `reason: 'retention'`.

## Recovery runbook

**The panel works:**

1. Sign in as a super admin holding `admin.backup.restore`.
2. Open **پشتیبان‌گیری و بازیابی**, find the recovery point whose date is before the incident,
   open **بازیابی**, read the preflight warnings, write the reason, confirm the password and
   type the environment name (and `RESTORE` in production).
3. Watch the stages. If the job ends `rolled_back` or `failed`, the data is unchanged; read the
   error, fix the cause (usually a schema-version mismatch) and try again.
4. After a successful restore, ask users to sign in again and check **مرکز سلامت**.

**The panel does not start** (server lost, database unusable):

1. Provision the same application version and restore `BACKUP_ENCRYPTION_KEY` and
   `BACKUP_DIR` (or place the downloaded archive in `BACKUP_DIR`).
2. Let migrations run, then start the application and sign in with the bootstrap super admin.
3. Use the same restore flow above against the copied archive.

**Lost encryption key:** archives cannot be decrypted. Recovery falls back to the last
`pg_dump` taken outside this centre — which is why the key belongs in a separate, durable
secret store, and why a periodic off-server copy of both the key and an archive is
recommended.

## API summary

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/admin/backups` | `admin.backup.view` |
| `GET` | `/admin/backups/overview` | `admin.backup.view` |
| `GET` | `/admin/backups/:id` | `admin.backup.view` |
| `POST` | `/admin/backups` | `admin.backup.create` |
| `POST` | `/admin/backups/:id/verify` | `admin.backup.verify` |
| `POST` | `/admin/backups/:id/download-link` | `admin.backup.download` |
| `GET` | `/admin/backups/download/:token` | `admin.backup.download` |
| `GET` | `/admin/backups/:id/restore-preflight` | `admin.backup.view` |
| `POST` | `/admin/backups/:id/restore` | `admin.backup.restore` + reauth |
| `GET` | `/admin/backups/restores`, `/admin/backups/restores/:id` | `admin.backup.view` |
| `DELETE` | `/admin/backups/:id` | `admin.backup.delete` + reauth |
| `GET`/`PUT` | `/admin/backups/settings` | `admin.backup.view` / `admin.backup.settings` + reauth |

Rate limits (per administrator, per hour): create 10, restore 5, verify 60, download 60,
delete 60, settings 30.

## Limitations

- One PostgreSQL database is the whole state; there is no external object store to keep in
  step. If one is added later, the restore pipeline must snapshot it too.
- The scheduler is in-process: it ticks, and starts a scheduled backup when
  `scheduleIntervalHours` has elapsed and no backup or restore is active. A queued job is
  claimed atomically, so only one instance runs it; the schedule decision itself is not locked,
  so with several instances a duplicate scheduled backup is unlikely but not impossible. Run
  the scheduler on one instance (`BACKUP_SCHEDULER=0` elsewhere) if that matters.
- Archives are not compressed beyond what PostgreSQL and JSON already give; photo bytes are
  the bulk of the size.
- **No key rotation.** `BACKUP_ENCRYPTION_KEY` has no re-key tool in 3.0.0. Replacing it makes
  every existing archive unreadable; each record stores only a short, non-secret `key_id`
  fingerprint, so the mismatch is visible in the dashboard instead of failing silently. Keep the
  previous key until its archives have aged out of the retention policy, and export anything you
  still need before rotating.
- **Recovery depends on this host.** The key and the volume are both local. Losing the volume
  loses every archive; losing the key makes every archive useless even if the volume survives.
  Copy the key to the host's secret store and the archives off the host if they must survive a
  lost machine.
- The automated suite proves the pipeline against a throwaway database and a temporary
  directory. A production backup, restore or deletion has not been exercised, and this document
  does not claim otherwise.
