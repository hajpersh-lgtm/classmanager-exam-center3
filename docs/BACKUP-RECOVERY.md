# Backup and recovery — administrator guide

The teacher-facing buttons **دریافت پشتیبان JSON** and **بازیابی از فایل** call
`GET /api/v1/workspaces/:id/export` and `POST /api/v1/workspaces/:id/import`. The file format
and its compatibility rules are specified in
[`BACKUP-COMPATIBILITY.md`](BACKUP-COMPATIBILITY.md); this page is the procedure.

The platform-wide, encrypted database snapshot used for disaster recovery is a different
mechanism: see [`SUPER_ADMIN_BACKUP.md`](SUPER_ADMIN_BACKUP.md).

## What a version 2 backup contains

| Section | Restored? | Notes |
| --- | --- | --- |
| Workspace profile and settings | yes | Name, slug, type, grading settings. |
| Classes, questions, exams, exam questions | yes | Questions always return as **private**; a backup cannot restore a shared/published state. |
| Assignments, attempts, answers, grading records, published results | yes | Rows are inserted by their server UUID. |
| `students` | yes | Every person in the workspace: legacy `students.workspace_id` members **and** students who belong only through `student_enrollments`. |
| `enrollments` | yes | The workspace's memberships with status `active`, `pending`, `rejected` or `removed`, their class and local code. |
| `nationalCodeHmac`, `nationalCodeEnc` | **never** | Environment-keyed; meaningless elsewhere. Only `nationalCodeLast4` travels, so lists still show the masked digits. |
| `student_credentials` (password hashes) | **never** | A restore never re-creates a password. |
| `student_photos` (original and standardized image bytes) | **never** | Photos are private and never leave the server in the JSON file. They live in PostgreSQL as `bytea`, so a database-level backup (`pg_dump`/`pg_restore`) includes them. A workspace restore only inserts missing rows and never deletes or overwrites an existing photo. |
| API keys, encryption keys, environment values | **never** | Not in the file, not in the log. |

A version 1 file still imports: it carries no `enrollments`, so it restores the students but no
memberships. Re-add memberships from the teacher panel afterwards.

## Export

1. Sign in as a teacher who is a member of the workspace.
2. Open **تنظیمات و پشتیبان** and choose **دریافت پشتیبان JSON**.
3. Store the file outside the server. It contains personal data (names, masked codes, answers,
   grades) — treat it as confidential.
4. Confirm the file's `"format"` is `cmec-server-backup`, `"version"` is `2`, and
   `"applicationVersion"` is the running release.

The export is recorded in the audit log as `workspace.exported`.

## Restore

1. Sign in as a **manager** of the target workspace (owner or an accepted co-teacher).
2. **تنظیمات و پشتیبان → بازیابی از فایل**, select the file, confirm explicitly — the endpoint
   refuses to write without `confirm: true`.
3. Read the returned summary (`{ imported: { classes, students, enrollments, questions, … } }`).
   `0` for a section means those rows already existed.
4. Reload the student list and one exam result.
5. **Verify access — mandatory after every restore.** Read the active memberships of the
   workspace and open one restored student's workspace access. A restore writes the historical
   state, so a membership that was removed after the file was exported is **active again**; a
   version 1 file restores no memberships at all; and a legacy `students.workspace_id` account
   keeps access through that column without a membership row. Remove anything that should no
   longer be active before you tell anyone the restore is finished.

The import runs in a single transaction: any error rolls the whole import back, leaving the
workspace exactly as it was. The audit log records `workspace.imported` with the summary.

## Recovery scenarios and their expected outcome

