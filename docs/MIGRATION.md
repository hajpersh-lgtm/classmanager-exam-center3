# Database migration guide — Xdars 3.0.0

Two migration paths exist and they are independent:

- **Server schema migrations** (PostgreSQL, TypeORM) — the path a deployment takes. Section 1
  is the production runbook, including the two migrations release 3.0.0 introduces.
- **Offline document migrations** (`localStorage`, standalone HTML build) — sections 3–7. They
  never touch a server database.

## 1. Server schema migrations

Thirty-five migrations live in `backend/src/database/migrations`, applied in registry order by
`npm run migrate` (`node dist/database/run-migrations.js`). The runner records each applied
migration in the `migrations` table and skips it afterwards, so a restart is a no-op. Each
migration runs in its own transaction (`transaction: 'each'`): a failing migration rolls itself
back and stops the run, leaving earlier ones applied.

| # | Migration | What it adds |
| --- | --- | --- |
| 0 | `1700000000000-InitialSchema` | Workspaces, users, memberships, classes, students, questions, exams, assignments, attempts, submissions, grading, audit. |
| 1–11 | `…100` … `…1100` | Workspace settings and games, question bank, student accounts, taxonomy, super admin, educational games, HTML5 packages, AI infrastructure, AI quota refunds, exact exam points, result withdrawal. |
| 12 | `1700000001200-AccountsAndIdentity` | Global student identity and account approval — see below. |
| 13 | `1700000001300-EnrollmentDecision` | Adds `rejected` to the enrollment status domain. |

The production image does **not** apply migrations on startup: `deploy/start.sh` starts only
the API and nginx. Run the runner as a separate, explicitly approved one-shot operation
(§1.4) before rolling out a new image. Each migration runs in its own transaction
(`transaction: 'each'`), so a failed sequence can leave the earlier migrations applied.

**No contrib extension and no superuser is required.** `gen_random_uuid()` is a core
function from PostgreSQL 13, so the schema never installs `pgcrypto`; the only other
extension, `pg_trgm`, is optional and only adds a trigram index to the question search — the
migration checks `pg_available_extensions` and installs it inside a `SAVEPOINT`, so a
server without the package (or a role without extension rights) skips the index and the
migration completes. A migration that fails is rolled back **with its own transaction** and
is not recorded in the `migrations` table, so a run that stopped — for example on
`extension "pgcrypto" is not available` in 3.0.0 — leaves nothing half-built: fix the cause
and re-run, and the runner resumes at the migration that failed. The chain as a whole is not
atomic, so the earlier migrations stay applied.

### 1.1 `1700000001200-AccountsAndIdentity`

Order of work inside the migration (all `IF NOT EXISTS`, so a re-run after a partial manual
attempt is safe except where noted):

1. Widens `users.status` to `pending|active|rejected|suspended|deleted` and
   `workspaces.status` to `pending|active|suspended|archived`. **Existing rows keep
   `active`, so nobody is locked out by the upgrade.**
2. Adds `users.rejection_reason`, `approved_at`, `approved_by`, `deleted_at` and a partial
   index on teacher status.
3. **Refuses to run when more than one platform admin exists.** It does not demote anyone: it
   raises `Refusing to migrate: N platform admins exist` and rolls back. Resolve the extra
   admin manually, then re-run.
4. Creates the partial unique index `users_single_platform_admin_uq`, so a second super admin
   is impossible at the database level.
5. Adds `students.national_code_hmac` (unique when present), `national_code_enc`,
   `national_code_last4`, and makes the legacy `workspace_id` / `code` columns nullable.
6. Creates `student_enrollments` and **backfills** one membership per existing student from
   its legacy `workspace_id`, `class_id` and `code`, with status `active` (or `removed` for a
   non-active student). `ON CONFLICT DO NOTHING` keeps it idempotent.
7. Creates `student_invites` and `auth_rate_limits` (shared sign-in throttling).

**Data is never deleted and no id changes**, so exams, assignments, attempts, answers, grades
and published results keep pointing at the same students.

### 1.2 `1700000001300-EnrollmentDecision`

Drops the `student_enrollments_status_check` constraint created inline by 1200 and re-adds it
with `rejected`. Existing rows are untouched. It must run after 1200; the runner's filename
order guarantees that.

### 1.3 Pre-flight and post-migration checks

The schema changes in two steps, so the checks are split by the objects that actually exist at
each stage. Running a later stage's query early fails with "relation/column does not exist";
running an earlier stage's query late can hide a regression. Run each stage at its own gate.

**A. Before migration 1200** (schema at 11; `student_enrollments` and the
`students.national_code_*` columns do not exist yet):

