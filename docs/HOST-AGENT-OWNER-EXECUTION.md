# Owner execution package: host agent `2.1.0` → `2.2.0`

**Where this stands.** Production still runs application `3.0.0` with Host Agent `2.1.0`. The
latest application package reached FTPS staging, but the host failed before extracting any files:
GNU tar could not start its gzip child process (`Cannot fork: Resource temporarily unavailable`).
This PR prepares Agent `2.2.0`, which streams gzip decompression through Node.js zlib and gives plain
tar an uncompressed archive. It is **not installed** by CI or by opening this PR. The existing
five-minute cron remains enabled. Do not dispatch another application release until Agent `2.2.0`
has been separately installed, its digest verified, and its read-only `--version` and `--preflight`
have passed. After that, a **new** Production Publish run is required; the previous failed report is
terminal and must not be deleted or edited to force a retry.

**What this is.** The runnable half of the upgrade: the exact order of commands an operator runs on
the cPanel host, and for each one what must be true before it, what a correct result looks like,
when to stop, and how to get back safely.

**What this is not.** The commands below were not executed from this repository. No host, cPanel,
FTP or TNTcloud connection was made to write them, and no secret, key, cron entry, release or
publish was changed here. Every command is an **owner action** — the repository cannot run any of
them — and the status recorded in each step is what the owner reported, not something CI observed.


## Current candidate: Host Agent 2.2.0 (not installed)

The host remains on **2.1.0** (`02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b`). This PR prepares **2.2.0** (`edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7`). The candidate removes GNU tar's gzip-child dependency; it does not change the application, database, keys, cron schedule or deployment workflow.

After this PR is reviewed and merged, the owner-approved upgrade is separate from application publishing:

1. Put the merged `deploy/cpanel/agent/apply-release.mjs` in the agent root as `apply-release-new.mjs`, and put the merged `tools/upgrade-host-agent.mjs` beside it. Never overwrite the live `apply-release.mjs` manually.
2. Run the read-only check with the same Node binary and production environment as cron:

   ```sh
   CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 \
     /opt/alt/alt-nodejs24/root/usr/bin/node \
     /home/xdars/xdars-deploy-agent/upgrade-host-agent.mjs --check
   ```

   It must identify candidate `2.2.0`, installed `2.1.0`, pass candidate `--preflight`, and report no blocking problem. `--check` changes no host state.
3. Only in a separately declared maintenance window: stop the existing cron, set `CMEC_UPGRADE_MAINTENANCE_WINDOW=1`, and run the same command with `--apply`. The tool verifies the pinned candidate digest, confirms no agent process is running, backs up the old program, installs the candidate, then verifies its digest, `--version` and `--preflight`. It never edits release state or touches the application root.
4. Confirm the installed digest is the 2.2.0 value above, then restore the existing cron exactly as it was. Do not change its schedule or Node path.
5. Only after the agent upgrade is verified, request a **new** approved Production Publish run. The old failed run's terminal report is intentionally not retried by the normal agent scan; do not delete reports or edit state to force a retry.

No agent upgrade or Production publish is performed by this PR. The numbered 2.1.0 installation record below is retained as historical evidence; use this 2.2.0 procedure for the candidate in this PR.

---
Read together with [`HOST-AGENT-UPGRADE-CHECKLIST.md`](HOST-AGENT-UPGRADE-CHECKLIST.md) (the
contract in detail: digest table §2.1, preflight checks §2.4, rollback §6),
[`FTPS-CRON-RELEASE.md`](FTPS-CRON-RELEASE.md) (why the agent exists, the cron command) and
[`PRODUCTION-RELEASE-READINESS.md`](PRODUCTION-RELEASE-READINESS.md) (the gates before a publish).

Paths used below:

```
/home/xdars/xdars-deploy-agent/     agent root — outside the FTP chroot
  apply-release.mjs                 700   the program
  release-signing.pub               644   public half of the workflow's release key
  state-signing.key                 600   signs the deployed state (private, host only)
/home/xdars/xdars-deploy/          FTP staging root — the FTP account can write here
/home/xdars/xdars/                 application root (Passenger)
/opt/alt/alt-nodejs24/root/usr/bin/node  the Node.js binary every agent command runs under
```

