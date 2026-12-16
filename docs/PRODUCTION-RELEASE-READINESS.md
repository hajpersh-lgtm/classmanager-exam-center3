# Production release readiness

- **Baseline:** `main` after PR #87 (formula rendering, reliability engine, AI status) and the
  host-agent / disaster-recovery work in this phase.
- **Scope of this document:** what is ready in code, what was verified locally in this phase, and
  exactly which owner actions still block a first production release.
- **Rule:** every row says what was *observed*. Nothing here was executed against Production, FTP,
  a real cPanel host or TNTcloud. No cron was enabled, no workflow was dispatched, no deploy or
  publish happened, the risk gate's Default Deny was not weakened and ClassManager was not modified.

Related: [`HOST-AGENT-OWNER-EXECUTION.md`](HOST-AGENT-OWNER-EXECUTION.md) (the ordered commands, with
stop conditions) · [`HOST-AGENT-UPGRADE-CHECKLIST.md`](HOST-AGENT-UPGRADE-CHECKLIST.md) ·
[`DISASTER-RECOVERY-REHEARSAL.md`](DISASTER-RECOVERY-REHEARSAL.md) ·
[`DISASTER-RECOVERY-CHECKLIST.md`](DISASTER-RECOVERY-CHECKLIST.md) ·
[`FTPS-CRON-RELEASE.md`](FTPS-CRON-RELEASE.md) · [`APPROVED-PUBLISHING.md`](APPROVED-PUBLISHING.md)

---

## 1. Release path, in the order it runs

