# Approved migration artifact — the host-side migration path

The release path (GitHub Actions → explicit FTPS → Host Agent) applies application files and
**never executes SQL**. This document describes the separate, independently approved path that
does, why it exists, what it refuses, and how to run it. It does not change the release path:
the agent, the cron entry, the signing keys, Passenger and every existing host path stay as
they are.

> Status: the path is implemented and validated against PostgreSQL 16 on a scratch database
> (see §7). It has **not** been run against production. Running it is an owner action, and this
> document is not permission to run it.

## 1. Why the release path cannot carry migrations

An audit of the current host tooling (`deploy/cpanel/agent/apply-release.mjs`,
`docs/FTPS-CRON-RELEASE.md`, `docs/HOST-AGENT-OWNER-EXECUTION.md`) found:

- The agent's only trigger is a package dropped into `<staging>/incoming/<commit>/` with a
  `manifest.json`; its only modes are `--version`, `--preflight`, `--diagnose`, `--dry-run` and
  `--help`. There is no job type, hook or command slot for SQL.
- The agent verifies a signed manifest, extracts the tree, backs up the application root, copies
  files in, touches `tmp/restart.txt`, health-checks and writes a signed state. It never builds
  and never migrates.
- `deploy/cpanel/migrate.sh` requires a built `backend/dist/database/run-migrations.js` and a
  `DATABASE_URL` in the process environment — i.e. a shell on the host and the database
  credential in it.
- The application never migrates at startup (`deploy/cpanel/server.js` starts only the API), and
  the publish workflow's `migration_preapproved` input is an attestation, not a command.

So a migration needs three things the release package cannot give: a runner built from an
approved commit, an owner decision that is separate from the publish decision, and a database
credential that is never stored in GitHub. The migration artifact provides exactly those, and
reuses what already exists: the release signing key, the host state key, the FTP chroot, and the
official TypeORM registry.

## 2. The pieces

| Piece | Where | What it does |
| --- | --- | --- |
| Artifact builder | `tools/build-migration-artifact.mjs` | Collects the compiled registry, the compiled data source it imports, the dependency closure from the lockfile and the runner; hashes every file; signs the manifest with `RELEASE_PROVENANCE_KEY`. |
| Host runner | `deploy/cpanel/migration-runner.mjs` | Verifies the artifact, proves the target, checks the backup, takes the lock, applies the pending migrations and writes a signed report. |
| Build workflow | `.github/workflows/migration-artifact.yml` | Owner-only dispatch on `main`; waits for CI on that commit; builds, verifies, uploads the tree as the run's `migration-artifact-<artifactId>` download, and optionally stages the same tree in `<staging>/migrations/<artifactId>/` over FTPS. |
| Download gate | `tools/prepare-migration-download.mjs` | Runs before the upload: refuses a tree with a missing file, a changed byte, no signature or the wrong approval digest, and writes the companion `migration-metadata.json`. |
| Report verifier | `tools/verify-migration-report.mjs` | Verifies the host report's signature and its commit/artifact/database binding. |
| Publish gate | `tools/verify-deployed-state.mjs --gate`, `publish.yml` | A migration-bearing release needs a verified report, not only the owner's attestation. |

The artifact contains **only** what a migration run needs: `backend/dist/database/**`,
`backend/dist/{config,version}.js` and every compiled file those require, `backend/package.json`,
the dependency closure (`typeorm`, `pg`, `reflect-metadata` and their transitive packages), and
the runner. It contains no HTTP surface, no frontend and no `.env`.

## 3. The artifact contract

`manifest.json` (the file that is uploaded **last**, so a half-uploaded directory is never run):

```json
{
  "format": 1,
  "schema": "cmec-migration-artifact/1",
  "channel": "migration",
  "artifactId": "<commit[0:12]>-<contentDigest[0:12]>",
  "commit": "<40 hex>",
  "contentDigest": "<sha256 of the commit, target, migrations, files and dependencies>",
  "targetDatabase": "xdars_exam",
  "runner": "backend/dist/database/approved-migration-runner.mjs",
  "migrations": [{ "name": "<TypeORM class name>", "file": "...", "sha256": "..." }],
  "dependencies": { "node_modules/typeorm": "0.3.x" },
  "files": [{ "path": "backend/...", "sha256": "...", "size": 1234, "mode": 420 }],
  "provenance": { "format": 1, "algorithm": "ed25519", "keyId": "<sha256 of the public key>", "payload": { }, "signature": "<base64>" }
}
```

