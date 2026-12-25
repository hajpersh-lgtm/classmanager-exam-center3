# Database migration guide — Xdars (PostgreSQL on TNTcloud cPanel)

Two migration paths exist and they are independent:

- **Server schema migrations** (PostgreSQL, TypeORM) — the production database path in §1.
- **Offline document migrations** (`localStorage`, standalone HTML build) — sections 3–7. They
  never touch a server database.

## 1. Server schema migrations

Fifty migrations are registered in `backend/src/database/migrations`, applied in registry
order by `npm run migrate` (`node dist/database/run-migrations.js`). The runner records each
applied migration in the `migrations` table and skips it afterwards. Each migration runs in
its own transaction (`transaction: 'each'`): a failing migration rolls itself back and stops
the run, leaving earlier ones applied.

| # | Migration | What it adds |
| --- | --- | --- |
| 0 | `1700000000000-InitialSchema` | Workspaces, users, memberships, classes, students, questions, exams, assignments, attempts, submissions, grading, audit. |
| 1–11 | `…100` … `…1100` | Workspace settings and games, question bank, student accounts, taxonomy, super admin, educational games, HTML5 packages, AI infrastructure, AI quota refunds, exact exam points, result withdrawal. |
| 12 | `1700000001200-AccountsAndIdentity` | Global student identity and account approval — see below. |
| 13 | `1700000001300-EnrollmentDecision` | Adds `rejected` to the enrollment status domain. |
| 14 | `1700000001400` | Subsequent account, class and platform administration schema. |
| 15–34 | `…1500` … `…3400` | Platform operations, support/notifications, health monitoring, backup/restore and CMQ import approval, plus intervening schema additions. |
| 35 | `1700000003500-AiContentStudio` | Educational source catalogue, private source files/pages and Content Studio request/question/usage tables. |
| 36 | `1700000003600-AiContentStudioRunGuard` | Run ownership, leases and idempotent question insertion. |
| 37 | `1700000003700-AiContentStudioRequestSources` | Multi-source provenance and backfill of existing single-source requests. |
| 38 | `1700000003800-ContentStudioAuditHardening` | Fail-closed external-provider permission and quota reservation fields. |
| 39 | `1700000003900-ContentStudioLicenseRightsAndSendLease` | Explicit source rights, permission revisions and provider-send leases. |
| 40 | `1700000004000-ContentStudioContentRevision` | Independent source-content revisions and provenance backfill. |
| 41 | `1700000004100-ContentStudioProviderCredentials` | Encrypted provider credentials and credential references in request/usage history. |
| 42 | `1700000004200-CmqAutoGradeOnlyReviewMode` | Persists the CMQ conversion-only policy on its review session, so approval and import cannot be switched to ordinary mode by a modified request. |
| 43 | `1700000004300-CmqSourceDocuments` | The uploaded source document a CMQ review is grounded in: the digest of the bytes the server read and the extracted text of every page. |
| 44 | `1700000004400-CmqIntegrityConstraints` | Foreign keys and guards for those grounding tables, so a document cannot outlive its workspace and a review cannot cite a document that is gone. |
| 45 | `1700000004500-CmqQuestionRegistry` | `cmq_question_registry`: the server's own record of each question's CMQ classification, outside the editable payload, back-filled from the payloads as `cmq` or `legacy_unclassified`. **The API reads this table during bootstrap**, so a release started before this migration is applied does not boot at all (§1.4.1). |
| 46 | `1700000004600-CmqAnswerConfirmations` | Server-authenticated teacher confirmation of CMQ answer keys, including answer/content fingerprints and a server signature. Existing review sessions are not back-filled. |
| 47 | `1700000004700-ExamNavigationProgress` | `exam_attempts.furthest_index`, initialized to `0` for existing attempts and made `NOT NULL DEFAULT 0`, to enforce the no-previous-question rule server-side. |
| 48 | `1700000004800-ExamProctoringEvents` | Append-only `exam_proctoring_events` table and indexes for attempt/time and workspace/time. |
| 49 | `1700000004900-ExamAssignmentWindows` | `exam_assignments.starts_at`, `duration_minutes`, `settings`, and a validated constraint requiring start before due time when both exist. |

The cPanel runtime does **not** apply migrations on startup: `deploy/cpanel/server.js` starts
only the API. The GitHub production-publish workflow builds and uploads the release over FTPS;
the host release agent applies files and checks health, but **neither executes database
migrations**. The workflow's `migration_preapproved` input is the owner's attestation that
migrations have already been applied; it is not a command that runs them, and since the approved
migration path landed it is no longer sufficient on its own — a migration-bearing release also
needs the host's signed migration report. Never check it merely to bypass the gate. The approved
host-side path is [MIGRATION-ARTIFACT.md](MIGRATION-ARTIFACT.md): one signed artifact per commit,
one owner-run command, a ledger row per migration, and a signed report the publish gate verifies.
Each migration runs in its own transaction, so a failed sequence can leave earlier migrations
applied.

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

