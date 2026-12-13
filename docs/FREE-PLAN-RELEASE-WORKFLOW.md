# Free-plan release workflow: what exists and what is proposed

> **Status.** This document has two halves and they must not be confused.
>
> * **Implemented and verified on `main`** — the pull-request checks, the dispatch-only publish
>   workflow, the chrooted FTPS staging area, the out-of-chroot apply agent, the migration
>   *detection* gate and the rollback behaviour. Sections 2, 4, 5 (first half), 6 and 7 describe
>   these as they are.
> * **Proposed, not implemented** — the two-stage "prepare / deploy" approval in section 3, and the
>   visibility guard mentioned in section 9. Neither exists in the repository. Nothing in this
>   document is a claim that a GitHub setting is active; no branch protection, ruleset, environment
>   reviewer or required status check is configured for this repository today (see section 7).

## 1. Purpose and scope

This page explains how a change travels from a feature branch to the production host on a GitHub
Free plan, which controls are real, and which ones would have to be added. It is the Free-plan
companion to [APPROVED-PUBLISHING.md](APPROVED-PUBLISHING.md), which remains the operator runbook.

Scope: the GitHub workflows in `.github/workflows/`, the cPanel release tooling in `deploy/cpanel/`,
and the migration entry points. It does not cover application behaviour.

### What is on `main`, and what is only in an open pull request

Three controls that are often assumed to be part of the release path are recorded below.
`environment: production` is not used: PR #84 has merged, and the publish job reads repository-level
secrets and variables directly after the credential-free owner-dispatch guard.

| Control | On `main` |
| --- | --- |
| `environment: production` on the publish job | no — repository-level secrets/variables are used after owner dispatch validation |
| `.github/CODEOWNERS` | yes — records owners; it does not enforce review without branch protection |
| Runner-side `CMEC_MIGRATE_CONFIRM` requirement before migrating | yes — `migrate.sh --yes` exports the confirmation for the runner |

Everything below describes the current `main` branch unless explicitly marked as proposed.

## 2. Verified release architecture today

The pipeline is a chain of narrow steps. Each one refuses rather than guesses.

### 2.1 Pull request checks

`.github/workflows/ci.yml` runs on `pull_request` and on `push` to `main`, so the merged commit is
checked again after the merge, not only before it. Five jobs must pass:

| Job name (exactly as GitHub reports it) | What it builds |
| --- | --- |
| `Frontend tests` | the page bundle and its tests |
| `Backend tests (PostgreSQL 16, Node.js 24)` | the API against PostgreSQL 16 |
| `Backend tests (PostgreSQL 18, Node.js 24)` | the API against PostgreSQL 18 |
| `cPanel build (Node.js 24)` | the host build script end to end |
| `Docker image and persistent-volume configuration` | the image and the compose configuration |

The backend job is a matrix over PostgreSQL `16` and `18`; both entries must pass.

`.github/workflows/risk.yml` classifies the pull request from its diff and **exits non-zero for a
High Risk change on purpose**. It is advisory: it reports the class in the job summary and through
its exit status, and it is designed never to be silently satisfied by a label. It is not a deploy
gate on its own — the publish workflow recomputes the class from the diff it is about to ship.
Changing that classifier is out of scope for any release-tooling work.

### 2.2 Publish is a manual, dispatch-only action

`.github/workflows/publish.yml` (`Approved production publish`) has no `push` and no
`pull_request` trigger. It runs only through **Actions → Approved production publish → Run
workflow**, and only from `main`:

* inputs: `expected_commit_sha` (the full 40-character SHA selected for release),
  `confirm_production_deploy` and `migration_preapproved` (the two booleans default to `false`);
* the job's `if:` requires `github.ref == 'refs/heads/main'` **and**
  `inputs.confirm_production_deploy`;
* `permissions:` are `contents: read` and `actions: read` — nothing writable;
* `concurrency: xdars-production-publish` with `cancel-in-progress: false`, so two releases cannot
  interleave.

### 2.3 What the publish run does, in order

1. **Checkout the exact owner-selected commit** (`ref: ${{ inputs.expected_commit_sha }}`, full history).
   The credential-free guard first requires this full SHA to match the selected `main` commit.
2. **Require a successful CI run for this exact commit** — `gh run list --workflow ci.yml --commit
   "$GITHUB_SHA"` and a `jq` assertion that some run is `completed` and `successful`. No run, or a
   run that is still going, fails the publish.