The signature covers the canonical JSON of `provenance.payload`, which names the schema, channel,
repository, workflow (`migration-artifact.yml`), event (`workflow_dispatch`), ref
(`refs/heads/main`), commit, run id, **actor and triggering actor**, target database, content
digest, manifest digest and `issuedAt`. A manifest edited after signing, a different commit, a
different workflow, a different actor, a different database or a replayed build all fail one of
those checks.

## 4. Threat model

| Threat | Control |
| --- | --- |
| A tampered package (FTP account, or anything else inside the chroot) | Ed25519 signature with `RELEASE_PROVENANCE_KEY`, verified with the public half **outside** the chroot (`release-signing.pub`), plus a sha256 and size for every file and a refusal of any file the manifest does not list. |
| A migration outside the approved commit | The signature covers the commit and the content digest; the runner also requires the compiled registry to match the signed migration list exactly. |
| A replayed old request | `issuedAt` freshness (30 days) and the drift rule: the database's applied migrations must be a **prefix** of the artifact's registry, so an older artifact is refused once anything newer is applied. The approval digest binds the run to one artifact. |
| Two runs at once | `pg_try_advisory_lock(728119000000001)` on a dedicated connection for the whole run; a second run exits 4 without touching anything. |
| The wrong database | The target is signed into the manifest; the runner compares the URL's database name, then `current_database()` on the live connection. `xdars_classmanager` is refused by name, and no other name is accepted. |
| An incomplete artifact | Every file is checked for presence, size and digest; the registry must equal the signed list; the runner refuses before connecting. |
| Losing the connection mid-run | Each migration runs in its own transaction (`transaction: 'each'`), the failure is recorded with the failing migration's name, the process exits 1, and the run is left resumable. |
| A failed migration | The run stops, the ledger row is `failed`, earlier migrations stay applied (they are separate transactions), and the reason is recorded without the connection string. |
| A missing or wrong backup | `--backup` must be a PostgreSQL custom-format dump (`PGDMP`), recent (24 h by default), and `pg_restore --list` must read it unless the operator passed `--backup-verified`. |
| Secrets in logs, reports or the ledger | The connection string is redacted from every message, the report carries only database name, user and server version, and a test asserts no connection URL is printed and that the password never appears outside the role name the report declares (a test server may use one word for both, as CI does). |

## 5. Runbook

### 5.1 Build the artifact (owner, in GitHub)

Actions → **Approved migration artifact** → Run workflow, on `main`:

- `expected_commit_sha`: the full SHA of the commit whose migrations you want applied;
- `confirm_build_migration_artifact`: checked;
- `upload_to_host`: checked, to stage the tree in `<staging>/migrations/<artifactId>/`.

The run waits for green CI on that commit, builds, signs, verifies, and prints the **artifact id**
and the **approval digest**. Copy the digest: it is the approval token for step 5.3 and the
`migration_artifact_digest` for step 5.5.

The run also publishes a downloadable artifact named `migration-artifact-<artifactId>` (kept 30
days), whether or not the host staging box was checked. It holds `migration/` — the signed tree
with `manifest.json` — and `migration-metadata.json` (commit, approval digest, migrations, file
count and the provenance signature). The upload only happens when the gate in
`tools/prepare-migration-download.mjs` confirms every signed file is present and unchanged, so a
green run always leaves a complete, verifiable tree to download.

### 5.2 Back up and verify (owner, on the host)

Follow `docs/MIGRATION.md` §1.4 steps 1–2 — maintenance window, then:

```sh
pg_dump -Fc "$DATABASE_URL" > /home/xdars/backups/pre-release-$(date +%F).dump
pg_restore --list /home/xdars/backups/pre-release-$(date +%F).dump | head
```

Keep the dump outside the release tree. The runner refuses a dump older than 24 h.

### 5.3 Apply (owner, one command on the host)

```sh
cd /home/xdars/xdars-deploy/migrations/<artifactId>
DATABASE_URL='postgres://…/xdars_exam' \
  /opt/alt/alt-nodejs24/root/usr/bin/node \
  backend/dist/database/approved-migration-runner.mjs \
  --approval <approval digest> \
  --backup /home/xdars/backups/pre-release-YYYY-MM-DD.dump
```

`--dry-run` first if you want the plan without changing the database: it verifies the artifact,
the target, the backup and the lock, prints the pending list, and writes a signed `dry_run` report
locally. It creates no database tables and inserts no ledger rows.