**The binary matters.** Every command below uses CloudLinux's alternative Node.js 24 build,
`/opt/alt/alt-nodejs24/root/usr/bin/node` — the same binary the cron entry names. It is **not** the
application's virtualenv (`/home/xdars/nodevenv/xdars/24/bin/node`), which exists to serve the app
and is not the interpreter the agent is documented, tested or supported under. Confirm it first:

```sh
/opt/alt/alt-nodejs24/root/usr/bin/node --version   # must print v24.x
```

---

**Shortcut, and the recommended path.** [`tools/upgrade-host-agent.mjs`](../tools/upgrade-host-agent.mjs)
does steps 5–8 as one gated command on the host — it refuses to start any file whose sha256 is not
the pinned `2.2.0` digest, backs the installed `2.1.0` build up, installs the verified build, then runs `--version`
and `--preflight` on it — and reports steps 1–3 as checks. `--apply` runs inside an owner-declared
maintenance window (cron stopped, `CMEC_UPGRADE_MAINTENANCE_WINDOW=1`) because the `1.0.0` lock
cannot be claimed atomically from outside the agent. See §7. Steps 4, 9, 10 and 11 stay owner
actions.

---

## 0. Rules that do not bend

1. **Never execute the `1.0.0` build with any argument.** It has no argument parsing at all:
   `--version`, `--dry-run`, `--preflight` and `--help` are silently ignored and the process falls
   through into a full release run (§3).
2. **Never run the agent before its digest is known.** Identify the file, then run it — never the
   other way round.
3. **Never edit the agent on the host.** Replace the whole file from a named commit; a hand-edited
   build is an unknown build.
4. **Never put a key inside the FTP staging root.** A key the FTP account can rewrite makes every
   signature check meaningless; the agent refuses to start in that layout.
5. **Never lower a gate to make a run pass.** `confirm_production_deploy`, `migration_preapproved`,
   the owner-only dispatch check and the risk classifier stay exactly as they are. A red gate is
   information, not an obstacle.
6. **Record every result** (installed digest, `keyId`, the `--version` and `--preflight` JSON) next
   to the agent, so the next operator reads facts instead of history.

---

## 1. The order, and why it is this order

| # | Step | Why it cannot move | State |
| --- | --- | --- | --- |
| 1 | Identify the installed build, read-only | Everything else depends on knowing which build the file is | **done** — `2.1.0`, `MANIFEST_FORMAT = 2` |
| 2 | Confirm `state-signing.key`, read-only | The upgrade is pointless if a release can never sign its state | **done** as far as the agent goes (its preflight accepted the key); the public half is **unconfirmed** |
| 3 | Confirm `release-signing.pub` | The agent must never run without a key it can use | **not recorded here** — the key's identity is an owner check |
| 4 | Set `RELEASE_PROVENANCE_KEY` (secret) and `STATE_SIGNING_PUBLIC_KEY` (variable) | The workflow must trust the host's state, and the host the workflow's packages | **not recorded here** — the repository cannot read its own secrets and variables |
| 5 | Preserve the rollback artifact and the state copies | A rollback needs bytes that exist **before** the upgrade | **done** before the install |
| 6 | Install agent `2.1.0`, `chmod 700` | — | **done** — do not repeat |
| 7 | `--version` | Safe only on a file whose digest already matches `2.1.0` | **done** — reports `manifestFormat: 2` |
| 8 | `--preflight`, read-only | **After** step 6, never before: on `1.0.0` this flag is unknown and the run becomes a release | **done** — reported passing |
| 9 | `--dry-run` | After preflight passes; it takes the lock, so it is the last check before publishing | **remaining** — the enabled cron takes the lock every five minutes, so time the run between ticks |
| 10 | Confirm nothing was touched | Proves steps 6–9 changed no release state | **remaining**, with step 9 |
| 11 | First publish — owner dispatch only | See §4; documented here, not performed here | **remaining** — nothing publishes without it |

`--version` and `--preflight` take **no lock** and write **no file**. `--dry-run` **takes the lock**,
so no cron tick may overlap it.

---

## 2. Step by step

### Step 1 — Identify the installed build (read-only)

