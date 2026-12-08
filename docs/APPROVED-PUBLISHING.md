# Approved production publishing

The production workflow is deliberately **manual**. A merge to `main` never deploys by itself.

## Operator flow

1. Merge a change to `main`; the normal CI workflow must pass for that exact commit.
2. Open **Actions → Approved production publish → Run workflow** on branch `main`.
3. Check `confirm_production_deploy` only when you intend to publish that exact commit.
4. Check `migration_preapproved` only if this release contains migration files and you have already made and verified a production backup and manually applied the required migrations.
5. The workflow compares the release with the currently deployed commit, reports its risk class, builds a clean release on the host, atomically switches the `current` symlink, restarts Passenger, and checks `/api/v1/health/ready`.
6. If readiness does not return successfully within 60 seconds, the previous symlink is restored and Passenger is restarted again.

The workflow never runs database migrations, changes DNS, touches ClassManager, or deploys on a push/merge. It retains prior release directories for manual recovery.

## One-time cPanel preparation

The current cPanel application must keep its application root and startup file unchanged:

- Application root: `/home/xdars/xdars`
- Startup file after the one-time switch: `current/deploy/cpanel/server.js`
- Node.js: 24

Create the release pointer once from cPanel Terminal, after confirming the path:

```sh
cd /home/xdars/xdars
ln -s /home/xdars/xdars /home/xdars/xdars/current
```

Then, in **Setup Node.js App → exam.xdars.ir**, change the startup file to `current/deploy/cpanel/server.js` and change only these two environment variables:

- `CMEC_REPO_ROOT=/home/xdars/xdars/current`
- `CMEC_STATIC_ROOT=/home/xdars/xdars/current/public`

Do not change `DATABASE_URL`, encryption keys, app root, startup file, domain, or any other application. Restart the Exam Center app and verify:

`https://exam.xdars.ir/api/v1/health/ready`

The initial `current` symlink points to the existing application root, so this one-time switch does not change the served files. Future publishes point it to an immutable directory under `releases/<commit-sha>`.

## GitHub Actions secrets

Add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `CPANEL_SSH_HOST` | TNTcloud server SSH hostname |
| `CPANEL_SSH_PORT` | SSH port (usually `22`) |
| `CPANEL_SSH_USER` | cPanel account username |
| `CPANEL_SSH_PRIVATE_KEY` | Dedicated private SSH key whose public key is in this cPanel account's `~/.ssh/authorized_keys` |
| `CPANEL_SSH_KNOWN_HOSTS` | Verified `known_hosts` line(s) for the server; verify the fingerprint with TNTcloud before trusting it |
| `CPANEL_APP_HOME` | `/home/xdars/xdars` |

Use a dedicated deploy key, not a personal key. Never put credentials in the repository or chat. The workflow refuses to connect unless host-key verification is pinned.

## Safety boundaries

- A release must be from `main` and have a successful CI run for the exact commit.
- The user must explicitly run the publishing workflow and check the production confirmation.
- Migration files are detected. This workflow never applies them; the separate backup and migration runbook remains mandatory.
- The build runs in a new release directory, not in the live directory.
- The active release changes through an atomic symlink rename.
- A failed health check rolls back to the previous release.
- The workflow does not modify production database contents or environment secrets.