| Step | Mechanism | State |
| --- | --- | --- |
| 1. Owner dispatches `publish.yml` with the exact commit, the production confirmation and the migration attestation | `.github/workflows/publish.yml`, `workflow_dispatch` only | **Ready.** Owner-only actor check, no push/PR trigger |
| 2. Risk gate classifies the change | `tools/classify-risk.mjs`, `.github/workflows/risk.yml` | **Ready.** Default Deny; one exact independent test path (`tests/release-readiness.test.js`) allowlisted, every other path and rule unchanged |
| 3. Package is built and signed (manifest format 2, Ed25519 provenance) | `tools/package-cpanel-release.mjs`, `RELEASE_PROVENANCE_KEY` | **Ready.** Key exists only in the owner-gated job |
| 4. Package is uploaded over explicit FTPS into the staging root | `publish.yml` | **Ready** (credentials are the owner's) |
| 5. Host agent validates and applies | `deploy/cpanel/agent/apply-release.mjs` **2.1.0 — installed** | **Upgraded.** `--version` reports `manifestFormat: 2` and the read-only `--preflight` was reported passing (§4 row 5) |
| 6. Agent restarts Passenger, health-checks, rolls back on failure | same agent | **Ready in code and installed**; unproven on the host until a publish runs |
| 7. Agent signs its deployment state; the workflow verifies it | `state-signing.key` → `STATE_SIGNING_PUBLIC_KEY`, `tools/verify-deployed-state.mjs` | **Ready in code**; the agent accepted the host's state key in its preflight, but whether `STATE_SIGNING_PUBLIC_KEY` matches its public half is **unconfirmed** — owner verification, blocker §4 row 4 |

A staging package can never take step 5: the agent refuses any channel other than `production`
before it reads the archive, and the staging dry run holds no credential and no upload path.

## 2. Verified locally in this phase

| Suite | What it proves |
| --- | --- |
| `tests/release-readiness.test.js` (new) | The agent reports manifest format 2 / state format 2 through `--version` with no host configuration; a release key is identified by the same `keyId` a package carries and the same fingerprint `openssl` prints; a private key, an RSA key and a missing file are refused by the key tool, and the agent refuses a private key installed as its release trust anchor; `BACKUP_DIR` is a named volume outside the served tree with mode `0700`; no frontend test loads a network client, no backend test fetches an absolute URL or reads `FTP_*` / `RELEASE_PROVENANCE_KEY`, no CI test job receives a secret, and `publish.yml` stays owner-dispatched |
| `tests/ftps-release.test.js` (existing, 88 cases) | Format-2 acceptance and every malformed variant; refusal of a missing signature, a wrong key, a tampered manifest body, a tampered signature, a replayed package, a package from another owner/workflow run, a staging package and a format-1 package; symlink and traversal refusal; rollback on a failed health check; the signed state chain, replay and environment separation |
| `tests/risk-classification.test.js` (existing) | Default Deny classification, plus the exact-path independent-test allowlist added in this phase |
| `backend/src/test/backup-restore-history.test.ts` | An older archive is rebuilt by replaying real migrations, forward-migrated, validated and promoted; newer/unknown schemas are refused |
| `backend/src/test/backup-restore-isolation.test.ts` | Replaying every migration leaves the live schema structurally identical; a migration that touches a live-only object is refused and rolled back |
| `.github/workflows/ci.yml` `docker` job | Production image builds; `compose.production.yaml` maps `BACKUP_DIR` to the named volume `xdars-backup-archives`; **and (new) an archive written into that volume survives a container recreate** |

## 3. Backup and restore prerequisites

| Item | Finding | Status |
| --- | --- | --- |
| `BACKUP_DIR` | `compose.production.yaml` sets `/var/lib/xdars-backups` on the named volume `xdars-backup-archives`; the image creates it `0700`; the default when unset is `<cwd>/var/backups` | **Declared and asserted**; the host path still needs confirming (§4) |
| Volume persistence across a container rebuild | Asserted by CI: write a file into the volume in one container, recreate, read it back. A named volume is what survives `--force-recreate`; a bind mount of the source tree would not | **Proven by configuration and by a real recreate in CI** |
| `BACKUP_ENCRYPTION_KEY` | Read from the host secret store on each use, never logged, never written into an archive, never returned by the API. Losing it makes every archive unreadable — there is no rotation path in 3.0.0 | **Code ready**; the host copy and its off-host backup are owner actions |
| Retention | The in-process scheduler is **disabled by default** (`scheduleEnabled: false`), so RPO is the age of the newest verified archive | **Operator-driven.** Do not enable the scheduler as part of a release |
| Old and new archive restore | Proven on disposable databases by the two backend suites above, on PostgreSQL 16 locally and 16 + 18 in CI | **Proven locally** |
| Restore on a copy of real data + RTO | Not performed: it needs a second database and a real archive | **Blocked on owner** — procedure in [`DISASTER-RECOVERY-REHEARSAL.md`](DISASTER-RECOVERY-REHEARSAL.md) |

## 4. Host state and remaining owner actions

The agent side of this list is done; the key material and the first publish are not. Nothing in this
table is a repository observation — every "recorded" row is what the owner reported from the host,
and every "not recorded" row is a fact this repository cannot see.

| # | Item | Recorded state and exact action | Blocks |
| --- | --- | --- | --- |
| 1 | Installed agent build | **Done.** `2.1.0`, `MANIFEST_FORMAT = 2`. The build it replaced was `732a546` (`64e86325…84b4`, `MANIFEST_FORMAT = 1`), identified read-only by digest and `MANIFEST_FORMAT` — never by running `--version` on it ([`HOST-AGENT-UPGRADE-CHECKLIST.md`](HOST-AGENT-UPGRADE-CHECKLIST.md) §2.1) | — |
| 2 | Release public key | **Not recorded here.** Which `release-signing.pub` is installed (`keyId`/fingerprint) is not documented, and nothing here confirms that `RELEASE_PROVENANCE_KEY` holds its private half. Confirm both; a passing `--preflight` says only that *an* Ed25519 public key was readable. **Do not generate a new key** — it invalidates every package already signed with the old one | Publishing a package the host accepts |
| 3 | `RELEASE_PROVENANCE_KEY` secret | **Not recorded here** — the repository cannot read its own secrets. Confirm it exists and matches row 2 | Signing a package |
| 4 | `STATE_SIGNING_PUBLIC_KEY` variable | The agent accepted the host's `state-signing.key` (its blocking `state-key` check passed), but the key's **public half is not recorded here**, so whether the variable matches it is **unconfirmed** ([`HOST-AGENT-UPGRADE-CHECKLIST.md`](HOST-AGENT-UPGRADE-CHECKLIST.md) §3). Read `ls -l` on the host and compare; do not generate a second key while a `state.json` exists | Verifying the deployed baseline |
| 5 | Agent upgrade | **Done.** `2.1.0` installed, `--version` reports `manifestFormat: 2`, `--preflight` reported passing. Remaining: `--dry-run` on the installed build (not recorded) — it takes the lock, and the enabled cron takes it every five minutes, so time the run between ticks | Confirming a package applies |
| 6 | Release cron | **Enabled.** `*/5 * * * *` runs the installed agent, so a package the workflow uploads is applied on the next tick, within about five minutes. A normal release needs no manual agent run and no FTP upload by the operator; what still blocks a publish is rows 2–4 (key identity) and the owner's dispatch | — |
| 7 | `BACKUP_DIR` on the host | Confirm the directory, mode `0700`, and that it survives a deploy; keep it outside the served root | Restoring anything |
| 8 | `BACKUP_ENCRYPTION_KEY` off-host copy | Store it in the host secret store **and** in a separate offline location | Disaster recovery |
| 9 | Restore rehearsal + RTO | Run [`DISASTER-RECOVERY-REHEARSAL.md`](DISASTER-RECOVERY-REHEARSAL.md) on an isolated copy and record the numbers | A credible DR claim |
| 10 | Off-host archive copy | Copy archives (and the key) off the host on a schedule the owner chooses | RPO beyond the host's disk |
| 11 | PostgreSQL major version on the host | Confirm it matches a version CI covers (16 or 18) | Confidence in the rehearsal |

Two rules hold for the state file itself: the signed `state.json` is **never edited by hand** (the
signature covers its exact bytes, so a hand edit makes it untrusted and costs the baseline), and no
release reaches production without an explicit owner dispatch — the enabled cron applies only what
that dispatch caused the workflow to upload, so it is not a second path.

## 5. Deliberately not done in this phase

- No production, FTP, cPanel or TNTcloud connection; no secret read, moved or changed.
- No cron change and no workflow dispatch; no deploy or publish.
- No weakening of the risk gate, the migration gate or the owner-dispatch check.
- No change to ClassManager.
- No rollback or downgrade path for a shipped migration was added: migrations stay forward-only,
  and recovery is restoring an archive.

## 6. Exit criteria for "ready to publish"

All of the following, in order:

1. §4 rows 1 and 5 done — **already true**: agent `2.1.0`, `--version` reports `manifestFormat: 2`,
   preflight reported passing. Record its SHA-256 and that output in this file.
2. §4 rows 2–4 confirmed by the owner: the installed release key's `keyId` matches the trusted
   machine's public half, `RELEASE_PROVENANCE_KEY` exists and holds that private half, and
   `STATE_SIGNING_PUBLIC_KEY` matches the host's state key. Nothing in this repository can confirm
   them, and none of them is closed by the agent upgrade.
3. A `--dry-run` on the host starts without error; with an empty incoming directory it prints
   nothing and exits `0`, and it changes nothing in the application root.
4. The backup prerequisites (§4 rows 7–10) are confirmed by the owner.
5. A restore rehearsal has been run on an isolated copy and its RTO recorded in
   [`DISASTER-RECOVERY-REHEARSAL.md`](DISASTER-RECOVERY-REHEARSAL.md) §5.
6. The owner dispatches the first publish and reads an `applied` (or `noop`) report with
   `"health": {"ok": true}`. Nothing publishes without that dispatch.

Until 1–6 hold, the honest status is **release-ready in code, agent installed, not yet releasable on
the host** — the open items are key confirmation and the owner's dispatch, not the agent version.
