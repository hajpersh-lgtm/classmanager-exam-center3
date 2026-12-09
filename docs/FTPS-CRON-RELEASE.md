# FTPS + cron release path (host setup)

This is the one-time setup that lets the approved publish workflow reach production on a host
**without SSH**. Read [APPROVED-PUBLISHING.md](APPROVED-PUBLISHING.md) first for the operator flow.

## Why the split exists

| Path | Who can write it | What happens there |
| --- | --- | --- |
| `/home/xdars/xdars-deploy` | the FTP account (chrooted) and the cPanel user | GitHub Actions uploads a release here; the agent writes its read-only `deployed.json` mirror here |
| `/home/xdars/xdars-deploy-agent` | the cPanel user only — **outside the FTP chroot** | the agent program, its state, reports, work area and lock |
| `/home/xdars/xdars` | the cPanel user only (the application root) | the agent applies the release here |

FTP is chrooted to the staging directory, so it can never reach the application root **or the agent
that runs as the cPanel user**. A cron job, however, runs as the same Linux user that owns all three
directories, which is exactly the permission the FTP account lacks. That is the whole architecture:
**Actions uploads, cron applies, FTP never sees the program that applies it.**

It does not need SSH, a second FTP account, a `current` symlink, a changed document root, or a
changed application root.

## Agent layout

Everything the agent owns lives in one directory, separated by purpose:

```
/home/xdars/xdars-deploy-agent/
├── apply-release.mjs     the program (installed by hand, chmod 700)
├── state.json            the deployed commit — authoritative, never read over FTP
├── reports/              one JSON report per run, kept for audit
├── work/                 extraction and backup scratch, removed after every run
├── lock                  present only while a run is in progress
└── agent.log             the cron redirect
```

`/home/xdars/xdars-deploy/deployed.json` is a **mirror** the agent writes for the workflow to read
back over FTP (the workflow cannot read `state.json`, which is outside the chroot). The agent never
reads the mirror, so nothing written there can change what gets applied; a missing or wrong mirror
only makes the next release look High Risk.

The agent enforces this split itself. `agentContainmentProblem()` compares the real paths and the
process refuses to start (exit code 2) when:

- the program file is inside the staging root,
- `CMEC_AGENT_ROOT` is inside the staging root, or
- the staging root is inside the agent root.

## One-time setup in cPanel

1. **Confirm the staging directory** exists and is the FTP account's root:
   `File Manager → /home/xdars/xdars-deploy`. If the FTP account's root is a different directory,
   every path below changes with it — the workflow writes to `incoming/<commit>/` relative to that
   root, and the agent reads `CMEC_STAGING_ROOT` (default `/home/xdars/xdars-deploy`).

2. **Install the agent outside the FTP chroot** (once, and again only when the release format
   changes):
   - In File Manager create `/home/xdars/xdars-deploy-agent/` — a **sibling** of the FTP root, not
     a subdirectory of it.
   - Upload `deploy/cpanel/agent/apply-release.mjs` from this repository into it.
   - Set its permissions to `700`.
   - Confirm the FTP account cannot see it: logging in over FTP must list only the staging root,
     never `xdars-deploy-agent`.

   The agent is deliberately *not* downloaded by the workflow: an FTP account that could rewrite the
   program that runs as the user would defeat the point of validating the package. Keep it out of
   `incoming/`, and never place it inside the FTP root.

3. **Find the Node.js binary** of the application's virtualenv:
   ```sh
   ls /home/xdars/nodevenv
   ```
   The path is `/home/xdars/nodevenv/<app>/24/bin/node`; `<app>` is the name shown in
   **Setup Node.js App**. If your host uses CloudLinux's alternative Node builds instead, use
   `/opt/alt/alt-nodejs24/root/usr/bin/node`.

4. **Create the cron job** in **Cron Jobs → Add New Cron Job**:

   | Field | Value |
   | --- | --- |
   | Common settings | `Every 5 minutes` (`*/5 * * * *`) |
   | Command | `/home/xdars/nodevenv/xdars/24/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs >> /home/xdars/xdars-deploy-agent/agent.log 2>&1` |

   The redirect keeps a log next to the agent; without it cPanel mails the output to the account.