```sql
-- A1. Exactly one platform admin (1200 aborts otherwise)
SELECT count(*) FROM users WHERE is_platform_admin = true;

-- A2. Accounts the new status domain must accept
SELECT status, count(*) FROM users GROUP BY status;
SELECT status, count(*) FROM workspaces GROUP BY status;

-- A3. Students that will receive a membership
SELECT count(*) FROM students WHERE workspace_id IS NOT NULL;

-- A4. A legacy student with a NULL workspace_id or code cannot be backfilled
SELECT count(*) FROM students WHERE workspace_id IS NULL OR code IS NULL;

-- A5. The schema is at migration 11 before 1200 runs
SELECT name FROM migrations ORDER BY id DESC LIMIT 1;
```

A1 must return `0` or `1`; A4 must return `0` (both columns are `NOT NULL` until 1200 runs);
A5 must return `ResultWithdrawal1700000001100`. The `migrations` table is created by TypeORM on
the first run, so A5 applies to an upgrade of an existing database, not a brand-new one.

**B. Only after 1200, before 1300** (the membership table and national-code columns exist):

```sql
-- B1. 1200 is recorded
SELECT name FROM migrations WHERE name = 'AccountsAndIdentity1700000001200';

-- B2. Every legacy student got a membership
SELECT count(*) FROM students s
 WHERE s.workspace_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM student_enrollments e WHERE e.student_id = s.id);

-- B3. Duplicate (student, workspace) pairs — the backfill keeps the first only
SELECT student_id, workspace_id, count(*) FROM student_enrollments
 GROUP BY 1, 2 HAVING count(*) > 1;

-- B4. A national-code HMAC must be unique (all NULL until students register)
SELECT national_code_hmac, count(*) FROM students
 WHERE national_code_hmac IS NOT NULL GROUP BY 1 HAVING count(*) > 1;

-- B5. One local code per workspace
SELECT workspace_id, local_code, count(*) FROM student_enrollments
 WHERE local_code IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;

-- B6. The single-admin index exists
SELECT indexname FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'users'
   AND indexname = 'users_single_platform_admin_uq';

-- B7. Enrollment status domain before 1300
SELECT status, count(*) FROM student_enrollments GROUP BY status;
```

B1 and B6 must each return one row; B2–B5 must return no rows; B7 may only show `active`,
`pending` or `removed`.

**C. After 1300** (the final schema):

```sql
-- C1. Both migrations are recorded
SELECT name FROM migrations
 WHERE name IN ('AccountsAndIdentity1700000001200','EnrollmentDecision1700000001300')
 ORDER BY name;

-- C2. The enrollment status domain now accepts 'rejected'
SELECT pg_get_constraintdef(oid) FROM pg_constraint
 WHERE conname = 'student_enrollments_status_check';

-- C3. Membership counts still match the legacy students
SELECT (SELECT count(*) FROM student_enrollments) AS enrollments,
       (SELECT count(*) FROM students WHERE workspace_id IS NOT NULL) AS legacy_students;

-- C4. Legacy students keep a NULL HMAC until they register one
SELECT count(*) FROM students
 WHERE workspace_id IS NOT NULL AND national_code_hmac IS NULL;
```

C1 returns both names, C2 contains `rejected`, C3's two counts are equal, and C4 equals the
number of legacy students (they register a national code after the upgrade).

### 1.3.1 The migration gate (R11)

The runner refuses to touch a real database without an explicit decision, and it decides
**before it opens a connection**. The rule has no environment escape hatch:

| Target | Allowed without `CMEC_MIGRATE_CONFIRM=yes`? |
| --- | --- |
| Database name matching `*_test` or `*_ci` (exact suffix, parsed from a well-formed `postgres://` URL) | yes |
| Any other database name, whatever `NODE_ENV`/`CMEC_ENV` says | **no** — exit code 2 |
| `DATABASE_URL` that does not parse, has no reachable server, or has no database name | **no** — exit code 2 |
| The Unix-socket form `postgresql://user@/DBNAME?host=%2Fvar%2Frun%2Fpostgresql&port=5432` (TNTcloud) | the database name decides, exactly as above: `*_test`/`*_ci` yes, a real `DBNAME` **no** — exit code 2 |
| Names that only look temporary (`_test`, `test`, `mydb_test2`, `MYDB_TEST`) | **no** — exit code 2 |

- `CMEC_ENV=development` or `NODE_ENV=development` no longer bypasses the gate. R10 allowed
  them, which meant a development shell pointed at production migrated it silently; R11
  removed that. Only the database *name* proves a target is disposable.
