# Host agent upgrade checklist (manifest format 2)

- **Agent version this document describes:** `2.0.0`
- **Manifest format:** `2` (release provenance) · **State format:** `2` (signed deployment state)
- **Applies to:** `/home/xdars/xdars-deploy-agent/apply-release.mjs` on the cPanel host
- **Status of the host:** **not inspected.** This phase had no host, FTP, cPanel or TNTcloud
  access, so the installed version is unknown and is listed as an owner action below. Nothing in
  this document was executed against a real host.

Read this together with [`FTPS-CRON-RELEASE.md`](FTPS-CRON-RELEASE.md) (why the agent exists and
how a release flows) and [`PRODUCTION-RELEASE-READINESS.md`](PRODUCTION-RELEASE-READINESS.md) (what
is still blocked before the first publish).

---

## 1. Which version is required, and what it changes

| | Agent 1.x (format 1) | Agent 2.0.0 (format 2) |
| --- | --- | --- |
| Manifest accepted | `format: 1`, unsigned | `format: 2` only; format 1 is **refused**, no fallback |
| Production package | any uploaded manifest | must carry a provenance block that verifies with `release-signing.pub` |
| Staging package | could be applied | **never** applied (rejected with a report) |
| Signed state | plain `{ format: 1, deployedSha }` mirror | Ed25519-signed `state.json` + mirror, chained by `sequence` |
| `--version` | not available | prints the contract as JSON |

The direction of the change matters: an **old agent refuses a new package** (`rejected`,
`unsupported manifest format 2`). Publishing stops; nothing is applied. That is the safe failure,
but it means **production publishing stays unavailable until the host runs 2.0.0 and the public key
is installed**.

`AGENT_VERSION` lives in `deploy/cpanel/agent/apply-release.mjs`; it is bumped whenever the
validation contract changes, and `tests/release-readiness.test.js` keeps this document and the
constant in step.

## 2. Confirm what the host is actually running

The host has no SSH, so the installed file cannot be diffed against `main`. Ask it:

```sh
/home/xdars/nodevenv/xdars/24/bin/node \
  /home/xdars/xdars-deploy-agent/apply-release.mjs --version
```

Expected for this release:

```json
{
  "agent": "cmec-release-agent",
  "version": "2.0.0",
  "manifestFormat": 2,
  "stateFormat": 2,
  "provenanceSchema": "cmec-release-provenance/1",
  "productionWorkflow": ".github/workflows/publish.yml"
}
```

`--version` reads no file, takes no lock and needs no environment, so it is safe at any time.
An agent older than 2.0.0 does not know the flag, and how it reacts is whatever that build did with
an unrecognised argument — the repository cannot describe a version it does not contain. The
reliable rule is the output: **no JSON with `manifestFormat: 2` means the installed build is older
than this checklist**, whatever else the run printed. `grep -n MANIFEST_FORMAT` on the installed
file answers the same question when the file can be read.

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

## 5. Upgrade procedure

1. **Record the current state.** Copy, outside the staging root:
   `/home/xdars/xdars-deploy-agent/apply-release.mjs` → `apply-release.mjs.1x-backup`,
   `state.json` and the mirror `<staging>/deployed.json` → `*.pre-upgrade`.
   Keep them together: a rollback restores the program and those two files as one set.
2. **Install the public key** (§3) and check it (§4). Do this before the program, so the new agent
   never starts without a key it can use.
3. **Install agent 2.0.0** from `main` (`chmod 700`). Do not edit the file on the host.
4. **Confirm the contract:** `apply-release.mjs --version` → `manifestFormat: 2`, `stateFormat: 2`
   (§2).
5. **Dry run:** run the cron command once with `--dry-run`. Expect exit `0` and **no output** when
   the incoming directory is empty — a clean dry run prints nothing, it does not say "nothing
   pending". A package that is waiting produces a `dry_run` report (never a publish). The line
   `no production-eligible release is pending` belongs to a *refused* package and comes with exit
   `1`: that is a rejection of the package, not a failed upgrade.
6. **Confirm nothing was touched:** `ls -l /home/xdars/xdars/.deployed-sha` still shows the
   previously deployed commit, and the application is serving.
7. **First publish** is then an owner decision (`publish.yml` dispatch). Watch the report:
   `applied` or `noop` with `"health": {"ok": true}`.

Cron itself is **not** changed by this checklist: the same command, same interval.

## 6. Rollback to the previous agent

Roll back when the new agent refuses a package for a reason you cannot fix inside the publish
window, when `--version` does not report 2.0.0, or when a release ends `rolled_back` for a reason
that is not the package.

1. Stop the cron job (or comment it) so no run starts mid-rollback.
2. Restore `apply-release.mjs` from `apply-release.mjs.1x-backup`, `chmod 700`.
3. Restore `state.json` and `<staging>/deployed.json` from the `*.pre-upgrade` copies, together with
   the program. The signed state format is not the old agent's format; restoring one without the
   other leaves the host describing itself in a document the restored program did not write.
4. Run the cron command once with `--dry-run` and confirm the old agent starts.
5. Re-enable the cron job.

What a rollback costs: **production publishing is blocked again**, because the old agent refuses
format-2 packages. The application keeps serving the commit it already has; nothing is un-deployed.
Record the rollback and the reason in `docs/PRODUCTION-RELEASE-READINESS.md` §5 before the next
attempt.

## 7. Owner actions (cannot be done from this repository)

| # | Action | Why it needs the owner |
| --- | --- | --- |
| 1 | Read the installed agent version on the host (`--version`) | No host access in this phase |
| 2 | Install `release-signing.pub` outside the FTP chroot and verify its key ID | Needs host file access and the key on the trusted machine |
| 3 | Set the `RELEASE_PROVENANCE_KEY` repository secret from the offline key | The private key never enters the repository or this conversation |
| 4 | Set `STATE_SIGNING_PUBLIC_KEY` from the host's `state-signing.key` | Read from the host |
| 5 | Replace the installed agent with 2.0.0 and dry-run it | Host write |
| 6 | Dispatch the first publish | Owner-gated by design (`publish.yml`) |

Until 1–5 are done, treat production publishing as **unavailable**, not as "probably fine".