5. **Smoke-test it** before the first real publish. With a release already sitting in
   `incoming/<commit>/`, run the command once by hand from **Terminal** (or wait for the next cron
   tick) with `--dry-run` appended:

   ```
   /home/xdars/nodevenv/xdars/24/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs --dry-run
   ```

   A dry run validates the manifest, the checksums and every archive member, then writes
   `report.json` with `"result": "dry_run"` **without touching the application root**. A `dry_run`
   report is never a publish and never a success: the workflow only accepts `applied` or `noop`, and
   the next real run still applies the release (a dry-run report does not mark it done).

6. **Take one backup** of the application root before the first publish (cPanel → Backup, or
   File Manager → Compress and download). The agent backs up every file it replaces, but the first
   release starts from a tree the agent has never seen.

## What a release contains

Only the runtime tree, never the repository:

```
public/                     the built page
backend/dist/               the compiled API
backend/node_modules/       production dependencies only
backend/package.json
src/core/                   the shared grading engine, read at runtime
deploy/csp.js               the CSP resolver, read at runtime
deploy/cpanel/server.js     the Passenger startup file
```

Everything else — sources, tests, docs, the build-only root `node_modules` — stays in the
repository. `.env`, `tmp/`, uploads and any other host file are outside the release paths and are
never written or deleted.

## What the agent refuses

The agent writes a `report.json` and changes nothing when:

- the manifest format is newer than the agent understands (update the agent by hand),
- the commit is not a full 40-character SHA, or does not match its directory,
- the archive checksum or size does not match the manifest,
- the archive holds a symbolic link, a special file, an absolute path, a `..` segment, a path
  outside the release paths, or a `.env`,
- the extracted tree does not match the manifest file-for-file (an unlisted extra file is enough),
- the application root does not look like Xdars (`deploy/cpanel/server.js` missing).

### Symbolic links

Before a backup, a write, a rename or a delete, the agent walks **every component** of the target
path from the application root down to the file. A symbolic link anywhere on that walk — a parent
directory, an intermediate directory, or the target itself — aborts the operation instead of
following it, so a release can never be written through a link that points outside
`/home/xdars/xdars`. Missing directories are created one level at a time, and each one is re-checked
right after it is created.

It also holds a lock so two cron runs can never apply a release at the same time. A lock older than
30 minutes is treated as a crashed run and replaced.

## Applying, verifying, rolling back

1. Back up every file the release will replace or remove (the union of the previous manifest and
   the new one) into `work/<commit>-<run>/backup/`, and keep the previous `.release-manifest.json`
   and `.deployed-sha` byte for byte.
2. Write each file through a temporary name and `rename()` it over the target, so no file is ever
   half-written.
3. Remove files that the previous release manifest listed and the new one does not.
4. Write `.release-manifest.json` and `.deployed-sha` (both atomically), then touch
   `tmp/restart.txt`.
5. Poll `https://exam.xdars.ir/api/v1/health/ready` and `/api/v1/health`. The API reports the
   commit it was started from in `deployedCommit`; the agent requires that value to equal the
   release commit, which is what proves the restarted process is running the new code and not the
   old one.
6. On failure: restore the backup, delete the files the attempt added, put the previous
   `.release-manifest.json` and `.deployed-sha` back exactly as they were, touch `tmp/restart.txt`
   again, and record `rolled_back` with the reason. Every rollback step is attempted even when an
   earlier one fails, and any step that could not be completed is listed in `rollbackErrors`.
7. On success: delete the archive (the manifest and report stay for audit) and update
   `state.json` and the `deployed.json` mirror.

`state.json` is authoritative and lives outside the FTP root. It looks like:

```json
{ "deployedSha": "<40 hex>", "deployedAt": "…", "lastResult": "applied", "lastCommit": "<40 hex>", "lastWorkflowRun": "<run id>/<attempt>" }
```

## Report matching

A release directory is only finished when its `report.json` is terminal (`applied`, `noop`,
`rejected`, `rolled_back`, `failed`, `superseded`) **and** belongs to the same manifest run: the same
commit and the same `workflowRun` (`<run id>/<attempt>`). A `dry_run` report, a report from an
earlier workflow attempt, or a report for another commit is stale, so the release is processed
again. That is what makes a rerun after a failure or a timeout predictable: the workflow deletes
`report.json` before it uploads, and the agent re-validates the package.

## Diagnostics