| Scenario | Expected result |
| --- | --- |
| Student whose legacy `students.workspace_id` points at this workspace | Restored with the membership row. |
| Student who belongs only through `student_enrollments` | Restored: the export collects them by enrollment, and the membership is re-created. |
| Student in several workspaces | Each workspace's backup contains that student's row and **only that workspace's** membership. Restoring workspace A never adds or removes a membership in workspace B. |
| Memberships in `pending`, `rejected` or `removed` | Restored with the same status, so a declined request stays declined. |
| The same file imported twice | Second import reports `0` new rows (idempotent). |
| Restoring a workspace whose students already have photos | Every existing photo is left untouched; the import never deletes or replaces `student_photos` rows. |
| A failure in the middle of an import | Nothing is written; the transaction rolls back. |
| Restoring into a different workspace on the same installation | Rows are reused by id; an enrollment whose id already exists is inserted with a fresh id so the membership is not lost. |
| A membership removed after the backup was taken | Comes back `active`: the restore writes the historical state. Allowed and not blocked — re-check the memberships after the restore and remove what should not be active. |
| A version 1 backup | Students and content restore; **no memberships** — nobody is re-admitted, re-add them from the teacher panel. |
| A student who only has the legacy `students.workspace_id` column | Keeps legacy workspace access through that column; no membership row is created and no automatic legacy-to-membership conversion runs. |
| A file with `nationalCodeHmac`/`nationalCodeEnc` (old export) | Those fields are ignored; the student's secret columns stay `NULL`. |

## Verifying a restore

```sh
# counts as the API sees them
psql "$DATABASE_URL" -c "SELECT count(*) FROM students WHERE workspace_id = '<workspace-id>'"
psql "$DATABASE_URL" -c "SELECT status, count(*) FROM student_enrollments WHERE workspace_id = '<workspace-id>' GROUP BY status"

# who is active, and who is only reachable through the legacy column
psql "$DATABASE_URL" -c "SELECT s.id, s.full_name FROM student_enrollments e JOIN students s ON s.id = e.student_id WHERE e.workspace_id = '<workspace-id>' AND e.status = 'active'"
psql "$DATABASE_URL" -c "SELECT id, full_name FROM students WHERE workspace_id = '<workspace-id>' AND id NOT IN (SELECT student_id FROM student_enrollments WHERE workspace_id = '<workspace-id>')"
```

Compare with the file's own rows. Then sign in as one restored student (national code) and
confirm the workspace appears once.

**This membership check is mandatory after every restore, not optional.** The restore writes
the historical state, so a membership removed after the file was exported is active again, and
the second query lists the legacy accounts that keep access without a membership row. Decide on
each row before announcing the restore as complete.

## Full-database backup (operator)

The workspace backup is not a database backup: it has no credentials, no national codes and no
other workspaces. For disaster recovery take a PostgreSQL dump:

```sh
pg_dump -Fc "$DATABASE_URL" > xdars-$(date +%F).dump
pg_restore --list xdars-$(date +%F).dump | head     # verify the dump opens
```

Keep the dump **and** the two national-code keys together: a dump restored without the
original `NATIONAL_CODE_HMAC_KEY` / `NATIONAL_CODE_ENC_KEY` leaves every student unable to sign
in by national code, because the stored HMACs no longer match.

Recommended cadence: a daily dump retained 14 days, plus a dump taken immediately before every
deployment or migration.

### What the repository proves, and what only the host can

Nothing in this repository creates, schedules or uploads a dump. A dump exists only if an
operator installed the job below on the host. This table is the honest boundary:

| Question | Provable from the repository? |
| --- | --- |
| A restore procedure exists and is documented | **Yes** — this page |
| The application's own encrypted snapshot works | **Yes** — `docs/SUPER_ADMIN_BACKUP.md`, `backend/src/modules/backup/` |
| `pg_dump`/`pg_restore` produce and open a dump | **Yes** — the rehearsal below |
| A daily dump actually runs on the host | **No** — requires the cPanel Cron Jobs page |
| Dumps are stored off the web root and off the host | **No** — requires the destination |
| Dumps are encrypted with a key kept elsewhere | **No** — requires the key custody decision |
| Old dumps are pruned | **No** — requires the installed job |
| A restore was ever rehearsed | **No** — requires a rehearsal log with a date |

