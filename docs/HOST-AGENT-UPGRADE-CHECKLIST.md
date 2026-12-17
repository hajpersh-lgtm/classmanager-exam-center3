# Host agent upgrade checklist (manifest format 2)

- **Installed host agent:** `2.1.0` (still installed; no host change is part of this PR)
- **Repository candidate:** `2.2.0` (fork-free gzip extraction; pending review and owner-approved host upgrade)
- **Manifest format:** `2` (release provenance) · **State format:** `2` (signed deployment state)
- **Applies to:** `/home/xdars/xdars-deploy-agent/apply-release.mjs` on the cPanel host
- **Production host:** agent `2.1.0` is installed (SHA-256 `02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b`); candidate `2.2.0` is **not installed**.
- **Application:** Production remains on Xdars `3.0.0`; the failed publish of commit `12684d1d08a3e150638f0566b7369648b168aa86` did not apply any files.
- **Current release blocker:** GNU tar attempted to start a gzip child process and cPanel refused the fork. Agent `2.2.0` removes that dependency by decompressing with Node.js zlib before invoking plain tar.
- **Cron:** still enabled (`*/5 * * * *`). Do not upload a new application release until the separately approved Agent `2.2.0` upgrade has passed `--version` and `--preflight`.
- This document distinguishes repository checks from host actions; CI never installs an agent or publishes to Production.

Read this together with [`FTPS-CRON-RELEASE.md`](FTPS-CRON-RELEASE.md) (why the agent exists and
how a release flows) and [`PRODUCTION-RELEASE-READINESS.md`](PRODUCTION-RELEASE-READINESS.md) (what
is still blocked before the first publish). The ordered, runnable form of §5 and §6 — one step at a
time, each with its preconditions, expected output, stop condition and safe recovery — is
[`HOST-AGENT-OWNER-EXECUTION.md`](HOST-AGENT-OWNER-EXECUTION.md).

---

## 0. Prepared in this repository vs. done on the host

The two halves of this upgrade are deliberately separate, and nothing below moves work from the
right column to the left.

| Prepared **in this repository** (reviewable, tested, no host access) | Done **by the operator on the host** (needs host access; never automated here) |
| --- | --- |
| The agent program itself: manifest/state validation, signed state, rollback, strict argument handling and the read-only `--preflight` report (§2.3, §2.4) | **(done)** Identifying the installed build (§2.1), **(done)** replacing the program with `2.1.0` (§5) |
| `tests/host-agent-upgrade.test.js`: the CLI boundary, the lock takeover, every preflight check and the fail-closed manifest/state contract, run against throwaway directories | **(done)** Running `--version` and `--preflight` on the real host; **(remaining)** `--dry-run` (§5 step 8) |
| This checklist, and the digest table it is built on (§2.1) | **(done)** Verifying the installed digest and recording it; **(remaining)** confirming the release-key identity (§3, §7 row 2) and dispatching the first publish (§5, §7) |

What the repository can prove offline is exactly what the test suite asserts: what the program
does with a given manifest, state, argument list and directory layout. What it cannot prove — and
does not claim — is that a host was upgraded, that a key was installed, or that a publish
succeeded. Those are owner actions in §7. CI never reaches the host, holds no release or state
key, and cannot install, run or dispatch anything.

---

## 1. Which version is required, and what it changes

| | Agent 1.x (format 1) — the build this host replaced | Agent 2.x (format 2) — **installed: `2.1.0`** |
| --- | --- | --- |
| Manifest accepted | `format: 1`, unsigned | `format: 2` only; format 1 is **refused**, no fallback |
| Production package | any uploaded manifest | must carry a provenance block that verifies with `release-signing.pub` |
| Staging package | could be applied (the channel field did not exist) | **never** applied (rejected with a report) |
| Signed state | **already** Ed25519-signed `state.json` + mirror, `STATE_FORMAT = 2` (see §1.1) | the same envelope; the payload also names the `environment` (§1.2) |
| `--version` | not implemented — the flag is **ignored** and the run continues into `main()` (§2.1) | prints the contract as JSON, before any configuration is read |