### 1.3.1 Checks for migrations 46–49 (PR #146)

These are the four additive migrations introduced by commit
`adc70d45ca5b8350f14778c91f2e0488e91494f5`. They are applied in registry order after
`CmqQuestionRegistry1700000004500`. The expected production baseline must be confirmed from
the live `xdars_exam` ledger; do not infer it from the deployed application version alone.

**Before applying:**

```sql
SELECT current_database(), current_user;
SELECT name FROM migrations ORDER BY id DESC LIMIT 5;
```

The target must be exactly `xdars_exam`. If the last applied migration is not
`CmqQuestionRegistry1700000004500` (or the four target migrations are already recorded), stop
and reconcile the live ledger with the signed artifact. Do not manually insert ledger rows or
skip migrations. The migration runner itself enforces that the applied ledger is a prefix of the
signed registry.

**After applying:**

```sql
-- 46: the answer-confirmation evidence table and its uniqueness rule exist
SELECT to_regclass('public.cmq_answer_confirmations') AS table_name;
SELECT indexname FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'cmq_answer_confirmations'
 ORDER BY indexname;
SELECT conname FROM pg_constraint
 WHERE conrelid = 'public.cmq_answer_confirmations'::regclass
   AND conname = 'cmq_answer_confirmations_review_draft_uq';

-- 47: all existing and new attempts have a defined progress counter
SELECT count(*) FILTER (WHERE furthest_index IS NULL) AS null_progress,
       min(furthest_index) AS min_progress
  FROM exam_attempts;
SELECT column_name, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'exam_attempts'
   AND column_name = 'furthest_index';

-- 48: the event table and both access indexes exist
SELECT to_regclass('public.exam_proctoring_events') AS table_name;
SELECT indexname FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'exam_proctoring_events'
 ORDER BY indexname;

-- 49: assignment window columns and validated constraint exist
SELECT column_name, data_type, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'exam_assignments'
   AND column_name IN ('starts_at', 'duration_minutes', 'settings')
 ORDER BY column_name;
SELECT conname, convalidated, pg_get_constraintdef(oid)
  FROM pg_constraint
 WHERE conrelid = 'public.exam_assignments'::regclass
   AND conname = 'exam_assignments_window_check';

-- Ledger: all four target migrations must be recorded as applied
SELECT name FROM migrations
 WHERE name IN (
   'CmqAnswerConfirmations1700000004600',
   'ExamNavigationProgress1700000004700',
   'ExamProctoringEvents1700000004800',
   'ExamAssignmentWindows1700000004900'
 )
 ORDER BY name;
```

Expected: the evidence table, indexes and named uniqueness constraint exist; no attempt has a
NULL `furthest_index`; the column is `NOT NULL` with default `0`; the proctoring table and
both indexes exist; the three assignment columns exist; and
`exam_assignments_window_check` is validated. The ledger query returns exactly four rows.
Existing assignments intentionally retain `starts_at = NULL` and
`duration_minutes = NULL` unless explicitly set later; do not backfill them with guessed values.
The migration is additive and does not rewrite answers, attempts, grades or published results.

**Rollback warning:** do not run TypeORM `down` migrations as a release rollback. Migration 46
can remove teacher answer-confirmation evidence, 48 can remove proctoring events, and 49 removes
assignment scheduling/settings data. The supported recovery is the verified pre-migration
custom-format dump and the documented restore procedure, not a schema-only `down`.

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

This is an operational checklist, not an instruction to publish from cPanel. Code publishing
remains the owner-approved GitHub Actions → explicit FTPS → host release-agent flow documented
in `docs/APPROVED-PUBLISHING.md`. The current FTPS workflow and host agent do not execute SQL
migrations. For a release that changes migration files, do not dispatch it until the separate
host-side migration execution path has been prepared and verified; `migration_preapproved`
must attest to a completed migration, not an intended future action.

1. **Schedule a maintenance window** and prevent writes while the schema changes. On this host,
   the application is managed by cPanel Node.js/Passenger, not Docker.
2. **Take and verify a database dump** using the direct TNTcloud PostgreSQL connection:
   `pg_dump -Fc "$DATABASE_URL" > pre-release-$(date +%F).dump`, then
   `pg_restore --list pre-release-$(date +%F).dump`. Keep the dump outside the release tree.
3. **Confirm the target and baseline** before any write:
   ```sql
   SELECT current_database(), current_user;
   SELECT name FROM migrations ORDER BY id DESC LIMIT 1;
   ```
   For the PR #146 release based on commit
   `adc70d45ca5b8350f14778c91f2e0488e91494f5`, the expected pre-release baseline, if the
   production database is current with the last deployed schema, is
   `CmqQuestionRegistry1700000004500`. Confirm this against the live ledger before doing
   anything; if it differs, stop and reconcile the actual schema. Do not assume the baseline
   from the commit or health endpoint.