| | |
| --- | --- |
| **Precondition** | Shell access to the host as the account that owns `/home/xdars/xdars-deploy-agent/`. No cron run in progress (`pgrep -af apply-release.mjs` prints nothing). |
| **Command** | `sha256sum /home/xdars/xdars-deploy-agent/apply-release.mjs`<br>`grep -n 'MANIFEST_FORMAT =' /home/xdars/xdars-deploy-agent/apply-release.mjs` |
| **Expected output** | On a host that has not been upgraded: digest `64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4` with `MANIFEST_FORMAT = 1` → the original pipeline agent (`732a546`), i.e. `1.0.0`. After step 6 the same command must print for the 2.2.0 upgrade `edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7` with `MANIFEST_FORMAT = 2` — agent `2.2.0`. Until that separately approved upgrade, this host still prints the 2.1.0 digest `02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b`. |
| **Status on this host** | **done** — the current host matches the 2.1.0 digest stated in the paragraph above; 2.2.0 remains a candidate until the separately approved upgrade. |
| **Stop if** | The digest matches neither row — an unknown build. Do not run it, do not interrogate it: replace it from a named commit. Also stop if `apply-release.mjs` is a symlink or not a regular file. |
| **Safe recovery** | Nothing was changed. Re-read the file; if it is unknown, restore a known build from the repository (`git show <commit>:deploy/cpanel/agent/apply-release.mjs`) and re-run this step. |

### Step 2 — Confirm `state-signing.key` (read-only)

| | |
| --- | --- |
| **Precondition** | Step 1 done. |
| **Command** | `ls -l /home/xdars/xdars-deploy-agent/state-signing.key`<br>`head -1 /home/xdars/xdars-deploy-agent/state-signing.key` |
| **Expected output** | A regular file, mode `-rw-------` (`600`), owned by the account, first line `-----BEGIN PRIVATE KEY-----`, and the path outside `/home/xdars/xdars-deploy`. |
| **Status on this host** | **done as far as the agent goes** — the reported `--preflight` run accepted the state key (its blocking `state-key` check passed), so a usable key was there when it ran. What is **unconfirmed** is the repository side: whether `STATE_SIGNING_PUBLIC_KEY` holds that key's public half is not recorded here. |
| **Stop if** | The file is missing, is mode `644`/`640`, is a symlink, sits inside the FTP root, or its first line is not a PKCS#8 private key header. |
| **Safe recovery** | Do **not** generate a replacement key while a `state.json` exists: the state would stop verifying and the workflow would lose its baseline. A second key on a host with a state is a stop-and-escalate, not a fix. Generating one is only for a host with neither the key nor a state, and then step 4 must carry its public half. |

### Step 3 — Install `release-signing.pub` (write, outside the FTP chroot)

| | |
| --- | --- |
| **Precondition** | The public key file is on the trusted machine that holds `RELEASE_PROVENANCE_KEY`. Step 2 done. |
| **Status on this host** | **not recorded here.** Which key is installed (`keyId`/fingerprint) is not documented in this repository, and the reported `--preflight` pass does not identify it. This step is therefore **confirmation** on this host: read the installed file and compare, and install one only if the comparison cannot be made at all. Never generate a fresh key to close the gap. |
| **Command** | Read the installed key out of band (cPanel File Manager or terminal — never over FTP into the staging root) and identify it:<br>`/opt/alt/alt-nodejs24/root/usr/bin/node tools/release-key-id.mjs /home/xdars/xdars-deploy-agent/release-signing.pub`<br>If the file has to be installed on a host that lacks it: copy `release-signing.pub` there out of band and `chmod 644` it first. |
| **Expected output** | `{"ok": true, "type": "ed25519", "keyId": "…", "fingerprintSha256": "…"}`, and the same `keyId` as the package's `provenance.keyId` at publish time. A cross-check on the trusted machine: `openssl pkey -pubin -in release-signing.pub -outform DER \| openssl dgst -sha256 -c`. |
| **Stop if** | The tool reports a private key, a non-Ed25519 key, or a `keyId` that does not match the trusted machine's public half. Also stop if the file sits inside `/home/xdars/xdars-deploy`. |
| **Safe recovery** | Delete the wrong file and copy the correct public half again. Nothing else was touched; the agent refuses packages until a correct key is present, so the failure is closed. |

### Step 4 — Repository secret and variable

