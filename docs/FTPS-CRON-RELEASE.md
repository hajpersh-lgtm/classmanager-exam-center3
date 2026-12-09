# FTPS + cron release path (host setup)

This is the one-time setup that lets the approved publish workflow reach production on a host
**without SSH**. Read [APPROVED-PUBLISHING.md](APPROVED-PUBLISHING.md) first for the operator flow.

## Why the split exists

| Path | Who can write it | What happens there |
| --- | --- | --- |
| `/home/xdars/xdars-deploy` | the FTP account (chrooted) and the cPanel user | GitHub Actions uploads a release here |
| `/home/xdars/xdars` | the cPanel user only (the application root) | the agent applies the release here |

FTP is chrooted to the staging directory, so it can never reach the application root. A cron job,
however, runs as the same Linux user that owns both directories, which is exactly the permission
the FTP account lacks. That is the whole architecture: **Actions uploads, cron applies.**

It does not need SSH, a second FTP account, a `current` symlink, a changed document root, or a
changed application root.

## One-time setup in cPanel

1. **Confirm the staging directory** exists and is the FTP account's root:
   `File Manager → /home/xdars/xdars-deploy`. If the FTP account's root is a different directory,
   every path below changes with it — the workflow writes to `incoming/<commit>/` relative to that
   root, and the agent reads `CMEC_STAGING_ROOT` (default `/home/xdars/xdars-deploy`).

2. **Install the agent** (once, and again only when the release format changes):
   - In File Manager create `/home/xdars/xdars-deploy/agent/`.
   - Upload `deploy/cpanel/agent/apply-release.mjs` from this repository into it.
   - Set its permissions to `700`.

   The agent is deliberately *not* downloaded by the workflow: an FTP account that can rewrite the
   program that runs as the user would defeat the point of validating the package. Keep it out of
   `incoming/`.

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
   | Command | `/home/xdars/nodevenv/xdars/24/bin/node /home/xdars/xdars-deploy/agent/apply-release.mjs >> /home/xdars/xdars-deploy/agent/agent.log 2>&1` |

   The redirect keeps a log next to the agent; without it cPanel mails the output to the account.

5. **Smoke-test it** before the first real publish. With a release already sitting in
   `incoming/<commit>/`, run the command once by hand from **Terminal** (or wait for the next cron
   tick) with `--dry-run` appended:

   ```
   /home/xdars/nodevenv/xdars/24/bin/node /home/xdars/xdars-deploy/agent/apply-release.mjs --dry-run
   ```

   A dry run validates the manifest, the checksums and every archive member, then writes
   `report.json` with `"result": "dry_run"` **without touching the application root**. Delete that
   `report.json` if you want the real run to pick the release up.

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

It also refuses to write through a symbolic link inside the application root, and it holds a lock
so two cron runs can never apply a release at the same time. A lock older than 30 minutes is
treated as a crashed run and replaced.

## Applying, verifying, rolling back

1. Back up every file the release will replace or remove (the union of the previous manifest and
   the new one) into `agent/work/<commit>-<run>/backup/`.
2. Write each file through a temporary name and `rename()` it over the target, so no file is ever
   half-written.
3. Remove files that the previous release manifest listed and the new one does not.
4. Write `.release-manifest.json` and `.deployed-sha` (both atomically), then touch
   `tmp/restart.txt`.
5. Poll `https://exam.xdars.ir/api/v1/health/ready` and `/api/v1/health`. The API reports the
   commit it was started from in `deployedCommit`; the agent requires that value to equal the
   release commit, which is what proves the restarted process is running the new code and not the
   old one.
6. On failure: restore the backup, delete the files the attempt added, restore the previous
   `.deployed-sha`, touch `tmp/restart.txt` again, and record `rolled_back` with the reason.
7. On success: delete the archive (the manifest and report stay for audit) and update
   `agent/state.json`.

`state.json` is what the workflow reads before a release to know the deployed baseline for the
risk diff. It looks like:

```json
{ "deployedSha": "<40 hex>", "deployedAt": "…", "lastResult": "applied", "lastCommit": "<40 hex>" }
```

## Diagnostics

| File | Contents |
| --- | --- |
| `incoming/<commit>/report.json` | the result the workflow reads back: `applied`, `noop`, `rejected`, `rolled_back`, `failed`, `superseded`, `dry_run` |
| `agent/reports/<timestamp>-<commit>.json` | the same report, kept after the staging directory is cleaned |
| `agent/state.json` | the deployed commit and the last result |
| `agent/agent.log` | one JSON line per run that did something, plus errors |
| `agent/lock` | present only while a run is in progress |

Each report carries the commit, the time, the number of files applied/removed/restored, the health
probe result, and the previous commit when a rollback happened.

Housekeeping: an applied release leaves only its `manifest.json` and `report.json` (a few KB) in
`incoming/<commit>/`; the archive is deleted. Delete old `incoming/<commit>/` directories from File
Manager whenever convenient — they are never re-read once a report exists.

## Environment overrides

Set these in the cron command only if the host differs from the defaults:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMEC_APP_ROOT` | `/home/xdars/xdars` | the application root |
| `CMEC_STAGING_ROOT` | `/home/xdars/xdars-deploy` | the FTP root the workflow uploads to |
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
   or the operator removes them. Nothing breaks: they are simply not part of the runtime tree.
3. **Latency is cron-bound.** With a five-minute schedule a publish completes within about five
   minutes of the upload; the workflow waits up to 15 minutes and otherwise reports the release as
   queued rather than applied.
4. **The commit probe needs the release that ships it.** The first release after this change is the
   first one whose API reports `deployedCommit`. If the probe is missing from the release being
   applied, the agent falls back to readiness only and says so in the report.
5. **The agent is installed by hand.** It does not update itself; when `MANIFEST_FORMAT` changes,
   replace `agent/apply-release.mjs` through File Manager first.
6. **The health probe leaves the host.** It uses the public URL, so the host must be able to reach
   its own domain. If outbound HTTPS is blocked, set `CMEC_HEALTH_BASE_URL` to a URL that resolves
   locally and serves the same application.
7. **The FTP certificate must verify.** The workflow verifies the certificate and the hostname. If
   TNTcloud's certificate is issued for the server's own name, set the repository variable
   `FTP_TLS_HOST` to that name; verification is never disabled.

## Readiness checklist before the first publish

- [ ] `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`, `FTP_PORT` secrets set.
- [ ] `/home/xdars/xdars-deploy/agent/apply-release.mjs` uploaded, `chmod 700`.
- [ ] Cron job created and its command runs `--dry-run` without error.
- [ ] `ls /home/xdars/nodevenv` confirms the Node.js binary path in the cron command.
- [ ] A backup of `/home/xdars/xdars` exists.
- [ ] No migration files in the release, or the backup-and-apply-migration step is done and
      `migration_preapproved` is checked.
