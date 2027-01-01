# Approved production publishing

The production workflow is deliberately **manual**. A merge to `main` never deploys by itself.

The host has **no SSH**. GitHub Actions can only reach the FTP account, and that account is
chrooted to `/home/xdars/xdars-deploy`, so the workflow never writes to the application root
`/home/xdars/xdars`. A release therefore travels in two halves: the workflow builds and uploads
it, and a cron agent on the host validates and applies it.

## Pre-flight key check

`STATE_SIGNING_PUBLIC_KEY` is the workflow's only way to authenticate the host: it decides the
migration baseline before the upload, and it is the only thing that can prove a publish
afterwards. A wrong or missing key used to be discovered at the *end* of a run — the package had
already been uploaded and applied, and the final proof step then failed. Before anything is
built, uploaded or applied — inside the step that reads the deployed baseline, before the build —
the workflow therefore runs a **pre-flight** check
(`tools/verify-deployed-state.mjs`, refusal = exit 2) that:

- requires the `STATE_SIGNING_PUBLIC_KEY` repository variable to be present, to be a real PEM
  **public** key, and to be an **Ed25519** key;
- reads `deployed.json` back over FTPS and, when the host already has a signed state document,
  requires its Ed25519 signature to verify with exactly that key — a state the key cannot
  authenticate means the wrong key is configured (or the state was not written by the agent), and
  the run stops before a single byte is uploaded;
- prints only pass/fail and a reason, never the key itself.

No input can skip these checks: `migration_preapproved` attests that migrations were applied
through the approved migration artifact, and the preflight step does not read it at all. The
**only** bootstrap is the genuine first release, when the host has no signed state yet: the
preflight passes with a "no signed state yet" note, the deployed baseline is still unknown, and
the migration gate still requires both the operator's attestation and the host's signed migration
report before the release may proceed.

For a release that changes migrations, the attestation alone is no longer enough: the workflow
reads `<staging>/migrations/migration-report.json`, requires its Ed25519 signature to verify with
`STATE_SIGNING_PUBLIC_KEY`, and requires it to name this commit, the `migration_artifact_digest`
this dispatch approved, and `xdars_exam` as the database it ran against. See
[MIGRATION-ARTIFACT.md](MIGRATION-ARTIFACT.md).

## How a release travels

1. **Build (GitHub Actions, ubuntu runner).** `deploy/cpanel/build.sh` produces the runtime tree
   (`public/`, `backend/dist/`, production `backend/node_modules/`, `src/core/`, `deploy/csp.js`,
   `deploy/cpanel/server.js`).
2. **Package and sign.** `tools/package-cpanel-release.mjs` writes `release.tar.gz` and a
   `manifest.json` (format 2) that lists every file with its SHA-256 and size, states the
   `production` channel, and carries an Ed25519 provenance block signed with
   `RELEASE_PROVENANCE_KEY`. That block names this workflow, this run, this commit, the owner
   dispatch and the digest of the manifest it signs. The workflow then re-validates the finished
   package with the agent's own `validateManifest` before anything is uploaded.
3. **Upload over explicit FTPS.** `release.tar.gz` first, `manifest.json` **last**, into
   `incoming/<commit>/`. A directory without a manifest is never processed.