The direction of the change matters: an **old agent refuses a new package** (`rejected`,
`unsupported manifest format 2`). Publishing stops; nothing is applied. The host now runs `2.1.0`,
but the latest publish failed before extraction completed (`tar: child process: Cannot fork`).
Agent `2.2.0` addresses that specific failure; it must be installed and verified before a new
Production Publish is dispatched. The migration gate, signed provenance checks, human approval
and post-deploy health proof remain mandatory.

`AGENT_VERSION` lives in `deploy/cpanel/agent/apply-release.mjs`; it is bumped whenever the
validation contract changes, and `tests/release-readiness.test.js` keeps this document and the
constant in step.

### 1.1 The 1.0.0 build this host replaced already wrote a signed state

The build that was installed before the upgrade (`732a546`, SHA-256 `64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4`)
was **not** a "plain mirror" agent. It is the original pipeline build, and it already:

- writes `state.json` in the agent root and mirrors it to `<staging>/deployed.json`, both as an
  Ed25519-signed envelope with `STATE_FORMAT = 2`, `STATE_ALGORITHM = 'ed25519'`, `keyId`, a
  canonical-JSON payload and `signature` — signed with the same `state-signing.key` (mode `600`)
  that 2.0.0 uses;
- keeps the chain inside that payload: `sequence`, `stateId`, `issuedAt`, `deployedSha`,
  `deployedSequence`, `deployedRun`, `previousDeployedSha`, `lastResult`, `lastCommit`;
- writes `.deployed-sha` into the application root before it touches `tmp/restart.txt`, which is
  the value `/api/v1/health` reports as `deployedCommit`;
- refuses symlinked and traversal paths, and never runs migrations or writes `.env`.

What 1.0.0 lacks is the **release-format** half of the contract: `MANIFEST_FORMAT = 1` (no channel
and no provenance, so a staging package could be applied), no `environment` in the state, no
`--version`, and a Production health URL baked in as the default
(`https://exam.xdars.ir/api/v1`).

### 1.2 `environment` compatibility, in both directions

2.0.0 adds `environment` (`production` or `staging`) to the state payload so two hosts can never
share a baseline. The rules, as implemented in `deploy/cpanel/agent/apply-release.mjs`:

- **A state without `environment` is valid.** `statePayloadProblems` validates the field only when
  it is present ("absent on a state written before R11, accepted for compatibility"). A `state.json`
  written by the replaced 1.0.0 still verifies, still yields its `deployedSha` as the baseline, and
  the chain continues from its `sequence` instead of restarting.
- **A state that names a different environment is refused as a baseline for this host.**
  `previousStatePayload` reports that the state belongs to another environment and restarts this
  host's chain, so a staging release can never inherit Production's deployed commit.
- **The reverse direction works too.** 1.0.0's payload checks do not know the field, so a state
  written by 2.0.0 is still readable by the old agent after a rollback (§6).

Consequence for this host: chain continuity is preserved **if** the replaced 1.0.0 agent ever wrote a
state, and a fresh chain starts at `sequence: 1` with `deployedSha: null` if it did not. Either way
the workflow has **no authenticated baseline it has verified**, so the first publish is "no
authenticated baseline" at the gate and needs the migration attestation. Nothing here asserts
whether `state.json` exists: that is read-only information for the operator (`--preflight` `state`
check, `--diagnose`), and it must never be created or edited by hand.

### 1.3 What the agent does to the host: in place, with no release directory

Both versions apply a release **directly into `CMEC_APP_ROOT`**. There is no `releases/<sha>`
directory, no atomic directory swap and no symlink that gets re-pointed; this is not a
Capistrano-style deployer.

- The writable release paths are fixed: `public/`, `backend/dist/`, `backend/node_modules/`,
  `src/core/`, plus `backend/package.json`, `deploy/csp.js` and `deploy/cpanel/server.js`. Anything
  else in an archive is refused before extraction.
- The restart is a Passenger restart request: `tmp/restart.txt` inside the application root is
  rewritten (`CMEC_RESTART_FILE` overrides the path), and the restarted process then reports the new
  commit through `.deployed-sha`.
- Every path component from the application root down is checked before a write, rename or delete,
  and **a symbolic link anywhere on the way stops the operation**. The application root itself is
  resolved with `realpath`, so an existing `current -> /home/xdars/xdars` symlink inside the root is
  neither used nor modified: it is not a release path, and the agent never walks the tree.