| | |
| --- | --- |
| **Precondition** | Steps 2–3 done; the public halves are verified. |
| **Status on this host** | **not recorded here.** Whether `RELEASE_PROVENANCE_KEY` exists and holds the private half of the installed public key, and whether `STATE_SIGNING_PUBLIC_KEY` matches the host's state key, cannot be read from this repository — it cannot see its own secrets or variables. Confirm both; do not re-set a working secret with a new key. |
| **Command** | GitHub → **Settings → Secrets and variables → Actions**:<br>• Secret `RELEASE_PROVENANCE_KEY` = the whole PEM of the offline private key (then delete the local copy).<br>• Variable `STATE_SIGNING_PUBLIC_KEY` = the public half of the host's `state-signing.key`.<br>`openssl pkey -in state-signing.key -pubout` prints that public half on the host; it is public, so a variable is enough. |
| **Expected output** | Both names present in the repository settings. Without the variable the workflow has no trusted state key and treats every release as High Risk; without the secret `publish.yml` refuses to build a production package at all. |
| **Stop if** | You are about to paste a **private** key into a variable, a chat, a commit or a log. Stop. Only `RELEASE_PROVENANCE_KEY` (a secret) holds private material. |
| **Safe recovery** | Rotate: generate a new pair, replace the host file and the repository entry in the same maintenance window. The first release after a rotation is High Risk by design. Rotating is a last resort, not a way to avoid confirming what is already there. |

### Step 5 — Preserve the rollback artifact and the state copies

| | |
| --- | --- |
| **Precondition** | Steps 1–4 done. |
| **Command** | `sha256sum /home/xdars/xdars-deploy-agent/apply-release.mjs.backup-20261214`<br>`cp -p state.json state.json.pre-upgrade` and `cp -p <staging>/deployed.json <staging>/deployed.json.pre-upgrade` **when those files exist** |
| **Expected output** | The backup digest equals `64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4` (`1.0.0`). On a host the agent has never released, `state.json` and `deployed.json` are absent — copying nothing is the correct result. |
| **Status on this host** | **done** before the install. The `1.0.0` backup is the rollback artifact the checklist §6 restores from. |
| **Stop if** | The backup is missing or its digest is not the `1.0.0` value. Recreate it first: `cp -p apply-release.mjs apply-release.mjs.backup-20261214` (while step 1 still shows the `1.0.0` digest), or from `git show 732a546:deploy/cpanel/agent/apply-release.mjs`. |
| **Safe recovery** | Nothing in production changed. Recreate the backup from the source named above and re-run the step. |

### Step 6 — Install agent `2.1.0`

| | |
| --- | --- |
| **Precondition** | Step 5 done: a verified `1.0.0` backup exists. No cron run in progress. |
| **Command** | Copy `deploy/cpanel/agent/apply-release.mjs` from `main` to `/home/xdars/xdars-deploy-agent/apply-release.mjs` (File Manager upload or terminal), then `chmod 700` it.<br>`sha256sum /home/xdars/xdars-deploy-agent/apply-release.mjs`<br>Compare with `git show <commit>:deploy/cpanel/agent/apply-release.mjs \| sha256sum` computed on a trusted machine. |
| **Expected output** | `edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7` for `main` (agent `2.2.0`). `02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b` is the previous 2.1.0 build and remains recognised for safe upgrades. `fe368e4cb9427a829f2b1919d06e940f32d69344a1367839d945274d19b607b2` is the older `2.0.0` build for commit `36c7749` — a build the upgrade tool still recognises, never the value you computed for the commit you install here. |
| **Status on this host** | **done** — `2.1.0` is installed with the pinned digest. Do not repeat the copy; re-read `sha256sum` to confirm it. |
| **Stop if** | The digests differ (a truncated or partial copy), or the file is not executable by its owner only (`700`). Do not run it. |
| **Safe recovery** | Copy the file again from the same commit and re-check the digest. If the copy keeps failing, restore the `1.0.0` backup (checklist §6) and stop — a rollback costs publishing, not the running application. |

#### Build `2.1.0` — the probe fix (same step, new digest)

