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

## Restoring a full dump

1. Stop the container.
2. `pg_restore --clean --if-exists -d "$DATABASE_URL" xdars-<date>.dump`
3. Start the container with the **same** environment keys the dump was taken with.
4. Check `/api/v1/health/ready`, then sign in as a teacher and as one student.
5. The `migrations` table came back with the dump; do not re-run migrations on a restored
   database that is already at the release's schema.