3. **Require the FTPS credentials** and configure `lftp` with TLS forced, certificate and hostname
   verification on.
4. **Read and verify the deployed baseline.** The host agent's `deployed.json` is read over the
   same FTP account, so it is never trusted as-is: its Ed25519 signature is verified with the
   `STATE_SIGNING_PUBLIC_KEY` repository variable, and the state must name the newest publish run
   in which the publish **job** actually ran and succeeded. A forged, unsigned, replayed or
   inconsistent state is treated as "no baseline".
5. **Build** with `deploy/cpanel/build.sh`, which produces the runtime tree (`public/`,
   `backend/dist/`, production-only `backend/node_modules/`, `src/core/*`, `deploy/csp.js`,
   `deploy/cpanel/server.js`) and refuses a tree that is missing any of them.
6. **Package** with `tools/package-cpanel-release.mjs`: `release.tar.gz` plus a `manifest.json`
   listing every file with its SHA-256 and size, the commit, the workflow run, and the migration
   files the package carries.
7. **Apply the migration gate and report the risk** (see section 5).
8. **Upload over explicit FTPS** into `incoming/<commit>/`: the archive first, `manifest.json`
   **last**. A directory without a manifest is never processed by the agent.
9. **Wait for the host agent's report** and accept only `applied` or `noop`, and only when the
   report names this exact commit **and** this exact workflow run (`<run id>/<attempt>`). A stale
   report, a report for another commit, or a `dry_run` report fails the run.

### 2.4 The host side

The FTP account is chrooted to `xdars-deploy`; it cannot reach the application root. The program
that applies a release, `deploy/cpanel/agent/apply-release.mjs`, is installed at
`/home/xdars/xdars-deploy-agent/apply-release.mjs`, **outside** that chroot, and runs on a cron
every five minutes.

The list below describes the agent **in this repository**. The host still runs the older build, which
understands only manifest format 1, so the signed-provenance rule below starts applying only after
that agent and the matching `release-signing.pub` are installed (see *Upgrading the host agent* in
[FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md)). It:

* verifies the manifest's signed provenance against the release public key installed next to it, and
  applies only a package signed by the approved publish workflow for this repository, this run and
  this commit — a staging package, an unsigned package, another workflow's package or an old
  format-1 manifest is refused before its archive is read;
* validates the manifest and every archive member, refusing links, absolute paths, `..` traversals
  and any `.env` file;
* checks every path component from the application root down before a backup, write, rename or
  delete, so nothing is written through a symlink;
* backs up the files it replaces, copies the release in, writes `.deployed-sha`, touches
  `tmp/restart.txt` so Passenger restarts into the finished tree, then health-checks;
* restores the previous files and restarts again if the health check fails;
* signs its state with an Ed25519 key that never leaves the agent directory;
* writes `incoming/<commit>/report.json` with one of `applied`, `noop`, `rejected`,
  `rolled_back`, `failed`, `superseded`, `dry_run`.

The full host description, including the one-time cPanel setup, is in
[FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md).

`.github/workflows/staging-dry-run.yml` is a **local** packaging/validation dry run: it builds the
runtime tree and the release package on the workflow runner and validates the manifest, archive,
file list, sizes and digests there, then reports the result in the job summary. It uploads nothing,
uses no FTP credential and cannot touch the production staging area, a pending production package,
manifest or report.

That isolation is the reason in force **today**: a dry-run package has no path to production at all —
no credential, no client, no remote path.

There is a second, independent barrier — the release-provenance change. The package the dry run
builds is on the `staging` channel and carries no signature (the workflow never receives
`RELEASE_PROVENANCE_KEY`), so the production agent refuses it on that basis alone. That barrier is
**implemented and CI-tested but not yet active on the host**: the installed agent predates format 2
and refuses such a package for a blunter reason (it does not understand the format), and the upgraded
agent plus the matching `release-signing.pub` have not been installed yet. Do not count on it until
that upgrade is done and a publish has been verified end to end.

The dry run therefore does **not** test the real host agent, the cron tick, a health probe or FTP
transport — only an approved `publish.yml` publish does that. A host-side staging rehearsal would
need a separate staging destination (its own FTP account or an isolated remote root the production
agent cannot reach); none is configured today.

## 3. Proposed: two-stage prepare / deploy approval