The runner writes `migration-report.json` next to the artifact **and** in
`<staging>/migrations/migration-report.json`, signed with `state-signing.key` (the key the agent
already uses for `deployed.json`). Exit codes: `0` applied or nothing pending, `1` a migration
failed, `2` usage, `3` untrusted artifact, `4` lock held, `5` wrong target or unusable backup.

### 5.4 Verify the ledger

```sql
SELECT status, baseline, head, applied, started_at, finished_at
  FROM release_migration_runs ORDER BY started_at DESC LIMIT 3;
SELECT migration_name, applied_at, status, commit_sha
  FROM release_migration_ledger ORDER BY applied_at DESC LIMIT 10;
```

Then run the post-migration checks in `docs/MIGRATION.md` §1.3 for the schema that changed.

### 5.5 Publish the code (owner, in GitHub)

**Approved production publish**, with the usual inputs plus:

- `migration_preapproved`: checked;
- `migration_artifact_digest`: the digest from step 5.1.

The workflow reads `<staging>/migrations/migration-report.json` over FTPS and requires it to
verify with `STATE_SIGNING_PUBLIC_KEY`, name this commit, name this artifact digest, and record
`xdars_exam`. A missing, unsigned or mismatched report leaves the gate closed, whatever the
attestation says. A release that changes no migration file is unaffected.

## 6. Recovery

There is no automatic rollback and no `down` migration path. Each migration runs in its own
transaction, so a failure stops at the failing migration with the earlier ones committed and
recorded; the run is resumable once the cause is understood.

The supported recovery is the verified dump from step 5.2:

1. stop writes (maintenance window, keep Passenger stopped);
2. `pg_restore --clean --if-exists -d "$DATABASE_URL" <dump>` — this restores the schema **and**
   the `release_migration_runs` / `release_migration_ledger` rows to the pre-migration state;
3. `SELECT name FROM migrations ORDER BY id DESC LIMIT 5;` must match the dump's baseline;
4. restart the application and run the smoke checks in `docs/MIGRATION.md` §1.4 step 7.

A restore is rehearsed in `docs/DISASTER-RECOVERY-REHEARSAL.md`'s procedure, not by this path; this
path only guarantees that a restorable dump exists before it starts.

## 7. Tests

`backend/src/test/migration-artifact.test.ts` runs in the normal backend suite and covers:

| # | Requirement | Test |
| --- | --- | --- |
| 1 | Independent artifact build | `builds from one commit with a signed, hash-covered tree` |
| 2 | Hash and signature validation | same test, plus `verifyArtifactTree`/`verifyProvenance` |
| 3 | Artifact with an invalid commit | `refuses an artifact that commits another commit` |
| 4 | Wrong database refused | `only xdars_exam may be migrated, and never xdars_classmanager` |
| 5 | Unapproved migration refused | `refuses an edited manifest, a changed file and a foreign key` (the registry must equal the signed list) |
| 6 | Concurrent run refused | `refuses a second concurrent run, a wrong approval and another database` |
| 7 | Successful run on PostgreSQL | `applies the chain, records every migration, and a re-run changes nothing` |
| 8 | Re-run applies nothing | same test (second run is `up_to_date`, ledger unchanged) |
| 9 | Failing migration behaviour | `a failing migration stops the run, is recorded, and never leaks the connection string` |
| 10 | No secret disclosure | same test |
| 11 | `xdars_classmanager` untouched | `refuses a second concurrent run…` (asserts the database has no tables) |
| 12 | Compatibility with the current agent | `the migration artifact is not a release package the agent would apply` |

Run them with a disposable PostgreSQL server:

```sh
cd backend
DATABASE_URL_TEST=postgres://…/cmec_test CMEC_MIGRATION_TEST_FORCE=1 npm test
```

`CMEC_MIGRATION_TEST_FORCE=1` is required only when the server already has a database named
`xdars_exam`; without it the PostgreSQL half skips rather than dropping a database that may be
real.

## 8. Limits, stated plainly

- **A person runs the migration.** The host has no SSH and the agent must not change, so the
  owner runs one command in cPanel's terminal, after a backup. Nothing in this path can run
  itself, by design.
- **The report is evidence, not proof of correctness.** It proves which artifact ran, against
  which database, with which result. Whether the schema is right is the post-migration checks'
  job.
- **The first run creates the ledger tables.** `release_migration_runs` and
  `release_migration_ledger` are additive (`CREATE TABLE IF NOT EXISTS`) and appear on the first
  run, before the first migration.
- **Production has not been migrated by this path.** See the status note at the top.