The host's own provider snapshot (TNTcloud/cPanel account backup) is **not** a substitute: it
restores the whole account to a point the provider chose, it is not something this application
can verify, and it does not let you restore one release's data onto a fresh database.

### Design: an independent daily PostgreSQL dump

The goal is a dump that (a) is taken by a program you control, (b) leaves the server encrypted,
(c) can be restored onto an empty database by following one page, and (d) is pruned without a
human remembering to do it.

**Prerequisites on the host:** PostgreSQL 16 client tools (`pg_dump`, `pg_restore`), `openssl`,
and a writable directory **outside** `public_html` (for example `$HOME/xdars-backups`). The
database connection string is the one the API already uses.

**1. The key (once, before the first dump).** Generate a backup passphrase on a machine that is
not the host, store it in the operator's password manager, and put it on the host as a file
readable only by the account that runs the job:

```sh
# on the host, once
umask 077
printf '%s' '<the long passphrase from your password manager>' > "$HOME/.xdars-backup.key"
chmod 600 "$HOME/.xdars-backup.key"
```

**2. The job.** Save as `$HOME/bin/xdars-db-backup.sh` and `chmod 700` it. It writes one
encrypted dump per run, keeps a rolling window, and refuses to leave an unreadable file behind:

```sh
#!/bin/sh
# Independent PostgreSQL backup for Xdars. Installed by the operator; nothing in
# the repository runs this.
set -eu

DATABASE_URL='postgres://<user>:<password>@<host>:5432/<database>'
DEST="$HOME/xdars-backups"
KEY_FILE="$HOME/.xdars-backup.key"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
KEEP_DAILY=14      # days of daily dumps
KEEP_WEEKLY=8      # weeks of Sunday dumps
KEEP_MONTHLY=12    # months of first-of-month dumps

mkdir -p "$DEST/daily" "$DEST/weekly" "$DEST/monthly"
umask 077

# 1. Dump to a temporary file. -Fc is the compressed custom format pg_restore reads.
TMP="$(mktemp "$DEST/.xdars-$STAMP.XXXXXX")"
pg_dump -Fc --no-owner --no-privileges "$DATABASE_URL" > "$TMP"

# 2. Prove the file opens before it is kept: an unreadable backup is worse than none.
pg_restore --list "$TMP" > /dev/null

# 3. Encrypt it. The passphrase never appears in the file or in the log.
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -pass "file:$KEY_FILE" -in "$TMP" -out "$DEST/daily/xdars-$STAMP.dump.enc"
rm -f "$TMP"

# 4. A checksum so a later restore can prove the file is the one that was written.
sha256sum "$DEST/daily/xdars-$STAMP.dump.enc" > "$DEST/daily/xdars-$STAMP.dump.enc.sha256"

# 5. Rotate: keep a daily window, plus one Sunday copy per week and one
#    first-of-month copy per month, so a bad dump is noticed before every copy ages out.
DAY="$(date -u +%u)"
MONTHDAY="$(date -u +%d)"
if [ "$DAY" = "7" ]; then cp "$DEST/daily/xdars-$STAMP.dump.enc" "$DEST/weekly/"; fi
if [ "$MONTHDAY" = "01" ]; then cp "$DEST/daily/xdars-$STAMP.dump.enc" "$DEST/monthly/"; fi

find "$DEST/daily"   -name 'xdars-*.dump.enc*' -mtime +"$KEEP_DAILY"   -delete
find "$DEST/weekly"  -name 'xdars-*.dump.enc*' -mtime +$((KEEP_WEEKLY * 7))  -delete
find "$DEST/monthly" -name 'xdars-*.dump.enc*' -mtime +$((KEEP_MONTHLY * 31)) -delete

echo "backup ok: $DEST/daily/xdars-$STAMP.dump.enc"
```

**3. Schedule it.** cPanel → **Cron Jobs** → add a daily job at an hour with the least traffic
(for example 03:10 server time):