4. **Run the approved one-shot runner only after the target build is available on the host**.
   The approved entry point is the migration artifact's runner
   (`docs/MIGRATION-ARTIFACT.md` §5): it verifies the signed artifact, the target database, the
   backup and the lock before it applies anything, and records every migration. The lower-level
   `deploy/cpanel/migrate.sh --yes` still exists and requires the direct `DATABASE_URL` plus a
   built `backend/dist/database/run-migrations.js`; it refuses an unset URL and a real database
   without the explicit `--yes`, but it records nothing beyond TypeORM's `migrations` table and
   is not the path the publish gate accepts as evidence. Do not place database credentials in
   GitHub, commit them, paste them into chat, or print them in logs.
5. **Verify the migration ledger**:
   ```sql
   SELECT name FROM migrations ORDER BY id DESC LIMIT 7;
   ```
   For PR #146, the four expected new names are
   `CmqAnswerConfirmations1700000004600`, `ExamNavigationProgress1700000004700`,
   `ExamProctoringEvents1700000004800`, and `ExamAssignmentWindows1700000004900`.
   Run the detailed schema checks in §1.3.1 as well; a ledger row alone does not prove that
   the columns, constraints and indexes are correct.
6. **Restart and verify the application** only after schema verification. Check
   `/api/v1/health/ready` and `/api/v1/health`; health proves the running commit, not that
   the database schema is current.
7. **Smoke-test existing teacher/student sign-in, one exam and one result**, then test the
   super-admin Content Studio paths before reopening normal traffic.

Each migration runs in its own transaction (`transaction: 'each'`): a failed run stops at
the failing migration and rolls that migration back completely, while earlier committed
migrations stay applied. The chain is resumable: inspect the error and schema, then retry only
after the cause is understood. The host execution step itself is
[MIGRATION-ARTIFACT.md](MIGRATION-ARTIFACT.md) — a separate, signed artifact run by the owner —
and it is validated on a scratch database, not yet on production.

### 1.4.1 The migration runs before the release starts, never after

**The pending migrations must be applied before the new release is started — before Passenger
restarts into the new version.** The schema is no longer something the API only touches once it is
serving requests: `backend/src/main.ts` calls `signUnsignedRegistryRows()` (line 30) inside
`bootstrap()`, before the HTTP listener exists, and that function reads
`cmq_question_registry`, the table `1700000004500-CmqQuestionRegistry` creates. A process started
against a database that has not been migrated throws
`42P01: relation "cmq_question_registry" does not exist`, exits, and answers nothing at all — not
`/health`, not `/api/v1/health`, not `/api/v1/health/ready`. This is not a degraded start that a
monitor can distinguish from a slow one: there is no start. A CI smoke test failed exactly this
way, with that error, which is why the order is written down here rather than left to judgement.

On the cPanel host the order has one practical consequence, because the release agent owns the
restart. `deploy/cpanel/agent/apply-release.mjs` copies the files, writes `.deployed-sha`, touches
`tmp/restart.txt` and probes health inside a single run, within one cron tick
(`docs/FTPS-CRON-RELEASE.md` §*Applying, verifying, rolling back*). There is no pause between "the
new files are on disk" and "Passenger starts the new code" in which an operator could still apply
the migration, and the agent is not allowed to run SQL. So for a release that adds a migration the
migration is applied **before the package is published**, not after it: `docs/MIGRATION-ARTIFACT.md`
§5.3 before §5.5, or the §1.4 runbook above before the release is dispatched. The
`migration_preapproved` input does not change the order — it is an attestation that the work is
already done, not an executor (`docs/APPROVED-PUBLISHING.md`).

If the order is inverted anyway, the agent behaves as designed: the probe never sees a `200` from
readiness (the web server answers for an application that is not serving), the `startupError` field
of the report carries the text that explains why, and the release is reported `rolled_back` with
the previous files restored and the previous commit proven serving again. **That rollback restores
files, not the schema.** A migration that did run stays applied, and one that did not run stays
pending, so the recovery is to apply the pending migration and publish the same release again —
the chain is resumable, so the runner continues at the first unapplied migration (§1.4) — not to
undo anything in the database. If the schema itself is wrong, the recovery is the verified pre-release dump from §1.4
step 2 (§1.5).

### 1.5 Rollback

`1300` down is safe (it only converts `rejected` to `removed`). `1200` down is destructive: it
drops the memberships, the invitations, the rate-limit table and the national-code columns, and
it fails while any `pending`/`rejected`/`deleted` user exists. Read
[`ROLLBACK.md`](ROLLBACK.md) before running either. No down-migration command ships in the
repository and the reverse path is not test-covered; the verified pre-upgrade dump is the
supported recovery path.

**Rolling the application back is not one of these operations, and it does not perform one.**
Both the agent's automatic rollback after a failed health check and a manual return to the
previous commit restore *files*; the schema stays exactly where the last migration run left it
(§1.4.1). `4500`'s own `down()` drops the table and its triggers, and with them the
classifications teachers recorded; it exists so a scratch database can be reverted, not as a
release step, and no command in this repository invokes it. An operator who needs the table's
contents first takes `pg_dump --table=cmq_question_registry --data-only`.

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