A publish needs `2.1.0`: `02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b`.
`2.0.0` (`fe36…`) is still a known build — so the upgrade tool will replace it — but it proves a
release from a readiness check alone, and it builds the probe URL by concatenation: one trailing
slash in `CMEC_HEALTH_BASE_URL` makes every attempt answer the API's own `404`, which is exactly the
"readiness answered 404" line the failed publishes reported. That defect is real, but it is **not
proven** to be what those runs hit — the value recorded on this host has no trailing slash, and the
old report carried nothing that could tell the two apart. `2.1.0` fixes the URL, probes **both**
routes the release is certified on **before** a single file is replaced (a readiness route the API
does not serve, or an answer that is not the API at all, now ends the run with `files: 0`), backs
off while Passenger starts, tells a JSON 404 (wrong route: fail fast) from a document-root 404 (not
serving yet: keep waiting), and requires a production release to report its `deployedCommit`.
Install it exactly as in step 6
(copy, `chmod 700`, compare `sha256sum`), then step 7 must print `"version":"2.1.0"`.
`upgrade-host-agent.mjs` performs the same install with its own gates and now targets `2.1.0`.

### Step 7 — Confirm the contract with `--version`

| | |
| --- | --- |
| **Precondition** | Step 6 done: the installed digest matches `2.1.0`. **Never run this flag on a build whose digest is unknown or `1.0.0`.** |
| **Command** | `/opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs --version` |
| **Expected output** | One JSON line: `{"agent":"cmec-release-agent","version":"2.1.0","manifestFormat":2,"stateFormat":2,"provenanceSchema":"cmec-release-provenance/1","productionWorkflow":".github/workflows/publish.yml"}` |
| **Status on this host** | **done** — this is the value the owner reported. Re-running it is harmless (it reads no file, takes no lock) and is the quickest way to confirm the installed build. |
| **Stop if** | `version` is not `2.1.0`, `manifestFormat` is not `2`, or the command prints anything else (usage text, a report, an error). |
| **Safe recovery** | Nothing was written: `--version` reads no file, takes no lock, needs no environment. Return to step 6 with the correct commit. |

### Step 8 — Read-only preflight

| | |
| --- | --- |
| **Precondition** | Step 7 passed — the 2.1.0 install (step 6) is done; never run this flag before it, on `1.0.0` it is an unknown argument and the run becomes a release. `CMEC_ENV=production` and `CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1` are in the invocation — both are **required**, `2.0.0` has no default for either. |
| **Command** | `CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs --preflight` |
| **Expected output** | Exit `0` and a JSON object with `"ok": true`, `"problems": []`, and every blocking check `ok`: `app-root`, `containment`, `environment`, `state-key`, `release-public-key`, `release-paths`, `health-url`. Non-blocking checks (`staging-incoming`, `state`, `program`) may report anything; `program` echoes the digest you verified in step 6. Note what it does **not** do: it validates the health URL's shape and prints the URL the probe will ask, but it does not probe the target, and `release-public-key` says only that *an* Ed25519 public key was readable — not which one. |
| **Status on this host** | **done** — reported passing. That is what makes the host "upgraded" rather than "installed but unverified". |
| **Stop if** | Exit `2`, or a non-empty `problems` list. Each entry names the check and the prerequisite to fix — read it, do not work around it. A `state-key` failure sends you back to step 2, `release-public-key` to step 3, `environment`/`health-url` to the invocation. |
| **Safe recovery** | Nothing was applied, locked or written. Fix the named prerequisite and re-run the same command; it is safe to repeat. |

### Reading the host with `--diagnose` (read-only, after step 8)

| | |
| --- | --- |
| **Precondition** | Step 8 passed. Safe at any time afterwards, including while a release is pending: it takes no lock, writes no file and touches no restart marker. |
| **Command** | `CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs --diagnose` |
| **Expected output** | Exit `0` with `"verdict": { "ok": true, "problems": [] }`, `"startup": { "present": true, … }`, and `"health": { "probed": true, "deployedCommit": … }`. When `<app root>/current` exists it must report `"current": { "isThisRoot": true }` — that is the fact proving Passenger runs the tree the agent writes. Before the first release `state` and `deployedCommit` are empty, which is correct. |
| **Stop if** | Exit `1`, or `verdict.problems` names a disagreement. "the process answering is not the tree on disk" means Passenger serves a different tree than the agent writes — check `startup.current` before changing anything. "the signed state says X, the API reports Y" means an older process is still answering. Record the whole JSON in the release report; do not restart anything to make it agree. |
| **Safe recovery** | Nothing was applied, locked or written. Re-run it as often as needed; it is the command to attach to any release problem report. |

### Step 9 — Dry run (2.0.0 and later)

