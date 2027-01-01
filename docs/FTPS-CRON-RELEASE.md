# FTPS + cron release path (host setup)

This is the one-time setup that lets the approved publish workflow reach production on a host
**without SSH**. Read [APPROVED-PUBLISHING.md](APPROVED-PUBLISHING.md) first for the operator flow.

## Why the split exists

| Path | Who can write it | What happens there |
| --- | --- | --- |
| `/home/xdars/xdars-deploy` | the FTP account (chrooted) and the cPanel user | GitHub Actions uploads a release here; the agent writes its signed `deployed.json` mirror here |
| `/home/xdars/xdars-deploy-agent` | the cPanel user only — **outside the FTP chroot** | the agent program, its **signing key**, its state, reports, work area and lock |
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
├── state-signing.key     the Ed25519 key that signs the state (chmod 600, never leaves this directory;
│                         presence on the host is NOT confirmed — see below)
├── release-signing.pub   the public half of the workflow's release key: what makes a package production-eligible
├── state.json            the signed deployment state — authoritative, never read over FTP
├── reports/              one JSON report per run, kept for audit
├── work/                 extraction and backup scratch, removed after every run
├── lock                  present only while a run is in progress
└── agent.log             the cron redirect
```

This is the layout the host **has**. The installed agent is **`2.1.0`** (`MANIFEST_FORMAT = 2`), and
the read-only `--preflight` on the host was reported passing — see *The host's recorded state* just
below for what that does and does not establish. `release-signing.pub` and `state-signing.key` are
listed because the format-2 agent reads them; this document records what was observed about them
and nothing more.

### The host's recorded state

The host is not a laboratory: some of these steps have been executed on it. This table is the one
record the host documents quote, so an operator reads the same facts everywhere.

| Item | Recorded state | How it was recorded |
| --- | --- | --- |
| Installed agent | **`2.1.0`**, `MANIFEST_FORMAT = 2` | operator, read-only on the host (`--version`, `sha256sum`, `grep MANIFEST_FORMAT`) |
| Host `--preflight` | **reported passing** — `"ok": true`, no blocking problem | operator, on the installed `2.1.0` |
| Release cron | **enabled** — `*/5 * * * *` runs the installed agent, so a package the workflow uploads is applied on the next tick, within about five minutes. A normal release needs no manual agent run and no FTP upload by the operator | operator |
| `release-signing.pub` | **not asserted in this repository.** Which key is installed (`keyId`/fingerprint) is not recorded here | — |
| `RELEASE_PROVENANCE_KEY` (repository secret) | **not asserted.** Whether it exists, and whether it holds the private half of the installed public key, is unverified — the repository cannot read its own secrets | — |
| `state-signing.key` → `STATE_SIGNING_PUBLIC_KEY` | the agent needs the key to sign its state; its public half is not recorded here, so whether the repository variable matches it is **unconfirmed** | — |
| Signed `state.json` | authoritative; **never edited by hand** — the signature covers the exact bytes, so a hand edit makes the state untrusted | rule, not an observation |

Two consequences, and they are the two things an operator must not get wrong:

- **The upgrade is done; do not redo it.** Installing the agent again, or generating a new release
  key "to be sure", replaces a working install and — for a new key — invalidates every package
  signed with the old one. What remains is confirmation and the first publish, not installation.
- **The key material is a separate question from the agent.** A passing `--preflight` says nothing
  about GitHub: it cannot tell whether `RELEASE_PROVENANCE_KEY` exists or holds the private half of
  the key the host has. That is an owner check
  ([`HOST-AGENT-OWNER-EXECUTION.md`](HOST-AGENT-OWNER-EXECUTION.md) step 3), and it is not implied
  by the agent being upgraded.

### The signed baseline

`/home/xdars/xdars-deploy/deployed.json` is a **mirror** the agent writes for the workflow to read
back over FTP (the workflow cannot read `state.json`, which is outside the chroot). That mirror sits
inside the FTP chroot, so **the FTP account can rewrite it**. It is therefore never trusted because
it parses: the agent signs it, and the workflow only uses a baseline when the signature verifies
with a public key it already holds.

The signed document is:

```json
{
  "format": 2,
  "algorithm": "ed25519",
  "keyId": "<sha256 of the public key, 64 hex>",
  "payload": {
    "sequence": 7,
    "stateId": "<128-bit random hex>",
    "issuedAt": "2026-…Z",
    "agent": "/home/xdars/xdars-deploy-agent",
    "deployedSha": "<40 hex>",
    "deployedAt": "2026-…Z",
    "deployedSequence": 6,
    "deployedRun": "<run id>/<attempt>",
    "previousDeployedSha": "<40 hex>",
    "previousDeployedSequence": 5,
    "lastResult": "applied",
    "lastCommit": "<40 hex>",
    "lastWorkflowRun": "<run id>/<attempt>"
  },
  "signature": "<base64 Ed25519 signature over the canonical JSON of payload>"
}
```

The signature covers the canonical JSON of `payload` (keys sorted at every level), so the signer and
every verifier agree on the exact bytes. `keyId` is the sha256 of the signing key's public half: a
state signed by any other key is refused even when it is otherwise well formed. `sequence` (a
monotonic counter), `stateId` (random per write), `issuedAt`, `deployedRun` and the
`previousDeployedSha`/`previousDeployedSequence` pair are what make a replayed, ambiguous or
truncated state detectable.

The workflow verifies all of that with `tools/verify-deployed-state.mjs` and the trusted
public key, then matches it to the newest confirmed publish attempt. A green publish job counts
normally. A failed or cancelled attempt counts only when the signed `deployedRun`/`deployedSha`
pair names that exact attempt and commit, and GitHub confirms the owner-validation job plus successful
exact-commit CI, package validation and FTPS upload steps for that attempt. The validation job exists
to prove the owner dispatch and exact SHA; a skipped, incomplete or merely failed attempt is never
an anchor. A run whose evidence GitHub cannot provide stays unconfirmed and makes the baseline fail
closed. Only then does `deployedSha` become the baseline the migration gate diffs against. A missing, forged, truncated, replayed, self-contradicting or unsigned mirror is "no
baseline", and the gate then treats the release as **High Risk**.

The state also carries the host's `environment` (from `CMEC_ENV`), and the workflow states the one
it expects: `publish.yml` passes `--environment production` to both of its
`tools/verify-deployed-state.mjs` invocations (baseline and gate). A state that is validly signed
but names another environment — a staging host's state copied into the production chroot — is not a
baseline here, and the release is treated as High Risk. **The first publish after this check was
enabled is High Risk once**, because a `deployed.json` written before the host set `CMEC_ENV` has
no `environment` field; the release that writes the first state with the field restores the
baseline. A staging host that verifies its own state passes `--environment staging`.

**The private key never leaves the agent root.** Only the public `keyId` and the signature are
written into the staging root, and the agent refuses to run (exit code 2) when the key is missing,
is inside the FTP chroot, is readable by group or other, or is not an Ed25519 key.

The agent enforces this split itself. `agentContainmentProblem()` compares the real paths and the
process refuses to start (exit code 2) when:

- the program file is inside the staging root,
- `CMEC_AGENT_ROOT` is inside the staging root, or
- the staging root is inside the agent root.

## Release provenance (manifest format 2)

The staging directory is writable by the FTP account, so **nothing inside a package can prove where
that package came from**: `workflow`, `workflowRun`, or an `ownerApproved: true` field are just bytes
an upload can write. That was audit finding P0-1: the staging dry run uploaded into the same
`incoming/<sha>` directory the production cron reads, and an agent that only checked the archive
would have applied it.

Where this actually stands matters, so it is stated in four separate states rather than one:

| State | Status |
| --- | --- |
| **1. Code implemented** | `tools/package-cpanel-release.mjs` signs a production manifest, `deploy/cpanel/agent/apply-release.mjs` verifies it, and `publish.yml` refuses to build a production package without `RELEASE_PROVENANCE_KEY`. **Merged into `main`** at `fde526c` (PR #85). |
| **2. CI verified** | `tests/ftps-release.test.js` runs the real packager and the real agent against throwaway directories: unsigned, mis-signed, replayed, mis-channelled, tampered and staging packages are all refused, and a valid production package is applied. This proves the code's rules on `main`, **not** the host. |
| **3. Workflow isolation active** | The staging dry run on `main` is local-only — no repository secret, no upload client, no remote path. It holds no FTP credential and cannot write to the production staging area. |
| **4. Production activation** | **Partially done.** The format-2 agent (`2.1.0`) **is installed on the host** and its `--preflight` was reported passing, so the host can now read a format-2 package and refuse a staging or unsigned one. What is **not** recorded: which release key is installed and whether `RELEASE_PROVENANCE_KEY` holds its private half, and any publish verified end to end. See *The host agent: what is done and what remains* below. |

Read the rest of this section as a description of the **code on `main`** and of what the installed
agent enforces. The workflow-isolation half is in force on `main` today; the host-side half is in
force on the host as far as the agent goes — the installed `2.1.0` understands manifest format 2 and
refuses a staging, unsigned or foreign package before it reads the archive. What has not been
recorded is the key identity behind that signature check and a publish carried through end to end,
so treat the provenance gate as **installed but not yet proven on the host**.

The audit finding is therefore addressed on two independent levels:

1. **The staging dry run no longer uploads anything** (see *Staging dry run: local validation only*
   below). It holds no FTP credential, installs no upload client, and cannot write to the production
   staging area, a pending production package, manifest or report. This level is active on the PR
   branch and on `main` only once this PR is merged.
2. **The host applies only a signed package** — implemented, CI-verified, and **installed on the
   host** as agent `2.1.0`. The boundary is a signature, not a field:

- `publish.yml` signs every manifest it builds (Ed25519) with `RELEASE_PROVENANCE_KEY`, a repository
  secret that exists only in that workflow's **owner-gated publish job**.
- The signed payload names the schema, the `production` channel, the repository and its owner, the
  workflow file, the `workflow_dispatch` event, `refs/heads/main`, the commit, the run id and
  attempt, the actor **and** the triggering actor (both must be the repository owner), the archive
  digest, `issuedAt`, and the digest of the manifest itself.
- The agent verifies that signature with the public half installed next to it
  (`release-signing.pub`, outside the FTP chroot). A package is refused when the signature, any
  field, the archive digest or the manifest digest disagrees.
- A package from any other producer — the local staging dry run included — is on the `staging`
  channel and carries no signature, because no other workflow receives the key. The agent refuses it
  on the channel alone, before it reads the archive — exactly as it refuses a format-1 (unsigned)
  manifest. There is no fallback, no override flag and no "trust this once" input.

A production manifest (format 2) looks like this:

```json
{
  "format": 2,
  "channel": "production",
  "commit": "<40 hex>",
  "workflowRun": "<run id>/<attempt>",
  "archive": { "name": "release.tar.gz", "sha256": "<64 hex>", "size": 12345 },
  "fileCount": 812,
  "files": [ "…" ],
  "provenance": {
    "format": 1,
    "algorithm": "ed25519",
    "keyId": "<sha256 of the public key, 64 hex>",
    "payload": { "…": "the signed statement described above" },
    "signature": "<base64 Ed25519 over the canonical JSON of payload>"
  }
}
```

A staging package is the same body with `"channel": "staging"` and **no** `provenance` key.

The signature binds the archive: `payload.archiveSha256` and `payload.manifestDigest` (the sha256 of
the canonical manifest without its provenance block) are inside the signed payload, so a re-hashed
archive, an edited file list, a different commit or a different run id all break verification. A
signed package is also refused once it is older than `CMEC_RELEASE_MAX_AGE_MS` (default seven days),
so an old, validly signed package cannot be replayed to roll production back.

### Two keys, opposite directions

| Key | Generated where | Private half | Public half | Signs |
| --- | --- | --- | --- | --- |
| `state-signing.key` | on the host | agent root, `600` | `STATE_SIGNING_PUBLIC_KEY` repository variable | the deployed state (host → workflow) |
| `release-signing.key` | offline, trusted machine | `RELEASE_PROVENANCE_KEY` repository secret | `release-signing.pub` in the agent root | the release manifest (workflow → host) |

The two keys never travel together and are never the same key: the host can prove what it deployed,
the workflow can prove what it published.

### The host agent: what is done and what remains

The step-by-step procedure, the version to expect, the safe way to check the installed key's
`keyId`/fingerprint and the rollback path live in
[`HOST-AGENT-UPGRADE-CHECKLIST.md`](HOST-AGENT-UPGRADE-CHECKLIST.md). The status below is the short
version of the same record.

| Step | State |
| --- | --- |
| 1. Release key generated offline, private half in `RELEASE_PROVENANCE_KEY` | **not recorded here.** The repository cannot read its own secrets; the owner confirms it |
| 2. `release-signing.pub` installed next to the agent, `644`, outside the FTP chroot | **not recorded here.** Which key is installed (`keyId`/fingerprint) is an owner check — a passing `--preflight` does not identify it |
| 3. `apply-release.mjs` replaced with the format-2 build, `chmod 700` | **done** — agent `2.1.0`, `MANIFEST_FORMAT = 2` |
| 4. `--version` / `--preflight` on the new build | **done** — the contract reports `manifestFormat: 2` and the preflight was reported passing |
| 5. `--dry-run` on the installed build | **not recorded as done.** It takes the lock, and the enabled cron takes it every five minutes, so time the run between ticks (`pgrep -af apply-release.mjs` prints nothing) |
| 6. First publish, owner-dispatched | **not done** — nothing publishes without that explicit dispatch |

**Do not repeat steps 3 and 4.** The install is recorded as done; re-uploading the program or
generating a fresh release key to "make sure" would replace a working agent and, for a new key,
invalidate every package signed with the old one. What remains is confirmation (steps 1–2), one
command (step 5) and the owner's dispatch (step 6).

What the installed agent already does, and why the upgrade mattered: a format-2 package is accepted,
and a format-1 (unsigned) or staging package is refused before its archive is read (`rejected`). The
dry-run bypass is therefore closed on the host itself, not only in the workflow.

Until the key identity is confirmed and step 6 succeeds, treat production publishing as unavailable —
not as "probably fine". The enabled cron does not change that: it applies only a package the owner's
dispatch caused the workflow to upload, and only once the key identity is confirmed.

## Staging dry run: local validation only

`.github/workflows/staging-dry-run.yml` builds the cPanel runtime tree and the release package on the
GitHub Actions runner, and validates that package **on the runner**. It uploads nothing.

What it does:

1. `deploy/cpanel/build.sh` builds the runtime tree.
2. `tools/package-cpanel-release.mjs --channel staging` packs the tree, the archive and the manifest
   (format 2, `staging` channel, no provenance block).
3. `tools/validate-release-package.mjs` re-reads the package in fixed stages, and each stage gates
   the next: manifest format and channel, commit, archive name, digest and size, archive members (no
   links, no traversal, no special files), then exact agreement between the archive and the manifest
   file list. Only when every one of those passes is the archive unpacked, into a fresh temporary
   directory, and every extracted path, digest and size checked.

   The ordering is the point. Unpacking is the only step that writes an attacker-controlled archive
   to disk, so an archive that inspection has already refused — a symbolic link, a special file, a
   path that leaves the release root — is never handed to `tar`, and no file is hashed out of a tree
   the validator refused to trust. A package that fails its digest, its size or the file-list
   agreement is likewise never unpacked. `tests/ftps-release.test.js` proves that with a recording
   `tar` wrapper: on a refused package the extraction command is not invoked at all.

   It writes nothing outside the package directory it was given, and the temporary directory it
   extracts into is removed on success and on failure.
4. The result is reported in the GitHub Actions job summary.

The isolation boundary is credentials and code, not a directory name:

- the workflow references **no repository secret** at all — no `FTP_*`, no `RELEASE_PROVENANCE_KEY`;
- it installs no upload client (`lftp` is gone) and has no step that opens a connection to a host;
- it never names or creates anything under the production `incoming/` tree, so it cannot overwrite a
  pending production package, manifest or report, or make the agent refuse one.

`tests/ftps-release.test.js` pins that: the workflow must contain no secret reference, no upload
client, no remote verb and no `incoming/` path, and a local dry-run validation leaves a populated
production staging tree byte-for-byte unchanged.

**What it does not prove.** This is a packaging/validation dry run, not a host-side deployment test.
It does not exercise the real agent, the cron tick, the health probe, the Passenger restart, a
rollback, or FTP transport — those run only in an approved `publish.yml` publish, which is the only
workflow that holds FTP and release-signing credentials. A host-side staging rehearsal would need a
genuinely separate staging destination (its own FTP account, or an isolated remote root the
production agent and its credentials cannot reach). None is configured, so none is claimed.

## One-time setup in cPanel

1. **Confirm the staging directory** exists and is the FTP account's root:
   `File Manager → /home/xdars/xdars-deploy`. If the FTP account's root is a different directory,
   every path below changes with it — the workflow writes to `incoming/<commit>/` relative to that
   root, and the agent reads `CMEC_STAGING_ROOT` (default `/home/xdars/xdars-deploy`).

2. **Install the agent outside the FTP chroot** (once, and again only when the release format
   changes) — **already done on this host: `2.1.0`, `MANIFEST_FORMAT = 2`.** Re-read the installed
   digest to confirm it; do not re-upload it. The procedure, for a host that does not have it yet:
   - In File Manager create `/home/xdars/xdars-deploy-agent/` — a **sibling** of the FTP root, not
     a subdirectory of it.
   - Upload `deploy/cpanel/agent/apply-release.mjs` from this repository into it.
   - Set its permissions to `700`.
   - Confirm the FTP account cannot see it: logging in over FTP must list only the staging root,
     never `xdars-deploy-agent`.

   The agent is deliberately *not* downloaded by the workflow: an FTP account that could rewrite the
   program that runs as the user would defeat the point of validating the package. Keep it out of
   `incoming/`, and never place it inside the FTP root.

3. **Generate the state signing key** (once; keep it for the life of the host). It lives next to the
   agent, **outside** the FTP chroot, and must never be uploaded, copied into `incoming/`, or pasted
   anywhere. **Check before you generate:** if `state-signing.key` already exists — or a
   `state.json` does — a second key is the wrong move, because it orphans the state the workflow
   trusts. Confirm the existing key instead, and generate one only on a host that has neither:

   ```sh
   cd /home/xdars/xdars-deploy-agent
   openssl genpkey -algorithm ED25519 -out state-signing.key
   chmod 600 state-signing.key
   openssl pkey -in state-signing.key -pubout -out /tmp/state-signing.pub
   cat /tmp/state-signing.pub      # copy this value, then delete the temporary file
   rm -f /tmp/state-signing.pub
   ```

   - The **private key** stays at `/home/xdars/xdars-deploy-agent/state-signing.key`, mode `600`. The
     agent refuses to start if the file is missing, is inside the FTP root, is readable by group or
     other, or is not Ed25519.
   - The **public key** goes into the GitHub repository as the variable
     `STATE_SIGNING_PUBLIC_KEY` (**Settings → Secrets and variables → Actions → Variables → New
     repository variable**). It is public, so a variable — not a secret — is enough. Without it the
     workflow has no trusted key and every release is treated as High Risk.
   - To rotate the key, generate a new pair, replace the file on the host, and update the variable in
     the same maintenance window. The first release after a rotation is High Risk by design, because
     the mirror was signed by the old key.
   - Never put the private key in GitHub, in a release, in `deployed.json`, or anywhere under
     `/home/xdars/xdars-deploy`.

4. **Confirm the Node.js binary.** The cron job runs the agent with CloudLinux's alternative
   Node.js 24 build, not the application's `nodevenv`:
   ```sh
   /opt/alt/alt-nodejs24/root/usr/bin/node --version
   ```
   It must print `v24.x`. Use that absolute path in every agent command below, the cron entry
   included.

5. **Check the cron job** in **Cron Jobs → Add New Cron Job** — **already enabled on this host**, and
   it runs the entry below every five minutes. A normal release therefore needs **no manual agent run
   and no FTP upload by the operator**: the owner dispatches the workflow, it uploads into
   `incoming/<commit>/`, and the next tick applies the package — within about five minutes of its
   arrival. A pending package never waits for the owner to enable anything, and nothing is applied
   except a package the workflow itself uploaded.

   | Field | Value |
   | --- | --- |
   | Common settings | `Every 5 minutes` (`*/5 * * * *`) |
   | Command | `CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs >> /home/xdars/xdars-deploy-agent/agent.log 2>&1` |

   `CMEC_ENV=production` is part of the command, not an optional extra: the agent refuses a real
   release without it (exit code `2`, nothing applied, no `report.json`), because a signed state
   that does not name its environment cannot tell a production host from a staging one. The value
   is the host's own identity — the same `CMEC_ENV` the application runs with
   (see `docs/ENVIRONMENT-VARIABLES.md`).
   It is a fixed word, not a secret, so it is safe in the command line and in `agent.log`.

   `CMEC_HEALTH_BASE_URL` is in the command for the same reason, and **the agent has no default for
   it**: the 1.x build baked `https://exam.xdars.ir/api/v1` in, and 2.0.0 removed that fallback
   deliberately — a host that does not state its own target must not be certified against
   Production's health. A real release without it exits `2` before it copies anything, and the
   read-only `--preflight` reports the same thing as a blocking `health-url` problem. On this host
   the value is the address above; a staging host sets its own.

   **A staging host uses `CMEC_ENV=staging`** and must also point the health probe at its own API:

   ```
   CMEC_ENV=staging CMEC_HEALTH_BASE_URL=https://<staging-host>/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs >> /home/xdars/xdars-deploy-agent/agent.log 2>&1
   ```

   The redirect keeps a log next to the agent; without it cPanel mails the output to the account.
   Nothing else belongs in the command: every credential the agent needs comes from its key file
   and the defaults in the table below, never from the command line or the log. The two variables
   that are in the command are the host's own identity and its own health target — fixed values,
   not secrets.