```cron
10 3 * * * /bin/sh "$HOME/bin/xdars-db-backup.sh" >> "$HOME/xdars-backups/backup.log" 2>&1
```

Add a second job immediately before any planned deployment window, or run the same script by
hand from the terminal — a deployment is exactly the moment a fresh dump is worth having.

**4. Get it off the host.** A dump that only lives on the machine it protects does not survive
the failure it exists for. Copy `$DEST/daily` to storage you control (an object-storage bucket,
another server, or an encrypted archive downloaded to the operator's machine) at least weekly,
and keep the copy encrypted — it already is.

**5. Never inside the web root.** `$HOME/xdars-backups` is outside `public_html`. If you ever
choose another directory, confirm `curl -s -o /dev/null -w '%{http_code}' https://exam.xdars.ir/<path>`
answers 404 for it. A dump in `public_html` is a downloadable copy of every student's record.

### Recovery objectives (state them, then measure them)

- **RPO (how much data may be lost): one backup interval.** With the daily job above, a failure
  at 03:00 can lose up to 24 hours of work. There is **no** write-ahead-log archiving and no
  point-in-time recovery in this deployment: the database cannot be rolled back to an arbitrary
  second, only to the last dump.
- **RTO (how long recovery takes): the restore rehearsal time.** It is not a guess — the
  rehearsal below records how long it actually took. Until a rehearsal has been run, RTO is
  **unknown**, not "a few minutes".
- If 24 hours of loss is unacceptable, the options are (a) a shorter interval, (b) WAL archiving
  plus PITR, or (c) streaming replication. Each is a separate decision with its own host work;
  none of them exists today.

### Restore rehearsal — do this on a disposable database, quarterly

A backup that has never been restored is an assumption. Rehearse against a throwaway database,
never against the live one:

```sh
# 1. Pick the newest daily file and prove its checksum still matches.
cd "$HOME/xdars-backups/daily"
LATEST="$(ls -1t xdars-*.dump.enc | head -1)"
sha256sum -c "$LATEST.sha256"

# 2. Decrypt it to a temporary file.
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$HOME/.xdars-backup.key" \
  -in "$LATEST" -out /tmp/rehearsal.dump
pg_restore --list /tmp/rehearsal.dump | head      # the archive opens

# 3. Restore it into a database that is not the live one.
psql "postgres://<user>:<password>@<host>:5432/postgres" -c 'CREATE DATABASE xdars_rehearsal'
pg_restore --no-owner --no-privileges -d "postgres://<user>:<password>@<host>:5432/xdars_rehearsal" /tmp/rehearsal.dump

# 4. Start one API instance against the rehearsal database with the SAME
#    NATIONAL_CODE_HMAC_KEY / NATIONAL_CODE_ENC_KEY the dump was taken with, then:
curl -s http://127.0.0.1:4101/api/v1/health/ready
# sign in as one teacher and one student by national code; open one released result.

# 5. Record the result and the elapsed time (that number is the RTO), then drop it.
psql "postgres://<user>:<password>@<host>:5432/postgres" -c 'DROP DATABASE xdars_rehearsal'
rm -f /tmp/rehearsal.dump
```

Keep the rehearsal log in `docs/DISASTER-RECOVERY-REHEARSAL.md` with the date, the file used,
the elapsed time and who signed in. A rehearsal that fails is a real finding: fix it before the
next deployment.

## Restoring a full dump

1. Stop the container.
2. Decrypt first if the file is encrypted: `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000
   -pass "file:$HOME/.xdars-backup.key" -in xdars-<date>.dump.enc -out xdars-<date>.dump`.
3. `pg_restore --clean --if-exists -d "$DATABASE_URL" xdars-<date>.dump`
4. Start the container with the **same** environment keys the dump was taken with.
5. Check `/api/v1/health/ready`, then sign in as a teacher and as one student.
6. The `migrations` table came back with the dump; do not re-run migrations on a restored
   database that is already at the release's schema.
7. Run the membership check above before announcing the restore as complete.