| | |
| --- | --- |
| **Precondition** | Step 8 passed. No cron tick and no other agent run can overlap: confirm with `pgrep -af apply-release.mjs` (must print nothing but your own command). |
| **Command** | `CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs --dry-run` |
| **Status on this host** | **remaining** — not recorded as run. The enabled cron takes the lock every five minutes, so run this between ticks with no agent process running; a tick that wins the race prints `another run holds the lock; nothing to do` and the dry run is retried. This is the last check before the owner's dispatch. |
| **Expected output** | Exit `0`. With an **empty** `<staging>/incoming` the run prints **nothing at all**. A waiting package produces a `dry_run` report (never a publish). The line `no production-eligible release is pending` is the **refusal** of a package and comes with exit `1`. Exit `0` alone is not a pass — the pass is: no overlapping run, the output the actual `incoming/` contents call for, exit `0`, and step 10 unchanged. |
| **Stop if** | The run prints `another run holds the lock; nothing to do` (an overlap: re-run when it is quiet), exit `1` (a refused package — read its `report.json`), or exit `2` (configuration, back to step 8). |
| **Safe recovery** | A dry run never touches the application root. If a run was killed while holding the lock, the next run takes it over as soon as that pid is gone; clear a lock by hand only after `pgrep -af apply-release.mjs` prints nothing (checklist §5). |

### Step 10 — Confirm nothing was touched

| | |
| --- | --- |
| **Precondition** | Step 9 done. |
| **Command** | `ls -l /home/xdars/xdars/.deployed-sha`<br>`sha256sum /home/xdars/xdars-deploy-agent/apply-release.mjs` |
| **Expected output** | A host that has never applied a release has **no** `.deployed-sha` — it is written by the first applied release, not by the upgrade. The agent digest is still `edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7` for the 2.2.0 candidate; the host currently has the previous 2.1.0 digest `02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b`. |
| **Status on this host** | **remaining**, with step 9. It also says what `state.json` must look like afterwards: untouched by hand. |
| **Stop if** | `.deployed-sha` appeared, `state.json` changed, or the digest changed: something ran as a release. Do not publish; investigate with the owner. |
| **Safe recovery** | The application still serves its current commit either way. Record what changed, and follow checklist §6 (rollback, static checks only) if the agent itself must go back. |

---

## 3. Why `1.0.0` was incompatible, stated plainly

This host no longer runs `1.0.0`; the section stays because a rollback restores it and because a host
that has not been upgraded is still described by it.

- **Manifest format.** `1.0.0` accepts `format: 1` only. A `format: 2` package — every package the
  current workflow builds — is refused with `rejected`, *"unsupported manifest format 2"*, and
  nothing is applied. Publishing on such a host is **blocked, not unsafe**, until it runs a format-2
  agent and can read the public key.
- **Arguments are ignored.** `1.0.0` parses no flags: `--version`, `--dry-run`, `--preflight` and
  `--help` all fall through into `main()` as a **full release run** — it takes the lock, scans
  `<staging>/incoming`, and with a pending package applies it and restarts Passenger. That build
  also has no `CMEC_ENV` concept and defaults the health probe to Production, so nothing in such a
  run is scoped away from Production.
- **No environment in the state.** `1.0.0` writes a signed state without the `environment` field.
  `2.0.0` accepts such a state (it stays a valid baseline) and adds the field going forward, so the
  chain survives the upgrade in both directions.
- **Consequence for a rollback.** A rollback never "tests" the restored `1.0.0` build by running it.
  Every rollback check is static: `sha256sum` and `MANIFEST_FORMAT`, plus a structural read of
  `state.json` (checklist §6).

---

## 4. First publish and the migration attestation (documented only)

This section describes the dispatch. **Nothing here is executed by the repository, and no gate is
bypassed by following it.**

**Inputs** (`publish.yml`, `workflow_dispatch` only, owner-only actor check):

| Input | What the owner is attesting |
| --- | --- |
| `expected_commit_sha` | The full 40-character SHA of the `main` commit being published; it must equal the head of `main` at dispatch time |
| `confirm_production_deploy` | *"I approve publishing this tested commit to exam.xdars.ir"* |
| `migration_preapproved` | *"I have separately backed up production and manually applied any migrations in this release"* — the workflow **never** runs a migration |

**Preconditions before dispatch.** Steps 1–10 passed; a fresh backup of the application root exists
(cPanel → Backup, or File Manager → Compress and download); any migration in the release was applied
by hand and recorded; the release key's `keyId` and the repository secret are confirmed to match.
**No publish happens without this dispatch**: the enabled cron applies only a package this dispatch
caused the workflow to upload, so it is not another path from an
uploaded package to the application root.

