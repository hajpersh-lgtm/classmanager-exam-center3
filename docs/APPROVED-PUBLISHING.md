# Approved production publishing

The production workflow is deliberately **manual**. A merge to `main` never deploys by itself.

The host has **no SSH**. GitHub Actions can only reach the FTP account, and that account is
chrooted to `/home/xdars/xdars-deploy`, so the workflow never writes to the application root
`/home/xdars/xdars`. A release therefore travels in two halves: the workflow builds and uploads
it, and a cron agent on the host validates and applies it.

## How a release travels

1. **Build (GitHub Actions, ubuntu runner).** `deploy/cpanel/build.sh` produces the runtime tree
   (`public/`, `backend/dist/`, production `backend/node_modules/`, `src/core/`, `deploy/csp.js`,
   `deploy/cpanel/server.js`).
2. **Package.** `tools/package-cpanel-release.mjs` writes `release.tar.gz` and a `manifest.json`
   that lists every file with its SHA-256 and size.
3. **Upload over explicit FTPS.** `release.tar.gz` first, `manifest.json` **last**, into
   `incoming/<commit>/`. A directory without a manifest is never processed.
4. **Apply on the host.** The cron agent (`deploy/cpanel/agent/apply-release.mjs`, installed at
   `/home/xdars/xdars-deploy-agent/apply-release.mjs` — **outside** the FTP chroot) validates the
   manifest and the archive, backs up the files it is about to replace, copies the release in,
   writes `.deployed-sha`, touches `tmp/restart.txt`, and waits for the health check.
5. **Verify.** The workflow reads `incoming/<commit>/report.json` back over the same FTP account and
   accepts only `applied` or `noop`. The report must name this exact commit **and** this exact
   workflow run (`<run id>/<attempt>`); a report from an earlier attempt, from another commit or
   from a dry run is stale and is ignored. `dry_run` means "the package was validated and nothing
   was published", and it fails the run.

## Operator flow

1. Merge a change to `main`; the normal CI workflow must pass for that exact commit.
2. Open **Actions → Approved production publish → Run workflow** on branch `main`.
3. Check `confirm_production_deploy` only when you intend to publish that exact commit.
4. Check `migration_preapproved` only if this release **changes migration files** since the
   deployed commit (or if no deployed baseline is known) and you have already made and verified a
   production backup and applied them by hand. The gate diffs the migration files between the
   deployed commit and the new one; it does not count every migration the package carries. If that
   `git diff` cannot be computed, the change set is unknown: the gate stays closed exactly as it
   does for an unknown baseline, and the run says so.
5. Read the risk summary in the run summary. The baseline it diffs against is the commit the host
   agent **signed**, verified with the `STATE_SIGNING_PUBLIC_KEY` repository variable and matched to
   the newest publish run in which the publish **job** really ran and succeeded — a run whose job
   was skipped (not on `main`, or dispatched without the confirmation) or whose job outcome GitHub
   could not confirm proves nothing and is never used as the anchor. If that state is missing,
   unsigned, edited, replayed or inconsistent, the workflow says why and treats the release as high
   risk.
6. Wait for the run. A green run means the agent applied the release **and** the health check
   passed. A red run says why: `rejected` (the package was refused), `rolled_back` (health failed
   and the previous files were restored), `failed`, or a `dry_run` report (validated only, nothing
   published).
7. If the run ends before the agent has reported (cron runs every five minutes), the release is
   still queued in the staging directory; the next agent run applies it and writes the report.
   Running the workflow again for the same commit is safe and predictable: it removes the stale
   report before uploading, and the agent re-validates the package and answers `noop` when that
   exact commit is already live and healthy.

## Owner-only manual approval (GitHub Free compatible)

This private repository does not have paid GitHub deployment protection. Production
publishing therefore uses an explicit, owner-only manual gate in `publish.yml`:

- The publish job runs only for `workflow_dispatch` on `main`.
- The job-level condition checks both the `confirm_production_deploy` checkbox and
  `github.actor == 'hajpersh-lgtm'` before any build, FTPS secret access or upload.
- The run is tied to the exact immutable `github.sha` selected when the owner starts it.
  The workflow independently requires a successful CI run for that exact commit.
- `migration_preapproved` remains a separate operator attestation. It must only be
  checked after the production database has been backed up and any required migrations
  have been reviewed and applied manually.
- Workflow concurrency prevents overlapping production publishes.

No GitHub Environment, paid plan, public repository, or automatic deployment is required.
The deployment-state signature, replay protection, High Risk migration gate, FTPS
certificate verification, host-agent report matching, health check and rollback remain
unchanged.

**Important trust boundary:** this is a single-owner approval, not an independent
second-person review. Because GitHub Free cannot enforce branch protection on this
private repository, keep repository write access limited to `hajpersh-lgtm`. A person
with write access who can merge workflow changes could otherwise alter the in-repository
gate. CODEOWNERS files alone are advisory unless GitHub enforces their reviews.

### Operator flow

1. Confirm the intended commit is on `main` and its CI run has succeeded.
2. Open **Actions → Approved production publish → Run workflow** and select `main`.
3. Check `confirm_production_deploy` only when you intend to publish that exact commit.
4. Check `migration_preapproved` only after a verified production backup and manual
   migration review/application, when migrations changed or no authenticated baseline exists.
5. Read the risk summary. An unknown, unsigned, replayed or inconsistent host baseline
   remains High Risk; the workflow never invents a baseline or runs migrations.
6. A successful run requires the host agent to apply the exact commit and return a matching
   report with a passing health check. `dry_run` is never accepted as publication.

## GitHub Actions secrets

Add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `FTP_SERVER` | `ftp.xdars.ir` |
| `FTP_USERNAME` | the cPanel FTP account that is chrooted to `xdars-deploy` |
| `FTP_PASSWORD` | that account's password |
| `FTP_PORT` | `21` |

Repository **variables** (not secrets):

| Variable | Meaning |
| --- | --- |
| `STATE_SIGNING_PUBLIC_KEY` | the Ed25519 **public** key the host agent signs its deployment state with. The workflow verifies the baseline it reads back over FTP with this key and refuses any state it does not authenticate. Required for a release to be treated as low risk; without it every release is High Risk. The matching private key stays on the host, outside the FTP chroot — see [FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md). |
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

- A release must be from `main` and have a successful CI run for the exact commit.
- The operator must run the workflow by hand and check the production confirmation.
- Migrations are detected by diffing the migration files between the deployed commit and the new
  one. An unknown baseline counts as High Risk, and so does a migration diff that fails to run: a
  broken comparison is never read as "no migration changed". This workflow never applies migrations;
  the separate backup and migration runbook stays mandatory.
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

- **Automatic.** A failed health check rolls the files back and reports `rolled_back`.
- **Manual.** Run the workflow again with the previous commit. The agent applies that commit
  exactly like any other release (it is on `main`, so it has a successful CI run).

There is no `current` symlink to switch: the application root is a real directory, and every
release is a set of files replaced in place, recorded in `.release-manifest.json` so the next
release knows what it owns.