| File | Contents |
| --- | --- |
| `incoming/<commit>/report.json` | the result the workflow reads back: `applied`, `noop`, `rejected`, `rolled_back`, `failed`, `superseded`, `dry_run` |
| `xdars-deploy-agent/reports/<timestamp>-<commit>.json` | the same report, kept after the staging directory is cleaned |
| `xdars-deploy-agent/state.json` | the deployed commit and the last result |
| `xdars-deploy-agent/agent.log` | one JSON line per run that did something, plus errors |
| `xdars-deploy-agent/lock` | present only while a run is in progress |
| `deployed.json` | the mirror the workflow reads for the deployed baseline |

Each report carries the commit, the workflow run, the time, the number of files
applied/removed/restored, the health probe result, and the previous commit when a rollback happened.

Housekeeping: an applied release leaves only its `manifest.json` and `report.json` (a few KB) in
`incoming/<commit>/`; the archive is deleted. Delete old `incoming/<commit>/` directories from File
Manager whenever convenient — they are never re-read once a report exists.

## Environment overrides

Set these in the cron command only if the host differs from the defaults:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMEC_APP_ROOT` | `/home/xdars/xdars` | the application root |
| `CMEC_STAGING_ROOT` | `/home/xdars/xdars-deploy` | the FTP root the workflow uploads to |
| `CMEC_AGENT_ROOT` | `/home/xdars/xdars-deploy-agent` | the agent directory — must stay outside the FTP root |
| `CMEC_HEALTH_BASE_URL` | `https://exam.xdars.ir/api/v1` | where the health probe goes |
| `CMEC_HEALTH_TIMEOUT_MS` | `90000` | how long to wait for readiness after a restart |
| `CMEC_HEALTH_INTERVAL_MS` | `3000` | poll interval |
| `CMEC_RESTART_FILE` | `<app root>/tmp/restart.txt` | Passenger restart trigger |
| `CMEC_LOCK_STALE_MS` | `1800000` | a lock older than this is considered crashed |
| `CMEC_TAR_BIN` | `tar` | the tar binary |

## Honest limits

1. **Files are replaced in place.** There is no symlink switch, because the application root is a
   real directory that must not change. Each file is swapped atomically, and Passenger keeps
   serving the old process until `tmp/restart.txt` is touched, so the only window is between the
   first file write and the restart — a few hundred milliseconds. Requests served in that window
   may mix a new asset with the old API; the health check runs after the restart, not before.
2. **The first release cannot remove pre-agent leftovers.** The agent only removes files recorded
   in its own previous manifest, so files from the manual era stay until a later release replaces
   them or the operator removes them. Nothing breaks: they are simply not part of the runtime tree.
3. **Latency is cron-bound.** With a five-minute schedule a publish completes within about five
   minutes of the upload; the workflow waits up to 15 minutes and otherwise reports the release as
   queued rather than applied.
4. **The commit probe needs the release that ships it.** The first release after this change is the
   first one whose API reports `deployedCommit`. If the probe is missing from the release being
   applied, the agent falls back to readiness only and says so in the report.
5. **The agent is installed by hand.** It does not update itself; when `MANIFEST_FORMAT` changes,
   replace `apply-release.mjs` in `/home/xdars/xdars-deploy-agent/` through File Manager first.
6. **The health probe leaves the host.** It uses the public URL, so the host must be able to reach
   its own domain. If outbound HTTPS is blocked, set `CMEC_HEALTH_BASE_URL` to a URL that resolves
   locally and serves the same application.
7. **The FTP certificate must verify.** The workflow verifies the certificate and the hostname. If
   TNTcloud's certificate is issued for the server's own name, set the repository variable
   `FTP_TLS_HOST` to that name; verification is never disabled.
8. **`deployed.json` is writable over FTP.** It only feeds the workflow's risk report; the agent
   never reads it, so it cannot change what is applied. A wrong value can only make a release look
   less risky than it is, which is why an absent or unparsable baseline is always treated as High
   Risk and why the workflow also requires the baseline to be an ancestor of the published commit.

## Readiness checklist before the first publish

- [ ] `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`, `FTP_PORT` secrets set.
- [ ] `/home/xdars/xdars-deploy-agent/apply-release.mjs` uploaded, `chmod 700`, and **not** visible
      over FTP.
- [ ] Cron job created and its command runs `--dry-run` without error.
- [ ] `ls /home/xdars/nodevenv` confirms the Node.js binary path in the cron command.
- [ ] A backup of `/home/xdars/xdars` exists.
- [ ] No migration file changed since the deployed commit, or the backup-and-apply-migration step is
      done and `migration_preapproved` is checked.