**What the gates will do, and why that is correct.** With no state the workflow has verified, there
is no authenticated baseline: the baseline step verifies nothing, `tools/verify-deployed-state.mjs
--gate` allows the release **only** when `migration_preapproved` is checked, and the change is
classified **High Risk once** (fail-closed). A red or High Risk result on the first publish is the
expected outcome, not a defect — it is the gate asking the owner to attest to work only the owner can
do.

**Expected result.** A report with `"result": "applied"` (or `"noop"` when the commit is already
deployed) and `"health": {"ok": true}`; the workflow then reads the deployed commit through
`/api/v1/health`.

**Stop if** the report is `rejected`, `rolled_back`, `queued` for longer than the workflow's wait, or
`health.ok` is false. Do not re-dispatch to "push it through": read the report, fix the cause, and if
the agent itself is the problem follow checklist §6.

---

## 5. Stop conditions, collected

| Situation | Stop, do not continue | Then |
| --- | --- | --- |
| Installed digest matches no known build | Do not run the file, and do not let `upgrade-host-agent.mjs --apply` replace it — the tool reports it as blocking and leaves the file untouched | Identify the bytes first (`sha256sum`, and where they came from), then replace from a named commit (step 6) |
| `state-signing.key` missing **and** a `state.json` exists | Do not generate a key | Owner decides; a new key orphans the existing state |
| `release-signing.pub` is a private key or the wrong `keyId` | Do not install it | Re-copy the public half (step 3) |
| `--version` does not report `2.1.0` / `manifestFormat: 2` | Do not run `--preflight` or `--dry-run` | Back to step 6 |
| `--preflight` exits `2` | Do not run `--dry-run` | Fix the named check (steps 2, 3, or the invocation) |
| `--dry-run` is overlapped or exits non-zero | Do not publish | Re-run when quiet; read the report for exit `1` |
| `.deployed-sha` appeared during the upgrade | Do not publish | Something ran as a release — investigate with the owner |
| First publish is High Risk | Do not look for a bypass | Attest only after doing the work the attestation names |

---

## 6. What remains owner-only

**Already established:** Production serves application `3.0.0`; Host Agent `2.1.0` is installed;
its `--version` and `--preflight` previously passed. The latest publish run authenticated the
signed deployed baseline, passed the migration gate with no migration changes, signed and uploaded
the package, then failed in the host agent before extraction because GNU tar could not fork gzip.
No application files were applied. The cron is currently enabled.

**Remaining, in order:**

1. Complete review and obtain the owner's explicit decision to merge PR #114. Its High Risk result
   is expected for deployment code and must not be bypassed.
2. After merge, upload the pinned Agent `2.2.0` candidate and upgrade tool to the agent directory;
   run `--check`, then stop cron in a declared maintenance window and run `--apply` as documented
   in §7. The tool must verify the candidate digest, backup, install, `--version` and `--preflight`.
3. Restore the existing cron unchanged and verify the installed digest is the pinned `2.2.0` value.
4. Dispatch a **new** Production Publish for the intended application commit. The failed run's
   terminal report is not retried by the normal agent scan: do not delete or edit it, and do not
   modify `state.json` or `deployed.json` to force a retry.

The previous run's migration gate passed with an authenticated baseline and no migration changes.
The new publish must recompute every gate; keep `migration_preapproved` false unless a new release
actually changes migrations and the required backup/manual migration has genuinely been completed.
Production is not considered updated until the new workflow reports `applied` (or `noop`) and the
API proves the exact deployed commit.

---

## 7. Fast path: the executable upgrade package

`tools/upgrade-host-agent.mjs` is a single file with no dependencies. Copy it into the agent root
alongside the build you are installing. It runs on the host, imports only node builtins, and never
takes the lock, never touches `incoming/`, never writes a state, never reaches the network and never
installs a key.

**Required before the next Production Publish on this host.** The installed agent is `2.1.0`;
candidate `2.2.0` is not installed. Use this tool to perform the separately approved upgrade.
Do not dispatch the application release until `--apply` has completed and the installed digest,
`--version` and `--preflight` have all been verified.