- `CMEC_MIGRATE_CONFIRM=yes` is the operator's statement that a backup was taken and verified
  (§1.4, step 2). `deploy/cpanel/migrate.sh --yes` sets it from its own `--yes`; it never asks
  twice.
- The TNTcloud socket URL is a *usable* URL. Node's own `URL` parser refuses `userinfo@` with an
  empty host, which is why the gate reads that shape explicitly: the socket directory comes from
  the `host` parameter and must be an **absolute** path. An empty or relative `host` parameter
  leaves the target with no reachable server and is refused (exit code 2), like any other
  unparseable value.
- A refused run creates no `migrations` table and opens no socket: the test suite proves this
  with a socket counter, not by reading the exit code alone.
- The names are matched case-sensitively, because PostgreSQL folds an unquoted identifier to
  lower case: `MYDB_TEST` is not the throwaway database its name suggests.

### 1.4 Production runbook

1. **Freeze writes**: stop the container, or put the deployment in maintenance mode, so no
   student signs in while the schema changes.
2. **Dump**: `pg_dump -Fc "$DATABASE_URL" > pre-3.0.0-$(date +%F).dump` and verify it opens
   (`pg_restore --list`).
3. **Set the two keys first**: `NATIONAL_CODE_HMAC_KEY` and `NATIONAL_CODE_ENC_KEY` must be in
   the environment before the new image starts, otherwise it refuses to boot (by design).
4. **Run the migrations** as a separate one-shot operation, with the direct (non-pooled)
   database host, before starting the new image:

   ```sh
   docker run --rm --env-file /path/to/production.env xdars:3.0.0 \
     node backend/dist/database/run-migrations.js
   ```

   Expected output: `Applied 2 migration(s).` The normal container start never runs
   migrations. Each migration has its own transaction, so if 1300 fails after 1200 succeeded,
   1200 stays applied — inspect the schema and the log before retrying.
5. **Verify**:
   ```sql
   SELECT name FROM migrations ORDER BY id DESC LIMIT 2;      -- 1300, 1200
   SELECT count(*) FROM student_enrollments;                  -- == students with a workspace
   SELECT count(*) FROM students WHERE national_code_hmac IS NULL;  -- every legacy student
   ```
6. **Start the new image** and check `/api/v1/health/ready`. Starting, restarting or
   recreating the container does not apply migrations.
7. **Smoke test**: a pre-upgrade teacher signs in; a pre-upgrade student signs in with their
   national code and password. An account that has no national code yet is given one by its
   teacher (`PATCH /api/v1/students/:id` with `nationalCode`) before the student signs in; the
   retired username and workspace+code+PIN shapes answer 401. One exam and one result open
   correctly.
8. Only then re-open the deployment to students.

### 1.5 Rollback

`1300` down is safe (it only converts `rejected` to `removed`). `1200` down is destructive: it
drops the memberships, the invitations, the rate-limit table and the national-code columns, and
it fails while any `pending`/`rejected`/`deleted` user exists. Read
[`ROLLBACK.md`](ROLLBACK.md) before running either. No down-migration command ships in the
repository and the reverse path is not test-covered; the verified pre-upgrade dump is the
supported recovery path.

### 1.6 Tested on an isolated database

The up → down → up cycle of 1200 and 1300, including the backfill of existing students, was
executed against a scratch database with sample workspaces, students, exams and results. See
`docs/RELEASE-3.0.0.md` for the recorded output.

## 2. What a server migration never does

- It never rewrites or deletes an existing student, exam, answer, grade or result row.
- It never stores a national code in clear text; only the HMAC, the AES-GCM ciphertext and the
  last four digits are written.
- It never requires a secret to be present in the repository: the keys come from the
  environment.

## 3. Automatic upgrade on first load (offline build)

`core/migrations.js` detects `cmec_exams_v1`, `cmec_questions_v1`, `cmec_submissions_v1` and
the settings key, then:

- derives classes/students from the free-text class names and submission names of 0.7.0,
  keeping the original text as an attribute and assigning a stable id;
- snapshots questions into exams (`sourceQuestionId`, `sourceVersion`);
- links each submission to a derived student and assignment when possible;
- preserves every unknown field (`mergeKeepUnknown`) at state, workspace, class, student,
  question, exam and submission level;
- leaves the legacy keys untouched, so a downgrade is still possible;
- is idempotent: a second run changes nothing.

Corrupt legacy data is **never** migrated silently: the app starts empty, reports which keys
failed, and asks the user to import a healthy backup.

## 4. Backup compatibility (offline)