- Pre-flight, read-only: `ls -ld` the seven release paths above. If any of them — in practice
  `backend/node_modules` — is a symlink on the host, the first release fails closed with
  *"is a symbolic link; refusing to follow it"*, and the layout must be corrected before publishing.
- Because the agent writes into a git worktree, the checkout stops matching its own `HEAD` after the
  first release. That is expected: the release manifest, not `git status`, describes production.

## 2. Confirm what the host is actually running

### 2.1 Identify an installed 1.x build — never by running it

The build on this host has been identified and replaced (see the status at the top): it runs
`2.1.0`. This section is the procedure for a host whose build is unknown, and the reason it must
never be identified by running it.

**Do not run `--version` against an agent that has not been identified yet.** The 1.0.0 build
(commit `732a546`, the build this host replaced) has no `AGENT_VERSION` and no argument handling
at all: `--version` is not recognised, is silently ignored, and the process falls through into
`main()` as a **full release run**. That run takes the lock, scans `<staging>/incoming`, and — with
a pending package and a healthy target — applies it and restarts Passenger. The same build has no
`CMEC_ENV` concept and defaults `CMEC_HEALTH_BASE_URL` to `https://exam.xdars.ir/api/v1`, so nothing
in that run is scoped away from Production. The flag only becomes safe *after* a format-2 agent is
installed (§2.2, §5) — which is the case on this host.

Identify the installed build from the file itself, read-only:

```sh
sha256sum /home/xdars/xdars-deploy-agent/apply-release.mjs
grep -n 'MANIFEST_FORMAT =' /home/xdars/xdars-deploy-agent/apply-release.mjs
```

Then match the digest against a known artifact. For any build in this repository,
`git show <commit>:deploy/cpanel/agent/apply-release.mjs | sha256sum` reproduces its digest, so an
installed file can be named by commit without executing it:

| Installed SHA-256 | Build | `MANIFEST_FORMAT` |
| --- | --- | --- |
| `64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4` | `732a546` — the original pipeline agent | `1` |
| `fe368e4cb9427a829f2b1919d06e940f32d69344a1367839d945274d19b607b2` | `36c7749` — agent `2.0.0` (`main`, after PR #91) | `2` |
| `02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b` | agent `2.1.0` — **currently installed on this host** | `2` |
| `edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7` | agent `2.2.0` — repository candidate: in-process Node zlib decompression and plain-tar inspection/extraction; **not installed on the host** | `2` |

Agent `2.1.0` is what this host currently runs. Candidate `2.2.0` removes the GNU tar `-z` dependency by streaming gzip through Node's built-in zlib, then listing and extracting the private uncompressed tar with plain GNU tar. It keeps the existing manifest, provenance, path, symlink, checksum, extracted-tree and health checks; it is not installed until the owner completes the separate upgrade. `2.0.0` is still a
*known* build (so the upgrade tool will replace it), but it certifies a release from a readiness
check alone: it accepts a green
`/health/ready` from the process that answered, it probes `${CMEC_HEALTH_BASE_URL}/health/ready` by
concatenation (one trailing slash in that value makes every attempt answer the API's own `404`), and
it never asks that route before it starts replacing files. Those defects can each produce the
"readiness answered 404" that rolled the earlier publishes back, though which one did is still
unproven — the old report recorded nothing but the status code. A host running `2.0.0` can roll back
a healthy release; upgrade it before the next publish.

A digest that matches none of the pinned rows is an unknown build: treat it as untrusted, do not run it, and
replace it from a known commit instead of interrogating it.

The `2.2.0` row is the current repository candidate; the `2.1.0` row is the build still installed on this host. The `2.0.0` row is the earlier build that `2.1.0` replaced. An earlier `2.0.0` build (PR #88, `47ba55f`, SHA-256
`85950fdf…92a12`) predates the strict argument handling and the read-only `--preflight` report
(§2.3) and is **superseded**: do not install it, and never compare an installed file against a
digest copied from an older revision of this document. `tests/release-readiness.test.js` pins the
`main` digest above to the file in this repository, so this row cannot drift again without failing
CI. The authoritative digest is still the one you compute for the commit you are installing:

```sh
git show <commit>:deploy/cpanel/agent/apply-release.mjs | sha256sum
```

Install that file, run `sha256sum` on the installed copy, and compare the two. Record the digest
and the commit in this document when you do it. A digest that matches neither the installed copy
you just wrote nor a commit you can name is still an unknown build: do not run it.

### 2.2 Confirm the installed build with `--version`

`--version` is safe on a format-2 agent: it is answered before `config()`, reads no file, takes no
lock and needs no environment. Run it with the host's own Node.js 24 binary, never the
application's `nodevenv` one:

```sh
/opt/alt/alt-nodejs24/root/usr/bin/node \
  /home/xdars/xdars-deploy-agent/apply-release.mjs --version
```

Expected on this host — the installed `2.1.0`, and the value the owner reported:

```json
{
  "agent": "cmec-release-agent",
  "version": "2.1.0",
  "manifestFormat": 2,
  "stateFormat": 2,
  "provenanceSchema": "cmec-release-provenance/1",
  "productionWorkflow": ".github/workflows/publish.yml"
}
```

The order is fixed: install the file, verify its SHA-256 against the table in §2.1, and only then
ask it for `--version`. A JSON body with `manifestFormat: 2` from a file whose digest is already
known is two independent confirmations of the same fact.

### 2.3 A mistyped flag is refused, not ignored

The same property that makes `--version` safe on 2.0.0 makes it unsafe on 1.0.0: the old build does
not look at its arguments at all. 2.0.0 parses them and accepts exactly five, one at a time:

| Flag | What it does | Reads the environment | Takes the lock | Writes a file |
| --- | --- | --- | --- | --- |
| `--version` | prints the contract as JSON (§2.2) | no | no | no |
| `--preflight` | prints the read-only readiness report (§2.4) | yes, with defaults | no | no |
| `--diagnose` | prints the read-only runtime report: agent, roots, lock, signed state, staged releases, and what `/health` and `/health/ready` answer (§2.4) | yes, with defaults | no | no |
| `--dry-run` | validates a pending package and writes a `dry_run` report | yes | yes | report only |
| `--help` | prints usage | no | no | no |

Anything else — `--versoin`, `--dryrun`, `--version=1`, a bare path, two modes at once — exits `2`
with the usage text, before `config()`, before the lock and before any file is read. That is
deliberate: a silently ignored `--dryrun` would be a real release, and a silently ignored
`--version` on 1.0.0 is the failure §2.1 exists to avoid.

### 2.4 Read-only preflight: is this host ready?

`--preflight` answers "could a release run here", and applies nothing:

```sh
/opt/alt/alt-nodejs24/root/usr/bin/node \
  /home/xdars/xdars-deploy-agent/apply-release.mjs --preflight
```

It prints one JSON object and exits `0` when every blocking check passes, `2` when one fails. It
takes no lock, writes no file, starts nothing and probes no URL, so it is safe at any time.
**It is only safe on a build already identified as format-2 by digest**, for the reason in §2.1.

**This host's preflight was reported passing** (`"ok": true`, no blocking problem). That is what
moved the host from "installed but unverified" to "upgraded": the program, its arguments, the two
keys' locations and permissions and the release-path layout all checked out in one read-only run.
It is not a probe of the target and it does not identify the release key — a passing
`release-public-key` check says the agent could read *an* Ed25519 public key, not which key the
workflow holds (§3).

| Check | Blocking | What it proves |
| --- | --- | --- |
| `app-root` | yes | `CMEC_APP_ROOT` contains `deploy/cpanel/server.js` |
| `containment` | yes | the agent root, the program and the FTP staging root do not contain each other |
| `environment` | yes | `CMEC_ENV` is `production` or `staging`; a real release refuses without it |
| `state-key` | yes | `state-signing.key` exists, is Ed25519, is mode `600`, and is outside the FTP chroot |
| `release-public-key` | yes | `release-signing.pub` is installed and is an Ed25519 public key (a private key is refused) |
| `release-paths` | yes | none of the seven release paths is a symbolic link (§1.3) |
| `health-url` | yes | `CMEC_HEALTH_BASE_URL` is set and parses as an `http(s)` URL |
| `staging-incoming` | no | `<staging>/incoming` exists and is writable; the first upload creates it |
| `state` | no | an existing `state.json` still verifies with this host's key (an untrusted one restarts the chain) |
| `program` | no | the SHA-256 of the running file, to compare with §2.1 |

These are the same checks `tests/host-agent-upgrade.test.js` runs against a temporary directory, so
the report is covered offline; running it on the host is what confirms the real layout.

## 3. Install the release public key — outside the FTP chroot

The key that makes a package production-eligible is installed **next to the agent**, never inside
the staging root the FTP account can write:

```
/home/xdars/xdars-deploy-agent/apply-release.mjs       700   the program
/home/xdars/xdars-deploy-agent/release-signing.pub     644   public half of RELEASE_PROVENANCE_KEY
/home/xdars/xdars-deploy-agent/state-signing.key       600   signs the deployed state (host → workflow)
/home/xdars/xdars-deploy/staging root …                       FTP-writable upload area, separate directory
```

- Default path: `<agent root>/release-signing.pub`; override with `CMEC_RELEASE_PUBLIC_KEY_FILE`.
- The agent refuses to start (exit `2`) when its program or agent root sits inside the staging root,
  or when the staging root sits inside the agent root (`agentContainmentProblem`). An FTP account
  that could rewrite the validating program would make every check meaningless.
- A missing key is **not** fatal to the agent: it still validates and refuses packages, and every
  production package is rejected with *"this host has no trusted release signing key"*. The key is
  public, so installing it over FTP is not required — copy it out of band (cPanel File Manager,
  terminal, or the host's own tooling) and `chmod 644` it.
- **What this repository does not record about either key.** The installed `release-signing.pub` is
  not named here — no `keyId`, no fingerprint — and whether the repository secret
  `RELEASE_PROVENANCE_KEY` exists, or holds the private half of that public key, is unverified: the
  repository cannot read its own secrets. Confirm both before a publish (§4, §7 row 2). Do **not**
  generate a new release key to close that gap: it invalidates every package already signed with
  the old one.
- `state-signing.key` is the host's **private** key, and a release run refuses to start without it
  (`exit 2`). The agent found a usable key when the reported `--preflight` ran, but the key's
  **public half is not recorded here**, so whether the `STATE_SIGNING_PUBLIC_KEY` variable matches
  it remains **unconfirmed**; read `ls -l` on the host and compare, rather than generating a second
  key. A second key while a `state.json` exists orphans the state the workflow trusts.
- `state.json` itself is signed over its exact bytes: **never edit it by hand.** A hand-written
  `sequence`, `deployedSha` or `lastResult` makes it untrusted, the workflow loses its baseline, and
  the next publish is High Risk. Fix a state problem by the agent's own run or by the rollback in
  §6, never with an editor.

## 4. Verify the key by key ID and fingerprint, safely

Both sides name the same key by two values, and neither requires the private half:

```sh
# On the host (or on any copy of the public file):
node tools/release-key-id.mjs release-signing.pub
```

```json
{
  "ok": true,
  "file": "release-signing.pub",
  "type": "ed25519",
  "keyId": "58f1…a3b0",
  "fingerprintSha256": "58:f1:…:a3:b0"
}
```

- `keyId` is the sha256 of the public key's DER (SPKI) encoding. **It is the exact value a package
  carries in `provenance.keyId`**, so the two can be compared as plain text without either side
  handling a secret.
- `fingerprintSha256` is the same digest in the colon-separated form `openssl` prints, for a
  second, independent check:

  ```sh
  openssl pkey -pubin -in release-signing.pub -outform DER | openssl dgst -sha256 -c
  ```

- On the trusted machine that holds `RELEASE_PROVENANCE_KEY`, derive the public half and compare
  the same two values. **Never** point the tool at the private key: it refuses it on purpose
  (`this is a private key; pass the public half`), so a typo cannot print material derived from the
  secret. The private key never goes to the host, never enters the repository, and never appears in
  a shell transcript that could be logged.
- The agent applies the same rule to its own trust anchor: a `release-signing.pub` whose content is
  a private key is refused at startup (exit `2`) instead of being accepted with the public half
  derived from it, so a mistyped install cannot leave the signing secret on the host.
- The agent independently rejects a package whose `provenance.keyId` is not the installed key
  (*"the provenance was signed by a different key than the one this host trusts"*), so a wrong
  install fails closed at publish time instead of applying the wrong package.

## 5. Upgrade procedure — and what of it is already done

The Agent `2.2.0` upgrade touches only the agent directory: it installs no application release,
runs no migration and changes nothing in the application root. Its `--check` is read-only, but
`--apply` requires a separately declared maintenance window: stop the enabled cron, verify no agent
process is running, set `CMEC_UPGRADE_MAINTENANCE_WINDOW=1`, and let the upgrade tool re-check the
lock and process table immediately before the atomic replacement. Restore the existing cron only
after the installed digest, `--version` and `--preflight` are verified.

**Historical host checks:** Agent `2.1.0` was installed and its digest, `--version` and `--preflight`
were verified. That agent then failed to extract the latest package because GNU tar could not fork
its gzip child; the report records zero files applied. The host still runs application `3.0.0` and
cron remains enabled. **Current remaining work:** review/merge PR #114, install and verify Agent
`2.2.0` through the separate maintenance-window upgrade, restore cron unchanged, then dispatch a
new Production Publish. Do not delete the terminal report or edit signed state to retry the old run.

1. **Keep the existing backup; do not overwrite it.** `apply-release.mjs.backup-20261214` is already
   byte-identical to the replaced 1.0.0 build (`64e86325…84b4`), so it *is* the rollback artifact
   (§6). If it ever goes missing, recreate it from the installed file or from
   `git show 732a546:deploy/cpanel/agent/apply-release.mjs`. Copy `state.json` and the mirror
   `<staging>/deployed.json` to `*.pre-upgrade` when they exist — on a host the agent has never
   released, neither exists, and that is not a problem.
2. **Pre-flight, read-only:** confirm `/home/xdars/xdars/deploy/cpanel/server.js` exists (the agent
   refuses to run without it), that the workflow can create `<staging>/incoming`, and that none of
   the release paths is a symlink (§1.3).
3. **Install the public key** (§3) and check it (§4). Do this before the program, so the new agent
   never starts without a key it can use. On this host the step that remains is **confirmation**, not
   installation: compare the installed key's `keyId`/fingerprint with the trusted machine's public
   half.
4. **(done)** **Install agent `2.1.0`** from `main` (`chmod 700`). Do not edit the file on the host.
5. **(done)** **Verify the installed bytes before running them:** `sha256sum` the installed file and
   compare it with the digest you computed for the commit you installed (§2.1). Do not compare it
   with a value copied from this document without recomputing: `2.0.0` was revised after PR #88.
   Only a matching digest makes the next step safe.
6. **(done)** **Confirm the contract:** `apply-release.mjs --version` → `version: 2.1.0`,
   `manifestFormat: 2`, `stateFormat: 2` (§2.2).
7. **(done)** **Preflight, read-only:** `apply-release.mjs --preflight` must exit `0` with an empty
   `problems` list (§2.4). A failing check names the prerequisite to fix — a missing key, a symlinked
   release path, an unset `CMEC_ENV` or health URL — before any package is considered.
8. **Dry run — on the installed format-2 build only.** Run the cron command once with `--dry-run`.
   It **takes the lock** (`--version` and `--preflight` do not), so a cron tick or any other agent
   run that overlaps it makes the result unreadable: the loser prints `another run holds the lock;
   nothing to do` and still exits `0`. **Exit code `0` alone is not a pass.** With an empty
   `<staging>/incoming` the run prints **nothing at all** and exits `0`; the line `no
   production-eligible release is pending` belongs to a *refused* package and comes with exit `1`
   (a rejection of the package, not a failed upgrade). A waiting package produces a `dry_run`
   report and never a publish. A pass therefore requires all of: no overlapping run
   (`pgrep -af apply-release.mjs` prints only this one), the expected output for the actual
   contents of `incoming/`, exit `0`, and `state.json`, `<staging>/deployed.json` and
   `.deployed-sha` unchanged (step 9).
9. **Confirm nothing was touched:** `ls -l /home/xdars/xdars/.deployed-sha`. A host that has never
   applied a release has **no** file, and absence is the correct result — it is written by the first
   applied release, not by the upgrade. If it does exist, it still shows the previously deployed
   commit. The application keeps serving either way.
10. **First publish** is then an owner decision (`publish.yml` dispatch, with
    `confirm_production_deploy` and `migration_preapproved`). With no state the workflow has
    verified, there is **no authenticated baseline**: the baseline step verifies nothing,
    `tools/verify-deployed-state.mjs --gate` allows the release only when `migration_preapproved` is
    checked, and the change is classified **High Risk** once (fail-closed). The attestation states
    that production was backed up and any migrations in the release were applied by hand — the
    workflow never runs a migration. That gate is not to be bypassed; the owner ticks it only after
    doing the work it names. Watch the report: `applied` or `noop` with `"health": {"ok": true}`.
    **Nothing publishes without this dispatch**: the enabled cron applies only a package this dispatch
    caused the workflow to upload, so it is not another path from a package to the application root.

If the install itself is interrupted — the copy stops halfway, the session drops, the file is
written twice — the installed program may be truncated. Do not run it and do not assume the old one
is still there: re-run step 5 against the file that is actually on disk, and if the digest does not
match, copy the file again from the same commit. The program is replaced in place, so the previous
build survives only in `apply-release.mjs.backup-20261214` (§6); that backup is what a rollback
restores. A run killed *while it holds the lock* is the other interruption case, and it recovers by itself:
the lock records its owner's pid, and the next run takes the lock over as soon as that pid is
provably gone. **The age of the lock file decides nothing.** A live run that takes longer than
`CMEC_LOCK_STALE_MS` — a slow upload, a long health probe, a rollback — keeps its lock; all that
variable still does is make the next run print a warning that the lock has been held for a long
time. Evicting a live owner would put two runs on one host, which is the failure the lock exists to
prevent.

A takeover is safe to overlap: the stale lock is claimed by creating one **fixed** name beside it —
a symbolic link `lock.takeover` whose target is the claimant's pid — in a single call the kernel
grants to exactly one run, so of any number of cron runs that see the same stale lock exactly one
removes it. The file that is removed must still
be the file that was inspected — same device, same inode, same bytes — and a run releases only a
lock it can prove it created: the file is moved aside atomically first and the moved file's
identity compared with the one inspected, so a lock that another run created in the meantime is put
back rather than deleted. A loser exits without touching the winner's lock; the next cron tick
simply finds a live lock and does nothing.

**A lock you cannot identify.** A lock that carries no readable pid — an empty or corrupt `lock`, a
`lock` that is a directory or a symbolic link, an owner whose liveness the host cannot determine
(anything other than `ESRCH`; `EPERM` means the process exists and is alive) — is **never** taken
over. The agent refuses to start (it prints that another run holds the lock and exits `0`, so cron
stays quiet) and the lock stays exactly as it was. That is deliberate: "the file looks odd" is not
evidence that no run is working. The whole body is matched byte for byte against what the writer
produces, with no trimming or whitespace normalization: the `lock` must be exactly
`<pid> <ISO timestamp>` followed by at most one newline — one ordinary space between the fields, no
leading or trailing blanks, no tab, and a canonical decimal pid inside the kernel's range with a
real instant. So `123garbage`, `123.4`, `+123`, `-123`, `0`, an out-of-range value, a missing or
malformed timestamp, a stray space or tab, and a file holding **only a pid** all name no owner and
are left alone, instead of being read as the dead run `123`
and reclaimed. The one place a bare `<pid>` is the format is the `lock.takeover` claim link, which
is parsed by its own rule; the two formats never stand in for each other. Clear a lock by hand only
after checking that no agent is running:

```sh
pgrep -af apply-release.mjs          # must print nothing
ls -l /home/xdars/xdars-deploy-agent/lock
rm /home/xdars/xdars-deploy-agent/lock
```

A leftover `lock.takeover` link beside the lock is the same case: the claim of a run killed
mid-takeover, whose target is that run's pid. The agent clears it by itself once that pid is gone;
while the pid is alive the claim keeps every other takeover out, which is what guarantees a single
winner. Remove it by hand only under the same rule — no agent running.

Cron itself is **not** changed by this checklist: the same command, same interval — and on this host
it is **enabled**. A package the workflow uploads is therefore applied on the next tick, within about
five minutes, with no manual agent run and no FTP upload by the operator.

## 6. Rollback to the previous agent

Roll back when the installed agent refuses a package for a reason you cannot fix inside the publish
window, when `--version` does not report `2.1.0`, or when a release ends `rolled_back` for a reason
that is not the package.

**A rollback never executes the restored agent on the host.** The 1.0.0 build ignores its arguments
(§2.1): `--dry-run` and `--version` are not recognised, and either one falls through into a full
release run — taking the lock, scanning `<staging>/incoming` and, with a pending package, applying
it to Production. A rollback that ends by "testing" the old agent is therefore a production
release, not a verification. Every check below is static: read the files, never execute them.

1. Stop the scheduled run **first** — the cron job is enabled, so remove or pause it in **Cron Jobs**
   before touching the agent, so no tick starts mid-rollback.
2. Keep the current agent and its state files: copy `apply-release.mjs` (the `2.1.0` build being
   rolled back) and, when they exist, `state.json` and `<staging>/deployed.json` to
   `*.pre-rollback`. Do not overwrite `apply-release.mjs.backup-20261214` (§5 step 1).
3. Verify the rollback artifact before using it: `sha256sum apply-release.mjs.backup-20261214` must
   equal `64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4` (§2.1). A different
   digest is not the known 1.0.0 build — stop instead of installing it.
4. Restore `apply-release.mjs` from that backup and `chmod 700` it. Restore `state.json` and
   `<staging>/deployed.json` from the `*.pre-upgrade` copies **together with the program**, when
   those copies exist: both versions sign the state with the same `state-signing.key` and
   `STATE_FORMAT = 2`, and 1.0.0 ignores the `environment` field that 2.0.0 adds (§1.2). If no state
   existed before the upgrade, restore nothing — a missing state is a chain that starts fresh, not
   damage.
5. Confirm the restored file **statically**, without running it: `sha256sum` the installed copy
   (it must equal the value in step 3) and `grep -n 'MANIFEST_FORMAT ='` it (it must print `1`).
6. Check the state **statically**, without running the agent: the restored `state.json` must be the
   document the old build can read — `format: 2`, `algorithm: 'ed25519'`, a `keyId`, a canonical
   payload and a `signature`, and either no `environment` field or `environment: "production"`.
   A state that cannot be read that way means the rollback is **not** complete: nothing may run in
   Production, and the owner decides the next step.
7. Do **not** re-enable the cron job. It stays off until the owner and the technical lead have confirmed, in
   writing, that the restored program and the state are mutually compatible — re-enabling it early
   lets a tick apply a package with a program that is not yet trusted.
8. Record the rollback, its reason and both digests in `docs/PRODUCTION-RELEASE-READINESS.md` §5,
   then stop for the owner's decision.

If a behavioural test of the 1.0.0 build is genuinely needed, it belongs in an isolated environment
with its own throwaway `CMEC_*` roots, its own staging directory and no production data — never on
the host that serves Production.

What a rollback costs: **production publishing is blocked again**, because the old agent refuses
format-2 packages. The application keeps serving the commit it already has; nothing is un-deployed.

## 7. Owner actions (cannot be done from this repository)

| # | Action | State |
| --- | --- | --- |
| 1 | Identify the installed build from its SHA-256 and `MANIFEST_FORMAT`, not by running it (§2.1) | **(done)** `2.1.0`, `MANIFEST_FORMAT = 2` |
| 2 | Confirm the installed `release-signing.pub` against the repository secret (§3, §4) | **Functionally verified**: the latest publish run validated the signed package provenance before extraction; the public-key fingerprint is recorded in the deployment handover. |
| 3 | Confirm the `RELEASE_PROVENANCE_KEY` repository secret | **Functionally verified**: the latest publish run signed the manifest and passed the agent's provenance validation. |
| 4 | Confirm the host state-signing key and `STATE_SIGNING_PUBLIC_KEY` (§3) | **Functionally verified**: the latest publish run authenticated the signed deployed baseline and passed the migration gate. |
| 5 | Replace the installed agent and confirm the contract | **remaining** — upgrade `2.1.0` to candidate `2.2.0` using the maintenance-window procedure in the owner execution runbook. |
| 6 | Restore the existing cron after verifying the installed `2.2.0` digest, `--version` and `--preflight` | **remaining** — keep the schedule and Node binary unchanged. |
| 7 | Dispatch a new Production Publish for the intended application commit | **remaining** and owner-gated by design (`publish.yml`); the failed run's terminal report is not retried. |

The previous publish attempt was not a successful release: the host agent failed before extraction
and applied zero files. Production remains on application `3.0.0`. Do not repeat the `2.1.0`
installation, delete the failed report, edit signed state, or bypass any gate. The new publish must
recompute the authenticated baseline, migration gate, risk classification and post-deploy health proof.
