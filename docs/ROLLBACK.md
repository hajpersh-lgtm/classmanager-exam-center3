# Rollback procedure — Xdars 3.0.0

Rolling back a Xdars release is two independent decisions: the **application image** and the
**database schema**. Do them in that order and never assume the database can follow the image
backwards.

## 1. Application rollback (always possible)

```sh
docker stop xdars && docker rm xdars
docker run -d --name xdars -p 3000:3000 --env-file /path/to/production.env xdars:<previous-tag>
```

The 3.0.0 API reads the schema left by the migrations, so an older image started against the
new schema is only safe for the short window described below.

**Schema compatibility of an older image against the 3.0.0 schema**

| Older image | Runs on the 3.0.0 schema? | Notes |
| --- | --- | --- |
| 2.2.1 | Partially | It ignores the new tables and columns and keeps working for teachers. Student sign-in by national code does not exist there, so students whose accounts were created after the upgrade cannot sign in. |
| ≤ 2.2.0 | No | The workspace/status constraints and the single-admin index differ; do not run it against the migrated database. |

If the previous image cannot serve the new data, restore the pre-upgrade database dump instead
of running an older image on the new schema.

## 2. Database rollback (only with the preconditions below)

**Image rollback and schema rollback are independent, and neither replaces the other.**
Section 1 restores the application image and leaves the database schema untouched; this section
changes the database schema and does not restore a previous release. Never run both in one
step: a failure in the middle leaves no known-good state.

**No down-migration command ships in Xdars 3.0.0.** The only migration command in this
repository is the forward runner: `npm run migrate` executes
`node dist/database/run-migrations.js`, which applies every pending migration **up**. It has no
reverse mode, and invoking or requiring that module — directly or through any startup script —
is always an up-migration. Never run it as part of a rollback: against a rolled-back schema it
would re-apply the migrations you just removed.

A schema rollback is therefore an operator procedure, not a supported command:

1. Take and verify the dump described under **Before any down**; it is the only recoverable
   rollback.
2. Stop the application. Do not start the 3.0.0 image against a schema that has been rolled
   back.
3. Reverse the migrations in order, one at a time, starting with 1300. This needs a reviewed
   script written by the operator against TypeORM's own `DataSource.undoLastMigration()`: no
   such script is shipped in this repository and none is covered by the test suite, so rehearse
   it on a restored copy of the database before touching production.
4. Apply the preconditions below (1300 first, then 1200) and verify with section 3.

Because no reverse interface is shipped or covered by the test suite, this release does not
provide Production rollback readiness. Treat a verified `pg_dump` restore as the supported
recovery path, and plan a separately designed and tested rollback project before a Production
release.

### 1300 — EnrollmentDecision (safe)

`down` converts every `rejected` membership to `removed` and restores the
`active|pending|removed` constraint. Nothing is deleted; the only loss is the distinction
between "the teacher declined" and "the teacher later removed the student". A student who was
declined can no longer tell why.

### 1200 — AccountsAndIdentity (destructive, gated)

`down` **deletes**:

- `student_enrollments` — every multi-teacher membership;
- `student_invites` — every unused invitation;
- `auth_rate_limits` — the shared sign-in counters;
- `students.national_code_hmac`, `national_code_enc`, `national_code_last4` — the entire
  national-code identity;
- `users.approved_at`, `approved_by`, `rejection_reason`, `deleted_at` and the single-admin
  index.

It **fails** (and rolls back nothing) when either precondition is unmet:

1. any `users` row is `pending`, `rejected` or `deleted`, or any `workspaces` row is `pending`
   — the restored check constraints do not allow those states;
2. any other statement errors.

Resolve those rows first (`UPDATE users SET status='active' …`) or do not run the down.

Two deliberate deviations from a byte-for-byte schema revert:

- `students.workspace_id` and `students.code` stay **nullable**. Restoring `NOT NULL` would
  fail for a global student who has no legacy workspace, and would delete nothing useful.
- The `students_national_code_hmac_uq` index is dropped with its column, so a re-apply of 1200
  recreates it.

### Before any down

```sh
pg_dump -Fc "$DATABASE_URL" > pre-rollback-$(date +%F).dump
```

A `down` of 1200 is not recoverable from the database itself: the national-code ciphertext and
the memberships are gone. The dump is the rollback.

## 3. Verification after a rollback

```sh
curl -fsS http://127.0.0.1:3000/api/v1/health/ready
```

Then, in the UI: sign in as a teacher, open one workspace, open an existing exam and confirm
the question count and one student's result are unchanged. Sign in as a student and confirm the
sign-in method the restored schema supports.

## 4. What must never be done

- Do not run `down` on production without a verified dump and the operator's explicit approval.
- Do not edit an already-applied migration file: the `migrations` table records it by name, and
  a changed body never re-runs.
- Do not roll back the image and the schema in the same step; a failure in the middle leaves no
  known-good state.