| | |
| --- | --- |
| **Precondition** | The `2.2.0` build from the reviewed commit is uploaded as `/home/xdars/xdars-deploy-agent/apply-release-new.mjs` — **never** over `apply-release.mjs` — and `upgrade-host-agent.mjs` sits in the same directory. For `--apply`: an explicit maintenance window — **cron stopped** for this account and `CMEC_UPGRADE_MAINTENANCE_WINDOW=1` in the environment — with no agent process running (`pgrep -af apply-release.mjs` prints nothing). `--check` needs no window and is safe to run first. |
| **Command** | `cd /home/xdars/xdars-deploy-agent`<br>`CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node upgrade-host-agent.mjs --check`<br>then, inside the window:<br>`CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 CMEC_UPGRADE_MAINTENANCE_WINDOW=1 /opt/alt/alt-nodejs24/root/usr/bin/node upgrade-host-agent.mjs --apply` |
| **Why the window is required** | The `1.0.0` lock cannot be claimed atomically from outside the agent, and a cron tick can take it in the instant between any check and the `rename` that installs the file. Reading the lock twice does not close that gap, and this tool must not take the lock itself. So `--apply` refuses without the window, and re-checks the lock **and** the process table immediately before the swap; if either is not quiet, it aborts with nothing written. Stop cron first: the window is the guarantee, the scan only proves the moment. |
| **Expected output** | `--check`: exit `0` and `"ok": true`, with `candidate.build` `"2.2.0"`, `installed.build` `"2.1.0"` (the current host), or a recognised older `"1.0.0"` / `"2.0.0"` build, a `coordination` check that says the window is still required, and a passing `candidate-preflight` — that is the candidate's own `--preflight`, run read-only from the uploaded file, so the key, state and release-path checks are the agent's, not a copy of them. `--apply`: exit `0`, `"applied": true`, `"ready": true`, a `backup` path, and `installed.sha256` = `edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7`. |
| **Stop if** | Either command exits `2`. Every entry in `problems` names the check and its fix. `candidate-digest` means the upload is not the build you think: re-upload it, do not run it. An `installed-build` line that is neither the pinned `1.0.0`, `2.0.0`, `2.1.0` nor `2.2.0` digest is a **stop**, not a warning: the file is left byte for byte as it is and you must identify it first (`sha256sum`, and where those bytes came from) — an unreadable installed file or lock stops the same way. `coordination` means the window is missing or something is running the agent. A `version` problem means the tool put the previous build back and verified it. |
| **Safe recovery** | `--check` writes nothing at all. A failed `--apply` either restored the backup it names — the result says `"restored": true` only when the restored file's digest **and** permissions were verified — or wrote nothing. If the result says the rollback could not be verified, it names the `backup` path: put that file back by hand before anything runs. `sha256sum apply-release.mjs` says which build is live. Nothing in the application root was touched either way. |

What the tool does not do, on purpose: install `release-signing.pub` (step 3), set the repository
secret and variable (step 4), run `--dry-run` (step 9 — it takes the lock), confirm `.deployed-sha`
(step 10) or dispatch the publish (step 11). Those stay owner actions, in that order.

### How the tool guarantees the bytes it runs

Nothing is executed until its sha256 equals the pinned `2.2.0` digest, and the executed bytes are
the verified bytes: the tool reads the file once, hashes those bytes, writes them to a private
`0700`/`0500` copy inside the agent root, hashes that copy **through the descriptor it hands to the
child**, and starts `node --preserve-symlinks-main /proc/self/fd/3` with that descriptor inherited.
The name is never the identity, so replacing the uploaded candidate, the installed file or the
staged copy between the hash and the spawn — by rename, hard link or symlink — cannot change what
runs: the child either reads the pinned inode or refuses to start.

One attack remains, stated rather than hidden. A process running as the same Unix account can
rewrite the staged inode *in place* — it owns the file, so it can lift `0500`, write, and restore
the mode. Pure Node cannot prevent that (`execveat` on a descriptor is not reachable, and an
in-memory copy cannot be `execve`d). The tool therefore re-reads the descriptor after the child
exits and, when the bytes are no longer the verified ones, discards the run and refuses to act on
anything it printed: the upgrade fails closed instead of trusting a compromised run. That attacker
can equally rewrite `apply-release.mjs` or the tool itself, so it is outside this tool's threat
model — within the model above, the upgrade is safe to run, and no stronger claim is made.