4. **Apply on the host.** The cron agent (`deploy/cpanel/agent/apply-release.mjs`, installed at
   `/home/xdars/xdars-deploy-agent/apply-release.mjs` — **outside** the FTP chroot) first verifies
   the provenance signature against `release-signing.pub`. The host runs this build — agent `2.1.0`,
   manifest format 2, reported passing preflight — and its cron is **enabled** (`*/5 * * * *`), so a
   package the workflow uploads is applied on the next tick, within about five minutes. A normal
   release therefore needs **no manual agent run and no FTP upload by the operator**: dispatch the
   workflow and wait for its report. Which key is installed, and whether
   `RELEASE_PROVENANCE_KEY` holds its private half, is not recorded in this repository (see
   [FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md), *The host's recorded state*). A package with no provenance, from the
   staging channel, from another workflow, run or actor, signed by another key, with a tampered body
   or signature, or in the old format 1 is refused before its archive is read. Only then does it
   validate the manifest and the archive, back up the files it is about to replace, copy the release
   in, write `.deployed-sha`, touch `tmp/restart.txt`, and wait for the health check.
5. **Verify.** The workflow reads `incoming/<commit>/report.json` back over the same FTP account and
   accepts only `applied` or `noop`. The report must name this exact commit **and** this exact
   workflow run (`<run id>/<attempt>`); a report from an earlier attempt, from another commit or
   from a dry run is stale and is ignored. `dry_run` means "the package was validated and nothing
   was published", and it fails the run.

## Operator flow

1. Merge the reviewed release to `main`; the normal CI workflow must pass for that exact commit.
2. Open **Actions → Approved production publish → Run workflow** and select `main` as the ref.
3. Enter the full 40-character SHA shown for the selected `main` commit in `expected_commit_sha`.
   The workflow rejects a different SHA, a non-`main` ref, or a dispatch/rerun not initiated by the
   repository owner. Check `confirm_production_deploy` only when you intend to publish that exact
   commit. That manual dispatch is the approval gate; no GitHub Environment or paid reviewer
   feature is used.
4. Check `migration_preapproved` only if this release **changes migration files** since the
   deployed commit (or if no deployed baseline is known), and put the artifact's approval digest
   in `migration_artifact_digest`. That digest comes from the **Approved migration artifact** run
   you dispatched for this commit; the migration itself is applied on the host by that artifact's
   runner, after a verified backup (`docs/MIGRATION-ARTIFACT.md` §5). The gate diffs the migration
   files between the deployed commit and the new one; it does not count every migration the
   package carries. If that `git diff` cannot be computed, the change set is unknown: the gate
   stays closed exactly as it does for an unknown baseline, and the run says so. Without a signed
   host report for this commit and this digest, the gate refuses the release.
5. Read the risk summary in the run summary. The baseline it diffs against is the commit the host
   agent **signed**, verified with the `STATE_SIGNING_PUBLIC_KEY` repository variable and matched to
   the newest confirmed publish attempt. A green publish job counts normally. A failed or cancelled
   attempt counts only when the signed `deployedRun`/`deployedSha` pair names that exact attempt
   and commit, and GitHub confirms the separate owner-validation job plus successful exact-commit
   CI, package validation and FTPS upload steps for that attempt. A skipped, incomplete or merely
   failed attempt is not an anchor. If the signed state is missing, unsigned, edited, replayed or
   inconsistent, the workflow says why and treats the release as high risk. A missing or wrong
   `STATE_SIGNING_PUBLIC_KEY` never gets that far: the pre-flight key check (see above) stops the
   run before anything is built or uploaded, and no attestation can bypass it. If the run stops with
   "the host's deployed state does not authenticate", resolve the key or the host state by hand — do
   not upload over it.
6. Wait for the run. A green run means the agent applied the release **and** the health check
   passed. A red run says why: `rejected` (the package was refused), `rolled_back` (health failed
   and the previous files were restored), `failed`, or a `dry_run` report (validated only, nothing
   published).
7. If the run ends before the agent has reported (cron runs every five minutes), the release is
   still queued in the staging directory; the next agent run applies it and writes the report.
   Running the workflow again for the same commit is safe and predictable: it removes the stale
   report before uploading, and the agent re-validates the package and answers `noop` when that
   exact commit is already live and healthy.

## Independent human approval

The PR risk gate (`tools/classify-risk.mjs`, workflow **PR risk**) classifies a pull request from
its real diff and nothing else. A High Risk verdict is a request for a human decision, not a
malfunction: the job exits `2` on purpose, and exit `1` — the input could not be read — is treated
as High Risk as well.

Some changes are High Risk whatever they contain, because the diff *is* what ships:

| Surface | Rule | Why |
| --- | --- | --- |
| `dist/**` (standalone `Xdars_v*.html`, release `.zip`) | `release-artifact` | the HTML executes in a browser and the ZIP is the distribution container |
| `docs/RELEASE-*-SHA256SUMS` | `release-artifact` | the manifest is what an operator verifies the artifacts against |

Recognising the path only names the reason: it never lowers the class, and no label, environment
variable or PR title can lower it either.

A release-artifact change is merged only after a reviewer has signed it off in writing on the pull
request. The sign-off names the hashes that were verified and confirms:

1. `sha256sum -c docs/RELEASE-3.0.0-SHA256SUMS` matches both artifacts (`tests/release-hashes.test.js`
   asserts the same thing in CI).
2. The ZIP carries `xdars-3.0.0/Xdars_v3.0.0.html` byte for byte (`tests/release-hashes.test.js`),
   carries no other `Xdars_v*.html` or legacy executable, and carries no `.git` directory or
   worktree pointer — a build from a git worktree used to ship `gitdir: /home/...` in the archive.
3. The artifacts were rebuilt from the reviewed source (`node build.mjs`, then
   `node tools/package-release.mjs`) and the pull request names the source commit the build came from.
4. Every other CI job for the head commit is green. A skipped job is not a passing one.

On plans without branch protection the risk job cannot block a merge by itself, so this review is
the control; `.github/CODEOWNERS` records who owns the sensitive paths. Merging is still not
publishing: production needs the owner dispatch below, which recomputes the class from the diff it
is about to ship.

## Owner dispatch approval (no paid environment)

The publish workflow has only the `workflow_dispatch` trigger. Before any deployment
secret is available, a credential-free job requires:
- the selected ref to be exactly `refs/heads/main`;
- both the original actor and any rerun actor to be the repository owner;
- `confirm_production_deploy` to be checked; and
- `expected_commit_sha` to be a full SHA that exactly matches the selected main commit.

The publish job depends on that gate and repeats the actor/ref/confirmation conditions. It then
requires a successful CI run for that same SHA before it reads any FTPS secret. The workflow does
not use GitHub Environments or required-reviewer features. This is an explicit owner authorization,
not a second-person review.

`.github/CODEOWNERS` records ownership of sensitive paths. On plans without branch protection,
those entries do not independently require PR reviews; review and CI remain part of the repository
operator's merge process.

## GitHub Actions secrets

Add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `FTP_SERVER` | `ftp.xdars.ir` |
| `FTP_USERNAME` | the cPanel FTP account that is chrooted to `xdars-deploy` |
| `FTP_PASSWORD` | that account's password |
| `FTP_PORT` | `21` |
| `RELEASE_PROVENANCE_KEY` | the Ed25519 **private** key this workflow signs a release manifest with (the whole PEM, `BEGIN`/`END` lines included). It exists only in the owner-gated publish job; the staging dry run never receives it. The matching public half is installed on the host as `release-signing.pub`, and the agent refuses any package it cannot verify. Without this secret the workflow stops before packaging: an unsigned package would be refused anyway. Generate it as described in [FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md) and delete the local copy. |

Repository **variables** (not secrets):

| Variable | Meaning |
| --- | --- |
| `STATE_SIGNING_PUBLIC_KEY` | the Ed25519 **public** key the host agent signs its deployment state with. The workflow verifies the baseline it reads back over FTP with this key and refuses any state it does not authenticate. Required before anything is uploaded: the pre-flight step refuses the run when the variable is missing, is not a real Ed25519 public key, or cannot authenticate the signed state the host already has — without it the run stops before the build, and `migration_preapproved` cannot bypass that. The matching private key stays on the host, outside the FTP chroot — see [FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md). |
| `FTP_TLS_HOST` | the hostname the FTP certificate is issued for, when it differs from `FTP_SERVER` (shared hosting usually signs the server's own name). Certificate and hostname verification stay on either way. |

The password is passed to `lftp` through the environment, never on the command line, and never
appears in a URL. The SSH secrets (`CPANEL_SSH_*`) are left in place but the publish workflow no
longer reads them.

## One-time host preparation

The cron agent has to exist on the host before the first publish. It is installed at
`/home/xdars/xdars-deploy-agent/apply-release.mjs` — a sibling of the FTP root, **outside** the FTP
chroot, so the FTP account cannot read or rewrite the program that runs as the cPanel user. That is
a one-time manual step in cPanel (File Manager + Cron Jobs) and is described in
[FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md). The same runbook generates the agent's Ed25519 signing
key next to it (mode `600`) and shows how to put its public half in the `STATE_SIGNING_PUBLIC_KEY`
variable. The agent refuses to start if it finds itself inside the FTP root, or if its signing key
is missing, inside the FTP root, group/world readable, or not Ed25519. Nothing else on the host changes: the application root stays `/home/xdars/xdars`, the
startup file stays `deploy/cpanel/server.js`, `.env` is never replaced, and no `current` symlink is
created or touched.

## Safety boundaries

- **The state signing key is validated before anything is uploaded.** `STATE_SIGNING_PUBLIC_KEY`
  must be present, be a real Ed25519 PEM public key, and authenticate the signed state the host
  already mirrors — checked by a pre-flight that runs inside the baseline-reading step, before the
  build, the upload and any apply, and whose refusal (exit 2) stops the run with a reason.
  `migration_preapproved` cannot bypass it, because the pre-flight runs before the migration gate
  and never reads the attestation. The one bootstrap is the genuine first release, when the host
  has no signed state yet: the pre-flight passes, the baseline stays unknown, and the migration
  gate still requires the operator's explicit attestation.
- A release must be from `main` and have a successful CI run for the exact commit.
- The repository owner must run the workflow by hand on `main`, provide the exact selected commit SHA, and check the production confirmation.
- Migrations are detected by diffing the migration files between the deployed commit and the new
  one. An unknown baseline counts as High Risk, and so does a migration diff that fails to run: a
  broken comparison is never read as "no migration changed". That decision — the SHA shape, the
  baseline object in the checkout (fetched from origin when it is missing), ancestry of the release
  commit and the migration diff — is made by `tools/resolve-migration-baseline.mjs`, so it is
  covered by tests, and a reason that is only whitespace is not a reason. This workflow never applies
  migrations. A migration-bearing release needs the host's signed migration report for this commit
  and the approved artifact digest ([MIGRATION-ARTIFACT.md](MIGRATION-ARTIFACT.md)); the backup and
  migration runbook stays mandatory.
- The deployed baseline is read over FTP, from a file the FTP account can rewrite, so it is only
  used when the agent's Ed25519 signature over it verifies with the trusted public key **and** the
  state names the newest publish run in which the publish **job** itself ran and succeeded, as
  GitHub Actions records it. The workflow and job names are read from
  `.github/workflows/publish.yml`. A run whose job was skipped, failed, never finished, ran on
  another branch, or whose job outcome could not be confirmed is never the anchor — the last of
  those fails closed rather than guessing. A forged, incomplete, replayed,
  stale or unsigned state is "no baseline": the gate stays closed and the release is High Risk. The
  private key lives in `/home/xdars/xdars-deploy-agent/`, outside the FTP chroot, and is never
  written into the staging root.
- The agent only writes the release paths, only removes files that a previous release manifest
  recorded, and refuses any archive member that is a link, an absolute path, a `..` traversal or a
  `.env` file.
- **The workflow announces a release only when the host's signed state proves it.** The agent's
  `report.json` is written into the FTP staging root, so the FTP credential could write a report
  that claims `applied` for a commit the host never took. Matching it to this commit and this run
  narrows that but does not authenticate it, so the report is treated as a claim: the final step
  re-reads `deployed.json` and requires the Ed25519 signature to verify with
  `STATE_SIGNING_PUBLIC_KEY` **and** the state to name this environment, this commit, this
  `run_id`/`run_attempt` and an `applied`/`noop` result. `tools/verify-deployed-state.mjs
  --published` fails closed on every other shape (unsigned, forged, replayed, wrong commit, wrong
  run, dry-run, staging), and a proof that never arrives within its bounded poll fails the run. A
  forged report therefore cannot make the workflow green; it can only make it fail with a message
  pointing at the host's own diagnostic.
- **Every third-party action is pinned to a full commit SHA.** A tag such as `@v4` is mutable, so a
  moved tag could change what runs inside the job that holds the deployment secrets without any
  commit here. `tests/release-trust-chain.test.js` fails if a mutable ref returns.
- Before a backup, a write, a rename or a delete, the agent checks **every** component of the target
  path from the application root down. A symbolic link anywhere on that path stops the operation, so
  nothing can be written through a link out of `/home/xdars/xdars`. New directories are created one
  level at a time and re-checked.
- `.env`, `tmp/`, uploads and every other host file outside the release paths are untouched.
- `tmp/restart.txt` is touched only after the files are in place, so Passenger restarts into the
  finished tree.
- A failed health check restores the previous files, removes the ones the attempt added, puts the
  previous `.release-manifest.json` and `.deployed-sha` back byte for byte, and restarts again.
- One publish at a time (workflow concurrency) and one agent run at a time (a lock on the host).
- Publishing the same commit twice is a no-op, not a second copy.
- The workflow never changes DNS, the document root, the application root, `.env`, the database or
  any other cPanel application.

## Rolling back

- **Automatic (files only).** A failed health check rolls the files back and reports `rolled_back`.
  Nothing in that path touches the database: a migration that ran stays applied, so the previous
  commit is served against the newer schema and the way forward is to apply the pending migration
  and publish again, not to undo it (`docs/MIGRATION.md` §1.4.1).
- **Manual (files only).** The workflow cannot be dispatched for an arbitrary older commit:
  `expected_commit_sha` must equal the head of `main` at dispatch time. A rollback through the
  workflow therefore means reverting `main` to the previous commit first, then publishing that new
  head. After a release that applied a migration, the recorded baseline is the newer commit, which
  is not an ancestor of the reverted head: the release is High Risk and the migration gate refuses
  it until the owner checks `migration_preapproved` — an attestation that the change was reviewed by
  hand, not that the database can go backwards. The schema does not roll back with the files;
  `docs/ROLLBACK.md` states what is supported, and a verified `pg_dump` restore is the supported
  database recovery path.

There is no `current` symlink to switch: the application root is a real directory, and every
release is a set of files replaced in place, recorded in `.release-manifest.json` so the next
release knows what it owns.