> **Not implemented.** This section describes a design, not the current workflow. Today a release
> is approved by dispatching `publish.yml` once with `confirm_production_deploy` checked. That
> single dispatch plus its boolean input is the whole approval step.

The proposal splits the publish workflow into two separate dispatches, so that the person releasing
reads a verified summary *before* any credential is used and before anything is uploaded.

```
Dispatch 1 — "prepare"  (owner, on main, no secrets, no deploy)
  · require the commit to be on main
  · require the five CI checks green for that exact commit
  · build + package (manifest with per-file SHA-256)
  · compute the risk class against the signed deployed baseline
  · compute the migration diff and open or close the gate
  · print RELEASE_DIGEST (SHA-256 of release.tar.gz) and keep the artifact
        │
        ▼  owner reads the run summary and decides
Dispatch 2 — "deploy"  (owner, on main)
  · inputs: confirm_production_deploy = true
            release_digest          = <copied from dispatch 1>
            migration_preapproved   = true only if the gate demands it
  · download the artifact from dispatch 1 and recompute its SHA-256;
    a mismatch fails the run before any upload
  · re-verify the five CI checks for that exact commit
  · upload release.tar.gz then manifest.json, as today
```

Why two dispatches rather than one:

* the digest binds the bytes that were reviewed to the bytes that are shipped, without relying on
  a rebuild being reproducible;
* the prepare stage needs no credentials at all, so a mistake there cannot reach the host;
* the deploy stage cannot be started from a half-read summary, because the digest is only known
  after prepare has run.

What it does **not** buy: a second person. Both dispatches are made by the same account (see
section 8).

## 4. Secret-management boundaries

| Material | Where it lives | Boundary |
| --- | --- | --- |
| `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`, `FTP_PORT` | repository secrets | transport only: the account is chrooted to `xdars-deploy` and cannot write the application root, `.env`, or the agent |
| `STATE_SIGNING_PUBLIC_KEY`, `FTP_TLS_HOST` | repository **variables** (public material) | the matching private key stays on the host, outside the chroot |
| Production application secrets (`DATABASE_URL`, national-code keys, backup key, `APP_ORIGIN`, …) | the host's `.env` only | never in Git, never in GitHub Actions; the agent refuses any archive member named `.env` |
| Test-only national-code keys in CI | literal values in `.github/workflows/ci.yml` | deliberately fake and public; scoped to the backend job only; never used by a deployment |
| Test database | a service container inside the CI job | ephemeral |

Two structural facts keep pull-request work away from production material:

* no workflow that runs on `pull_request` references any secret — the three workflows that do
  (`publish.yml`, `staging-dry-run.yml`, `blitz-cloud.yml`) are `workflow_dispatch`-only;
* a `workflow_dispatch` run uses the workflow file from the selected ref, and the publish job
  additionally requires `refs/heads/main`.

On GitHub Free, repository secrets **cannot** be scoped to a protected ref or to a single job. The
mitigations are the ones above plus the fact that this repository has a single collaborator, so no
third party can push a branch or dispatch a workflow. Any new collaborator widens that exposure
immediately: rotate the FTPS credential and review this section when access changes.

## 5. Migration authorization and backup requirements

### 5.1 The automated gate (implemented)

The publish workflow compares the migration files between the **signed deployed baseline** and the
commit being released — `backend/src/database/migrations` and
`backend/dist/database/migrations`. It is a diff, not a count: a package that carries every
migration is only a change when the files themselves changed since the deployed commit.

The decision is made in one place, `tools/verify-deployed-state.mjs --gate`:

* no authenticated baseline, a baseline that is not an ancestor of the release, or a `git diff`
  that cannot be computed ⇒ the change set is unknown ⇒ **High Risk and the gate stays closed**;
* migration files changed ⇒ `migration_preapproved` must be `true`, otherwise the run is refused;
* no migration change and an authenticated baseline ⇒ the gate may pass without the attestation.

A failing `git diff` is never read as "no migration changed".

### 5.2 The host-side sequence (manual, mandatory)

The workflow **never** runs a migration. `deploy/start.sh` never migrates at startup, and
`compose.production.yaml` has no migration step. Applying migrations is a separate, deliberate
operator action on the host:

1. take a backup and confirm it opens;
2. run the pre-flight checks;
3. `deploy/cpanel/migrate.sh --yes` with a direct (non-pooled) `DATABASE_URL` exported.