| Format | Source | Handling |
| --- | --- | --- |
| `cmec-backup-v1` | 0.7.0 | Migrated during validation; warnings returned. |
| `cmec-backup` (1.x) | this app | Validated, sanitized, merged or replaced. |
| Unknown `format` | anything else | Rejected before any write. |

Guarantees: complete validation before writing, duplicate-id rejection, reference warnings,
size limits, pre-restore snapshot + undo for replace, and no overwrite of existing records in
merge mode (conflicts are counted and reported).

## 5. Target schema (PostgreSQL)

```
workspaces(id pk, name, school_name, teacher_name, academic_year, settings jsonb, created_at, updated_at)
users(id pk, email, password_hash, role, created_at, …)          -- platform-owned
memberships(workspace_id fk, user_id fk, role, pk(workspace_id, user_id))
classes(id pk, workspace_id fk, name, grade, subject, note, created_at, updated_at)
students(id pk, workspace_id fk, first_name, last_name, full_name, student_code, status,
         pin_hash, pin_salt, created_at, updated_at)             -- unique(workspace_id, student_code)
enrollments(student_id fk, class_id fk, pk(student_id, class_id))
subjects(id pk, workspace_id fk, name)
questions(id pk, workspace_id fk, subject, grade, chapter, topic, skill, difficulty, type,
          text, options jsonb, correct, accepted_answers jsonb, explanation, tags text[],
          version, created_at, updated_at)
question_versions(id pk, question_id fk, version, payload jsonb, created_at)
exams(id pk, workspace_id fk, title, subject, grade, type, duration, instructions,
      total_score, status, published_at, archived_at, created_at, updated_at)
exam_questions(id pk, exam_id fk, source_question_id, source_version, type, text, options jsonb,
               correct, accepted_answers jsonb, explanation, points, position)
assignments(id pk, workspace_id fk, exam_id fk, class_id fk, type, starts_at, due_at,
            deadline_policy, active, deleted, instructions, created_at, updated_at)
attempts(id pk, workspace_id fk, assignment_id fk, exam_id fk, class_id fk, student_id fk,
         status, started_at, expires_at, last_saved_at, submitted_at, submission_id,
         exam_snapshot jsonb, revision int)
attempt_answers(attempt_id fk, question_id, value jsonb, updated_at, pk(attempt_id, question_id))
submissions(id pk, workspace_id fk, assignment_id fk, attempt_id fk, exam_id fk, student_id fk,
            class_id fk, exam_snapshot jsonb, earned numeric, total numeric, status,
            manual_pending bool, feedback, submitted_at, graded_at, revision int)
grading_records(id pk, submission_id fk, question_id, score numeric, feedback, graded_by fk,
                graded_at, previous_score numeric)
audit_logs(id pk, workspace_id fk, actor_id fk, action, entity, entity_id, payload jsonb, created_at)
attachments(id pk, workspace_id fk, question_id fk, storage_key, mime, bytes, created_at)
```

Indexes: `students(workspace_id, student_code)`, `exams(workspace_id, status)`,
`assignments(workspace_id, exam_id)`, `submissions(workspace_id, exam_id, student_id)`,
`attempts(student_id, status)`, `audit_logs(workspace_id, created_at)`.

Rules: every table carries `workspace_id`; row-level security keyed on the caller's
memberships; `exam_questions` is immutable once the exam leaves `draft`; submissions and
grading records are append-only (regrades insert a new `grading_records` row).

## 6. Document → database procedure

1. Export from the app (`تنظیمات و پشتیبان → دریافت فایل پشتیبان`). Keep the file.
2. Validate with `POST /backup/validate`; resolve every error, review warnings.
3. Import inside one transaction:
   workspace → subjects → classes → students → enrollments → questions (+versions) →
   exams (+exam_questions) → assignments → attempts → submissions → grading_records.
4. **Id preservation:** existing ids are inserted verbatim (`id` is text/uuid), so backup
   files, links and reports stay valid. Only collisions with an existing row are reported.
5. Recompute `total_score`, `earned` and status server-side; never trust the file's numbers.
6. Verify counts against `payload.counts`; a mismatch aborts the transaction.
7. Record the migration in `audit_logs` and store `meta.schemaVersion`/`importedAt`.
8. Keep the uploaded JSON in cold storage for 30 days; it is the rollback.

Rollback: the transaction either commits completely or not at all; for a committed import the
pre-import snapshot (stored by step 8) is re-imported with the same procedure.

## 7. What is not migrated

- `games[]` metadata only (`status: "metadata_only"`); execution data does not exist.
- Corrupt legacy keys (never migrated, only reported).
- Browser-only preferences (sidebar collapse) — they live in `localStorage`, not the document.