6. **Smoke-test it** before the first real publish. With a release already sitting in
   `incoming/<commit>/`, run the command once by hand from **Terminal** (or wait for the next cron
   tick) with `--dry-run` appended — the same environment prefix as the cron entry, so the smoke
   test exercises the real invocation:

   ```
   CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 /opt/alt/alt-nodejs24/root/usr/bin/node /home/xdars/xdars-deploy-agent/apply-release.mjs --dry-run
   ```

   It **takes the lock** (`--version` and `--preflight` do not), so a cron tick and a hand run
   never overlap; with nothing in `<staging>/incoming` the run prints **nothing at all** and exits
   `0`. A dry run validates the manifest, the checksums and every archive member, then writes
   `report.json` with `"result": "dry_run"` **without touching the application root**. A `dry_run`
   report is never a publish and never a success: the workflow only accepts `applied` or `noop`, and
   the next real run still applies the release (a dry-run report does not mark it done).

7. **Take one backup** of the application root before the first publish (cPanel → Backup, or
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

It refuses to run at all (exit code `2`, nothing applied, no report) when it cannot publish a state
the workflow is allowed to trust:

- the signing key is missing,
- the signing key is inside the FTP staging root,
- the signing key is readable or writable by group or other (it must be `600`),
- the signing key is not an Ed25519 private key.

### Symbolic links

Before a backup, a write, a rename or a delete, the agent walks **every component** of the target
path from the application root down to the file. A symbolic link anywhere on that walk — a parent
directory, an intermediate directory, or the target itself — aborts the operation instead of
following it, so a release can never be written through a link that points outside
`/home/xdars/xdars`. Missing directories are created one level at a time, and each one is re-checked
right after it is created.

It also holds a lock so two cron runs can never apply a release at the same time. The lock records
its owner's pid: a lock whose process is gone is taken over immediately, while a lock held by a
live run is never taken over, however old the file is — `CMEC_LOCK_STALE_MS` only decides when the
next run prints a warning. A lock that carries no readable pid is never taken over; it is left for
an operator (see `docs/HOST-AGENT-UPGRADE-CHECKLIST.md` §5).

## Applying, verifying, rolling back

The archive is first copied out of the FTP-writable `incoming/` directory into
`work/<commit>-<run>/release.tar.gz` inside the agent root. Every check — the size, the sha256, the
member inspection and the extraction itself — runs against that private copy, so a file swapped in
the staging directory after the upload cannot change what is applied: the bytes that are verified
are the bytes that are unpacked.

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
   **A rollback is files only.** It runs no SQL: a migration applied before this release stays
   applied, one that was never applied stays pending, and the previous commit is then served
   against the newer schema. The schema does not follow the files back
   (`docs/MIGRATION.md` §1.4.1 and §1.5).
7. On success: delete the archive (the manifest and report stay for audit) and write the signed
   `state.json` and the signed `deployed.json` mirror.

`state.json` is authoritative, lives outside the FTP root, and holds exactly the signed document
shown under [The signed baseline](#the-signed-baseline). The mirror is byte-for-byte the same
document, so the workflow reads one signed payload and verifies it with the public key it already
holds.

## The health check

A release is proven live by asking the running API, so the probe has to be trustworthy in both
directions: it must not certify the previous process, and it must not blame the release for a
configuration typo.

1. **Before anything is written**, `CMEC_HEALTH_BASE_URL` must reach this API on both routes the
   release is certified on. `GET <base>/health` has to answer `200` with the `Xdars API` health
   document, and `GET <base>/health/ready` has to be the API's own answer: a readiness route the
   API does not serve (a JSON `404`) or an answer that did not come from the API at all (a
   document-root or web-server page, whatever its status — `200` included) ends the run `failed`
   with `files: 0` and the application root untouched, so a wrong URL costs one refused run instead
   of a full apply and a rollback. The API's own JSON `5xx` is tolerated here: that is a dependency
   being down, not a wrong URL, and the post-restart probe decides whether the release is live.
   This preflight asks the release that is serving **now**, so it never depends on the commit being
   released reporting itself.
2. **After the restart** the probe asks `<base>/health/ready` and then `<base>/health`, backing off
   until `CMEC_HEALTH_TIMEOUT_MS` runs out. Only `200` from readiness counts, and a production
   release is `applied` only when `/health` reports `deployedCommit` equal to the commit just
   applied. That is the proof that the new process is the one serving: the previous release does
   not report a commit at all.
3. **The answer is classified**, because a `404` means two very different things:
   - JSON `404` — the API is up and does not serve the route. The URL or the release is wrong, so
     the probe stops at once instead of waiting out the window;
   - plain-text/HTML `404` — the web server or the document root answered because Passenger is not
     serving the application (starting, or crashed), so the probe keeps waiting;
   - `502`/`503`/`500` without a JSON body — the application is not serving; same treatment, and
     the body is kept as the startup error.

A failed probe is reported with its evidence, never with a bare status code:

| Field | Meaning |
| --- | --- |
| `health.url` | the exact URL that was asked, after normalisation — on a failed preflight it names the route that answered wrongly (`…/health/ready`) |
| `health.attempts`, `health.waitedMs` | how many times it asked, and for how long |
| `health.lastStatus`, `health.lastClass` | the last HTTP status, and who answered: `not-the-api`, `not-serving`, `api-route-missing`, `api-error`, `stale-commit`, `no-commit`, `unreachable` |
| `health.lastBody` | the first 400 characters of that answer |
| `startupError` | the answer itself when it looks like a startup failure, so `report.json` carries the reason the process did not come up |
| `health.deployedCommit` | on success, the commit the API reported — the workflow checks it against `GITHUB_SHA` |
| `recovery`, `recoveryOk` | the probe run after a rollback, which demands the commit that was live **before** the attempt — a green answer from some other process is not a recovery |
| `rollbackFailed`, `critical` | `true` when a restore step failed, so the tree may be neither release; the run is reported as critical, not as a clean rollback |
| `recoveryBackup` | on a critical rollback only: the directory that still holds the previous bytes, kept instead of deleted with the work directory |

The earlier rollbacks reported nothing but `readiness answered 404`, so **the cause of those runs is
not proven**. Two mechanisms produce exactly that line, and the agent now either removes or
distinguishes them: a probe URL built by concatenation (`…/api/v1//health/ready`, which the API
answers with its own `404` — a defect in `2.0.0`, reproduced in
`tests/cpanel-release-smoke.test.js`, though whether the cron line on this host carried the trailing
slash during those runs has not been read), and a host answering for an application that is not
serving. Because the report carries the URL, the attempt count, the answer class and the first 400
characters of the answer, the next failed run names which one it is instead of leaving a status code
to interpret.

## Rollback, recovery and the no-op rule

- **A rollback restores and then proves.** Replaced files come back from a byte copy, files this
  release added are removed, files it deleted are restored, and `.release-manifest.json` and
  `.deployed-sha` are put back byte for byte — including the "was absent" case. The restart is then
  re-touched and the probe demands the commit that was live before the attempt, so `recoveryOk`
  means the previous release is serving again, not that something answered `200`.
- **A rollback that cannot finish is critical.** Every restore step is attempted even when an
  earlier one failed. If any of them did, the report carries `rollbackFailed: true`,
  `critical: true` and `recoveryBackup` — the work directory is **kept** for exactly that case,
  because those bytes are the only way back — and the run exits non-zero.
- **A no-op needs the tree, not just the marker.** `.deployed-sha` is written before the restart, so
  a run that dies mid-apply leaves it naming a release whose files are only partly in place. A
  re-uploaded commit is therefore a `noop` only when every file in the manifest is on disk with its
  exact size and SHA-256; otherwise the package is applied again, which converges the tree. A run
  interrupted during a rollback is caught by the same rule.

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
| `xdars-deploy-agent/state.json` | the signed state: deployed commit, sequence, chain and last result |
| `xdars-deploy-agent/state-signing.key` | the Ed25519 signing key, `600`, never readable over FTP |
| `xdars-deploy-agent/agent.log` | one JSON line per run that did something, plus errors |
| `xdars-deploy-agent/lock` | present only while a run is in progress |
| `deployed.json` | the signed mirror the workflow verifies before it uses a baseline |

Each report carries the commit, the workflow run, the time, the number of files
applied/removed/restored, the health probe result, and the previous commit when a rollback happened.

Housekeeping: an applied release leaves only its `manifest.json` and `report.json` (a few KB) in
`incoming/<commit>/`; the archive is deleted. Delete old `incoming/<commit>/` directories from File
Manager whenever convenient — they are never re-read once a report exists.

### The read-only diagnostic

`--diagnose` answers "what does this host think it is running?" without taking the lock, writing a
file, touching `tmp/restart.txt` or applying anything, so it is safe while a release is pending or
while Passenger is serving:

```sh
CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 \
  /opt/alt/alt-nodejs24/root/usr/bin/node \
  /home/xdars/xdars-deploy-agent/apply-release.mjs --diagnose
```

It prints one JSON document and exits `0` when everything it read agrees with everything else, `1`
when it does not:

| Field | What it answers |
| --- | --- |
| `agent`, `roots` | the build (`version`, `manifestFormat`), the program path, and the three roots |
| `startup` | whether `deploy/cpanel/server.js` and `backend/dist/main.js` are in the application root, and — when `<app root>/current` exists — where it really points, which is the fact that decides whether Passenger runs the tree the agent writes |
| `lock` | present or not, the owner pid, and whether that process is alive |
| `state` | the signed state: sequence, `deployedSha`, `lastResult`, verified with the host key |
| `appRootMarker` | the commit `.deployed-sha` says is deployed |
| `releases` | every staged directory: commit, channel, whether its archive is still there, its report result |
| `health` | the classified answer of `/health` and `/health/ready`, plus the `deployedCommit` the API reports |
| `verdict` | `ok`, and `problems` naming each disagreement — e.g. "the API reports X while `.deployed-sha` says Y: the process answering is not the tree on disk" |

It prints no secret: no environment value, no key material, no `.env` content.

## Environment overrides

Set these in the cron command only if the host differs from the defaults — except the two marked
**no default — required**, which every cron command on this host must carry:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMEC_ENV` | **no default — required** | the host's release identity: `production` on this host, `staging` on a staging host. A real release without it is refused (exit code `2`, nothing applied, no report); an unknown value is refused too. A `--dry-run` may omit it, but then no state is signed |
| `CMEC_APP_ROOT` | `/home/xdars/xdars` | the application root |
| `CMEC_STAGING_ROOT` | `/home/xdars/xdars-deploy` | the FTP root the workflow uploads to |
| `CMEC_AGENT_ROOT` | `/home/xdars/xdars-deploy-agent` | the agent directory — must stay outside the FTP root |
| `CMEC_STATE_KEY_FILE` | `<agent root>/state-signing.key` | the Ed25519 key that signs the state — must stay outside the FTP root |
| `CMEC_RELEASE_PUBLIC_KEY_FILE` | `<agent root>/release-signing.pub` | the public half of the workflow's release key. Without it every production package is refused (the agent says so in the report) |
| `CMEC_RELEASE_REPOSITORY` | `hajpersh-lgtm/classmanager-exam-center3` | the only repository whose signed packages this host applies |
| `CMEC_RELEASE_MAX_AGE_MS` | `604800000` (7 days) | how old a signed package may be before it is refused as a replay |
| `CMEC_HEALTH_BASE_URL` | **no default — required** | where the health probe goes. 1.x defaulted to `https://exam.xdars.ir/api/v1`; 2.0.0 has no fallback on purpose, so a real release without it is refused (exit code `2`) and `--preflight` reports a blocking `health-url` problem. On this host: `https://exam.xdars.ir/api/v1`. 2.1.0 resolves it with `URL` and ignores trailing slashes, so `…/api/v1/` probes `…/api/v1/health/ready` and not `…/api/v1//health/ready` (which the API answers with its own 404); a value that already names a health endpoint is refused |
| `CMEC_HEALTH_TIMEOUT_MS` | `90000` | how long to wait for readiness after a restart. The probe backs off (interval, ×1.6, capped at 15 s, with jitter), so a cold Passenger worker is waited out rather than hammered. The same window bounds the probe that runs **before** a release is applied |
| `CMEC_HEALTH_INTERVAL_MS` | `3000` | the first poll interval; each further attempt waits 1.6× longer |
| `CMEC_RESTART_FILE` | `<app root>/tmp/restart.txt` | Passenger restart trigger |
| `CMEC_LOCK_STALE_MS` | `1800000` | a warning threshold only: a lock held longer than this is reported, never taken over — a lock is stale only when its owner pid is gone |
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
   first one whose API reports `deployedCommit`. A production package that cannot report it is
   refused before anything is applied (`rejected`), because readiness alone would certify whichever
   process answered — possibly the previous release. A staging package keeps the lenient probe.
5. **The agent is installed by hand — and that install is done.** Agent `2.1.0` (manifest format 2)
   is on the host and its `--preflight` was reported passing. It still does not update itself, so a
   future contract change needs the same hand install; until it happens an older agent refuses every
   package the workflow builds. Publishing is blocked in that gap, not silently unsafe.
6. **The health probe leaves the host.** It uses the public URL, so the host must be able to reach
   its own domain. If outbound HTTPS is blocked, set `CMEC_HEALTH_BASE_URL` to a URL that resolves
   locally and serves the same application.
7. **The FTP certificate must verify.** The workflow verifies the certificate and the hostname. If
   TNTcloud's certificate is issued for the server's own name, set the repository variable
   `FTP_TLS_HOST` to that name; verification is never disabled.
8. **`deployed.json` is writable over FTP — and that is why it is signed.** The agent never reads
   the mirror, so nothing written there can change what gets applied. It can only feed the workflow's
   risk report, which is exactly the place a wrong value would hurt: a hand-written file could claim
   the target commit is already deployed and hide a migration change. The Ed25519 signature (with a
   key the FTP account cannot reach), the `sequence`/`stateId`/`issuedAt` fields, and the requirement
   that the state name the newest confirmed publish attempt (with failed attempts accepted only when
   the exact signed `deployedRun`/`deployedSha` pair and owner-gated successful upload steps agree)
   all close that hole: an edited, truncated, replayed or unsigned mirror is "no baseline", which is
   High Risk, never low risk. The baseline must also still be an ancestor of the published commit.
   The migration gate reads the same way: if the `git diff` of the migration files against that
   baseline fails, the change set is unknown and the gate stays closed — a failed diff is never an
   empty one.
9. **A key rotation costs one High Risk release.** The mirror is signed by the key that was installed
   when it was written, so the first release after a rotation cannot be authenticated. Run it with
   `migration_preapproved` checked (after verifying migrations by hand) and the next state is signed
   with the new key.
10. **The first publish is High Risk once.** The host has no authenticated baseline yet — no release
    has been applied, so there is no signed state for the workflow to verify. That is the expected
    fail-closed result, not a defect: run that publish with `migration_preapproved` checked after
    verifying migrations by hand, and the state it writes becomes the baseline the next release can
    be low risk against.
11. **The baseline is tied to a successful workflow run, not to the files alone.** A release applied
    by hand, or one whose run ended red after the agent had already applied it (for example the
    workflow timed out waiting for `report.json`), leaves a signed state naming a run GitHub does not
    record as successful. The next publish is then High Risk until a publish run succeeds and rewrites
    the state. That is deliberate: an unattributable baseline is not a baseline.
12. **The staging dry run does not test the host.** It builds and validates a package on the runner
    and uploads nothing, so it cannot tell you whether the host agent applies a release, whether the
    cron runs, or whether FTP works. Those are covered only by a real `publish.yml` publish (and, on
    a host-side rehearsal, only if a separate staging destination exists — none does today). The
    package it builds is on the `staging` channel and unsigned, so even if it were copied into the
    production staging area the agent would answer `rejected`.
13. **On the installed format-2 agent, the provenance gate is the only way in.** No environment
    variable, workflow input or manifest field makes an unsigned package eligible. If
    `release-signing.pub` is missing, unreadable or from another key, every production release is
    refused with a report that says exactly that. This describes the rules of the agent that is
    installed (`2.1.0`, on `main`); an older agent would refuse the same package for a blunter reason,
    by not understanding format 2 at all. What the gate does **not** cover: it proves a package was
    signed by the key next to the agent, not that the repository secret holds that key's private
    half. That is the owner check in *The host's recorded state*.
14. **A replay inside the freshness window is still possible.** Someone with FTP write access can
    re-upload a package that was signed less than `CMEC_RELEASE_MAX_AGE_MS` ago, which would roll
    production back to that commit. The agent records the change in its signed state and the report
    shows it, but an offline signature cannot stop a replay of a genuinely signed package — the
    window is the limit. Lower it if a rollback risk matters more than tolerance for a slow publish.
15. **Anyone who can dispatch a workflow can still disrupt the release path.** A non-owner can
    dispatch the staging dry run — which now only builds and validates locally, so it reaches no
    host — and can rewrite the `deployed.json` mirror, which the workflow already treats as "no
    baseline" and therefore High Risk. Neither can apply code: they are denial-of-service and
    risk-report effects, not a path to production.
16. **The health check proves the code, not the schema — and since the registry migration, a
    skipped migration is a failed release rather than a silent drift.** A release reports `applied`
    when the restarted process answers `/health/ready` and names the new commit in
    `deployedCommit`. The probe never compares the release's migration files with what the database
    has recorded, so it cannot tell a current schema from a stale one. What it *does* notice is a
    process that does not start: the API reads `cmq_question_registry` during bootstrap
    (`backend/src/main.ts`, `signUnsignedRegistryRows()`), so a package published before
    `1700000004500-CmqQuestionRegistry` was applied throws
    `42P01: relation "cmq_question_registry" does not exist` before it listens. Readiness then never
    answers `200` — the web server answers for an application that is not serving — the run ends
    `rolled_back` with that text in `startupError`, and the files go back while the schema stays as
    it was. The agent cannot apply the migration for you (it never runs SQL), and it restarts inside
    the same run in which it replaces the files, so the migration must be applied **before the
    package is published**: running the migrations before the publish — and the
    `migration_preapproved` attestation that goes with it — stays mandatory, and it is now the
    difference between a release that serves and one that is rolled back.

## Readiness checklist before the first publish

Recorded state is marked **(done)**. Nothing marked done is repeated to "be sure": an agent
re-install or a fresh key replaces a working setup.

- [ ] `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`, `FTP_PORT` secrets set.
- [ ] **(done)** Agent `2.1.0` installed at `/home/xdars/xdars-deploy-agent/apply-release.mjs`,
      `chmod 700`, **not** visible over FTP. Re-read its digest instead of re-uploading it.
- [ ] **(done)** `--version` reports `manifestFormat: 2` and `--preflight` was reported passing.
- [ ] The installed release key is confirmed: `release-signing.pub` is `644`, **not** visible over
      FTP, and its `keyId`/fingerprint is the public half of the repository secret
      `RELEASE_PROVENANCE_KEY`. **Not recorded in this repository** — confirm it, do not generate a
      new key.
- [ ] `state-signing.key` exists at `600`, outside the FTP root, and its public half is the
      `STATE_SIGNING_PUBLIC_KEY` repository variable. **Not recorded in this repository.**
- [ ] `--dry-run` on the installed build: **not recorded as done.** The enabled cron takes the lock
      every five minutes, so time the run between ticks (`pgrep -af apply-release.mjs` prints
      nothing; a tick that wins prints `another run holds the lock; nothing to do` — retry); exit
      `0`, the output the actual `incoming/` contents call for, and `state.json` / `.deployed-sha`
      unchanged.
- [ ] **(done)** The cron entry is **enabled** (`*/5 * * * *`, the command in step 5). A package the
      workflow uploads is applied on the next tick, so there is nothing to enable before a release.
- [ ] `state.json` is left exactly as the agent wrote it. It is signed over its exact bytes, so a
      hand edit — a newer `sequence`, a different `deployedSha` — makes it untrusted, and the next
      publish is High Risk.
- [ ] `/opt/alt/alt-nodejs24/root/usr/bin/node --version` prints `v24.x`, and that is the binary
      the cron command names.
- [ ] A backup of `/home/xdars/xdars` exists.
- [ ] No migration file changed since the deployed commit, or the backup-and-apply-migration step is
      done and `migration_preapproved` is checked.

## Why a release can be rolled back with `readiness answered 404`

Run `49604889026/1` (commit `7984eb29`) applied 11 531 files and rolled back with
`health check failed: readiness answered 404`. The report carries nothing else — no probe URL, no
attempt count, no answer body — so **what that run hit is not established**.

Two facts bound the search. Both are laboratory results, not a reading of the host.

**The package is not a plausible cause.** Rebuilt from that same commit in a laboratory setting with
`deploy/cpanel/build.sh` and `tools/package-cpanel-release.mjs`, the tree holds 11 531 files — the
same count the host report shows — and a real `deploy/cpanel/server.js` process built from it
answers `/api/v1/health`, `/api/v1/health/live`, `/api/v1/health/ready` and `/api/v1/health/db`
with `200`. Nothing here was run on the host.

**A trailing slash in `CMEC_HEALTH_BASE_URL` reproduces exactly that failure.** `2.0.0` built its
readiness URL by string concatenation:

    `${CMEC_HEALTH_BASE_URL}/health/ready`

A base that ends in a slash — `https://exam.xdars.ir/api/v1/` — therefore produces
`/api/v1//health/ready`. The API answers that path with its own JSON 404
(`{"error":{"code":"NOT_FOUND",...}}`), so every attempt in the window fails identically and the
report can only say "readiness answered 404". The same call built `/api/v1//health` for the commit
probe, which is why `deployedCommit` looked like it was never reported.
`tests/cpanel-release-smoke.test.js` reproduces that double-slash 404 against a running release.

**What is not established: that the failed run used a base with a trailing slash.** The value the
cron line actually carried during run `49604889026/1` has not been read — neither that cron entry
nor the run's `agent.log` was inspected on the host — and the failure line is identical for a second
mechanism, a host answering for an application that is not serving (Passenger starting or crashed).
The trailing slash is a real defect in `2.0.0` that produces the observed line; it is not an
observed cause of that rollback. Settling it needs the operator to read the cron line and the run's
`agent.log`. From `2.1.0` on, the report carries the URL, the attempt count, the answer class and
the first 400 characters of the answer, so the next failure distinguishes the two instead of leaving
a status code to interpret.

What prevents it now, in the order it applies:

| Guard | Where | What it does |
| --- | --- | --- |
| URL normalisation | agent `2.1.0`, `healthUrl()` | builds the probe URL with `URL`, strips a trailing slash, and refuses a base that already names a health endpoint |
| pre-apply probe | agent `2.1.0`, `probeTarget()` | asks the target **before** a single file is replaced, so a wrong base fails with `files: 0` instead of an 11k-file rollback |
| package health surface | `tools/release-health-surface.mjs`, run by `publish.yml` before upload | the tree that is about to travel must serve `/health`, `/health/live`, `/health/ready`, `/health/db` and report `deployedCommit`, or it is never uploaded |
| package smoke test | `tests/cpanel-release-smoke.test.js`, CI `cpanel` job | builds the package, unpacks the tarball, runs `server.js`, probes every route under `/api/v1`, proves the commit after a restart, and drives a failing release through the real `applyRelease()` to prove the rollback restores and serves the previous commit |

The operator rule is unchanged, and now has a test behind it: state the API base with the `/api/v1`
prefix and **without** a trailing slash.

    CMEC_ENV=production CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1 \
      /opt/alt/alt-nodejs24/root/usr/bin/node \
      /home/xdars/xdars-deploy-agent/apply-release.mjs --preflight

The read-only `--preflight` on the installed `2.1.0` (already reported passing) checks the **shape**
of that value and prints the exact URL the probe will ask, so a trailing slash or a value that names
a health endpoint shows up there. It does not probe the target: `--diagnose` does that
(`health.probed`), and so does the pre-apply probe of a real release — the one that ends a wrong URL
with `files: 0` and `the release target is not answering at CMEC_HEALTH_BASE_URL` before any file is
touched.