`migrate.sh` refuses without `--yes` and refuses without `DATABASE_URL`. The steps and the SQL are
in [MIGRATION.md](MIGRATION.md) (§1.3 pre-flight, §1.4 production runbook); backup and restore are
in [BACKUP-RECOVERY.md](BACKUP-RECOVERY.md).

**Implemented on `main`:** the runner requires `CMEC_MIGRATE_CONFIRM` for a non-temporary database.
`deploy/cpanel/migrate.sh --yes` sets and exports this variable after the operator explicitly
confirms, so the runner independently enforces the confirmation.

## 6. Rollback

* **Automatic.** If the health check after a release fails, the agent restores the files it
  replaced byte for byte, removes the ones the attempt added, restores the previous
  `.release-manifest.json` and `.deployed-sha`, restarts again, and reports `rolled_back` with the
  reason. Every rollback step is attempted even when an earlier one fails.
* **Manual.** Dispatch `publish.yml` again for the previous `main` commit. The agent applies it
  exactly like any other release — it is on `main` and has its own successful CI run. Publishing
  the same commit twice is a no-op, not a second copy.

There is no `current` symlink: the application root is a real directory and each release is a set
of files replaced in place, recorded in `.release-manifest.json`.

**Database caveat.** Migrations are forward-only. Rolling the code back across a migration is only
safe when that migration was written expand/contract (old code still works with the new schema).
Otherwise recovery is a restore from the verified backup, per [MIGRATION.md](MIGRATION.md) and
[BACKUP-RECOVERY.md](BACKUP-RECOVERY.md) — not a file rollback. Decide this **before** releasing a
commit that changes migration files.

See also [APPROVED-PUBLISHING.md](APPROVED-PUBLISHING.md) § *Rolling back* and
[FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md) § *Applying, verifying, rolling back*.

## 7. GitHub Free limitations and residual risks

| Limitation | Consequence today | What compensates |
| --- | --- | --- |
| No branch protection rules and no rulesets on a private repository on this plan | a merge cannot be technically blocked; a red check does not stop the merge button | the release gate refuses a commit without a green CI run, so an ungated merge still cannot ship |
| No environment protection rules (required reviewers) | the publish job starts as soon as it is dispatched; there is no approval pause | the dispatch itself is owner-only, and the two-stage design in section 3 would add a review step |
| Repository secrets cannot be scoped to a ref | a workflow on any branch could read them | no pull-request workflow uses a secret; dispatch-only workflows; single collaborator |
| No audit-grade bypass prevention | an administrator can change any of this without a second approval | the run history and the agent's signed state record what actually shipped |
| Actions minutes are limited on Free | long or repeated release runs consume quota | one release is a single build plus upload; the dry run is optional |
| The agent runs on a five-minute cron | a release can take up to five minutes to apply after upload | the workflow waits and reports; re-running is a safe `noop` |
| One collaborator | the owner is the bus factor for releases and for the host | documented runbook and offline credentials |

## 8. Owner confirmation is not independent second-person approval

On this plan, with one collaborator, every confirmation in this document is **the same person
acting deliberately, twice**:

* `confirm_production_deploy` and `migration_preapproved` are checkboxes filled in by the owner;
* the two dispatches proposed in section 3 would also both be made by the owner;
* `--yes` on `migrate.sh` is typed by the owner.

That is a real control against accidents and against a half-read summary. It is **not** a control
against a compromised or mistaken owner account, and it is not a review by a second person.

Independent approval would require one of:

* a **second collaborator** who reviews and approves releases — available on the Free plan, and the
  only zero-cost option;
* a paid plan, to use **environment required reviewers** (an approval pause before the job reads a
  secret) and **rulesets with Code Owner review** (a merge that needs someone else's approval).

None of these is configured today, and this document does not claim otherwise.

## 9. What is not implemented

* The two-stage prepare/deploy approval in section 3.
* Any merge-time enforcement: branch protection, required status checks, required Code Owner
  review, rulesets.
* Any deployment approval pause in GitHub: the `production` environment does not exist for this
  repository.
* A visibility guard that would notice a commit reaching `main` without a green CI run and open an
  issue about it. Such a guard would be **report-only**: on this plan it cannot block a merge.

The runner-side migration confirmation is already implemented on `main` as described in section 5.2.
The remaining items above are proposals or unavailable GitHub enforcement features; none is silently
claimed to be active.
