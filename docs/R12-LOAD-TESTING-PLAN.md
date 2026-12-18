# R12 — Load-testing readiness: server-side metrics and staging plan

**Status: plan only.** Nothing in this document has been executed. No staging
host exists, no load test has been run against any environment, and no paid
infrastructure has been created. It records what the harness can and cannot
measure, how to collect the rest without buying anything, and what a dedicated
test host would need.

Related: [`tools/loadtest/README.md`](../tools/loadtest/README.md) (harness),
[`docs/R11-PERFORMANCE-HARDENING.md`](R11-PERFORMANCE-HARDENING.md) (what the
application already does about latency), [`docs/DEPLOYMENT-CPANEL.md`](DEPLOYMENT-CPANEL.md)
(host topology).

---

## 1. What is measured today

The k6 harness measures the **client's** view: per-step latency (login,
assignments, start, answer save, submit, result), per-step success rates, the
cycle completion rate, and the counters for saved answers, submitted attempts,
received results, duplicate submits and controlled conflicts. See the README's
metric table.

That answers "how slow does the exam feel to a student". It does not answer "why",
and it cannot tell a database bottleneck from a Passenger memory ceiling.

## 2. What is missing, and where each number comes from

| # | Metric | Why it matters | Source | Available from cPanel? | Effort |
| --- | --- | --- | --- | --- | --- |
| 1 | CPU usage (account / process) | first saturation signal | cPanel **Resource Usage / Metrics** (coarse, typically ~5-minute buckets and per-account) | Yes, coarse | none |
| 2 | RAM usage (account / process) | Passenger restarts and OOM risk | same as above for the account; per-process RSS needs `ps` over SSH | Partly | none / SSH |
| 3 | Disk I/O (IOPS, throughput) | the database and logs share the same disk | cPanel Resource Usage (if the host exposes I/O graphs); otherwise `iostat -x 5` | Partly | none / SSH |
| 4 | PostgreSQL `active` / `idle` connections | the real concurrency the API is holding | `SELECT state, count(*) FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1;` | Only with SQL access (phpPgAdmin or `psql` over SSH) | low |
| 5 | Pool connections in use vs `DB_POOL_MAX` | saturation starts long before errors | pool size is `DB_POOL_MAX` (default **10**, `idleTimeoutMillis` 30 s, `connectionTimeoutMillis` 10 s — `backend/src/config.ts`); in-use count ≈ active sessions from #4 | No | low (derive) |
| 6 | Pool wait time | the number that predicts the first timeout | **not observable today.** A saturated pool surfaces only as a 10 s `connectionTimeoutMillis` wait or an error. Needs a small instrumentation change in the data source | No | **code change** |
| 7 | Query latency (p95 per statement) | finds the one query that degrades under load | `pg_stat_statements` (needs `shared_preload_libraries` + restart) or `log_min_duration_statement` (log access needed) | Needs host permission | medium |
| 8 | Passenger processes (count, RSS, age) | concurrency ceiling and memory drift | cPanel Node.js app settings for pool size; `ps -o pid,rss,etime -C node` or `passenger-status` over SSH | Partly | none / SSH |
| 9 | Memory and response-time trend over a long run | the soak question: drift vs steady state | #2 sampled on a fixed interval + the k6 Trend series | Partly | low |

Two application endpoints make correlation easy and cost nothing:
`GET /api/v1/health/live` (liveness, no dependency touched) and
`GET /api/v1/health/ready` (200 only while PostgreSQL answers, 503 otherwise).

> Items marked "needs host permission" and "code change" are **not** part of this
> change: they touch the production backend or the host, which is out of scope
> for a repository-only readiness step. They are listed so the decision is
> explicit rather than forgotten.

## 3. Phase A — collect what already exists (no cost)

Run these around any future run, on the host that runs the API. Nothing here
installs anything.

| Every | Command / query | Produces |
| --- | --- | --- |
| 30 s | `ps -o pid,rss,etime,pcpu -C node` | Passenger/Node RSS and age → #2, #8, #9 |
| 30 s | `SELECT now(), state, count(*) FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1,2 ORDER BY 1;` | #4 → #5 |
| 5 s | `iostat -x 5 1` (if available) | #3 |
| once per run | k6 summary (Trends and Rates) | the client side |
| once per run | `curl -s -o /dev/null -w '%{http_code} %{time_total}\n' https://<host>/api/v1/health/ready` | availability during the window |
| once per run | cPanel Resource Usage export for the window | #1, #2 coarse |

Practical rules:

- Sample into a file on the host (or a mounted volume), not into the app's logs.
- Keep the sampling interval at or above 5 s: a tighter loop becomes its own
  load.
- A capacity conclusion needs both sides — client Trends **and** these samples,
  in the same time window. A k6 run without the server side is a latency
  measurement, not a capacity measurement.

## 4. Phase B — a dedicated test host (proposed, not created)

The audit's hard rule stands: **never load-test on the production host.** k6 and
the API would compete for the same CPU, and a saturated database would take the
real exam down.

Proposed topology:

```
operator ──ssh──> load-driver (small VPS: 2 vCPU / 4 GB)
                     │  k6 + samplers + report files
                     │
                     └──private network──> sut (4 vCPU / 8 GB)
                                            ├── API (same commit as the release under test)
                                            ├── PostgreSQL (fresh disposable DB, seeded)
                                            └── cPanel/Passenger not involved
```

Rules for the host:

1. **Same commit** as the release being evaluated, built with the normal build.
2. **Fresh disposable database**, migrated with the app's own runner and seeded
   with `tools/loadtest/seed.mjs`. Never a production dump: real student national
   codes must not travel to a test host.
3. **No public DNS name.** Reachable only from the load driver, and
   `CONFIRM_REMOTE_TARGET=<exact host>` must be set for every run — the guard
   makes that non-optional.
4. **The load driver is separate** from the system under test, otherwise k6's own
   CPU use shows up as API latency.
5. **Tear it down** after the campaign; nothing long-lived is needed.
6. **One run at a time**, with the report saved per run (k6 summary + sampler
   files + the commit hash).

If a single VPS is the only option, run k6 on it and accept that the client-side
latency numbers are pessimistic — say so in the report rather than presenting
them as clean.

## 5. Gates before any run

Every item must be true; a missing gate means the run does not start.

- [ ] `guard.js` authorizes the target (local, or a staging target with an
      audited entry in `STAGING_TARGETS`) **and** the environment proves its
      identity by answering from the entry's committed address — proven by the
      unit tests, not by hope. No environment variable authorizes a remote
      target, so this gate cannot be satisfied by a flag.
- [ ] The database is disposable and known to be disposable (not "probably").
- [ ] `GET /api/v1/health/ready` answers 200 before the run.
- [ ] The load teacher was bootstrapped once
      (`tools/loadtest/bootstrap-teacher.mjs`) and its profile is complete; the
      seeder only signs in and never creates the account.
- [ ] The seeder completed and its answer-key validation passed, including the
      workspace-ownership gate and the sign-in probe for **every** emitted
      student account.
- [ ] `HOLD`/`THINK_MIN` and the save cap agree (`MAX_SAVES` omitted or at least
      `floor(HOLD/THINK_MIN)+1`), so no VU goes idle before its deadline.
- [ ] Samplers from §3 are running and writing to a file.
- [ ] The run's `RUN` id and commit hash are recorded in the report.
- [ ] A named owner is present and can stop the run.

## 6. Remaining blockers (from the readiness audit)

| # | Blocker | State after this change |
| --- | --- | --- |
| 1 | Harness cycle was one-shot; VUs idle during the hold | **Fixed** — hold is the save loop inside each VU's iteration |
| 2 | Duplicate-submit metric contradicted the API contract | **Fixed** — read as `201` + `duplicate: true` |
| 3 | Seed wrote `correctIndex`, so every answer key became option A | **Fixed** — `correct`, validated against the real schema after creation |
| 4 | No target guard; a mistaken `BASE` could reach production | **Fixed** — production zone refused before the first request |
| 5 | Controlled responses counted as infrastructure errors | **Fixed** — separate metrics |
| 6 | **No staging environment** | **Open** — needs an owner decision and (likely) paid hosting |
| 7 | **No server-side metric collection** | **Open** — Phase A is ready to run, Phase B needs the host |
| 8 | **Pool wait time is unobservable** | **Open** — needs a small backend instrumentation change |
| 9 | Thresholds are not an approved SLO | **Open** — owner must adopt or replace the provisional values |
| 10 | The harness has never run against a real environment | **Open** — cannot be closed from the repository alone |

## 7. Second audit round — corrective findings

A review of the first round found five defects in the tooling itself. Each is
fixed in `tools/loadtest` and covered by a test that fails without the fix. No
product code, database, migration or environment was touched, and no load test
was run.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | Any single-label hostname counted as local | `api2`, `r12-api`, `web`, `db` and any typo skipped every confirmation | Local became a closed list; the fourth and fifth rounds then removed the name allowlist entirely — local is a loopback address only, and `api`/`api-r12` are refused |
| 2 | A slug was treated as ownership | `r12-load-workspace` by name was "ours", so `RESET` could reach foreign data | Owner check from the API + slug + name + a recorded workspace id (or a workspace with no foreign rows); otherwise zero writes |
| 3 | Students matched by `fullName` only | a same-named student with a different national code was accepted, and the harness signed in with the wrong credentials | match on name **and** national-code mask, stop on any conflict, and a real sign-in probe before `students.json` is written |
| 4 | Samples could be recorded twice | a controlled answer added a second sample to `start_success`/`save_success`; `me_success` had no gate | one sample per request, semantic validation in its own counter, `me_success` ≥ 0.99 and `me_ms` p95/p99 |
| 5 | `MAX_SAVES` ended the hold early | the 200-save default cut a 4-hour soak to minutes of activity, silently | cap derived from `HOLD`/`THINK_MIN` (961 for 4 h), a smaller explicit cap refused at init, early stop reported as `hold_truncated` |

### Third round — writes in front of the gate

A third review found that the seeder still changed data before it had proved
anything about the workspace, and that its own tests could not see it.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | Profile written in the pre-check path | `PATCH /auth/me/profile` ran before the ownership gate and its error was swallowed, so a refused write looked like success | Removed from the seeder: the profile belongs to the separate bootstrap step, and the run is reads-only until the gate passes |
| 2 | Registration could create data before the checks | A missing teacher account was registered — and its workspace created — inside the seed run | The seeder signs in only and stops with instructions. `tools/loadtest/bootstrap-teacher.mjs` is the explicit, documented prerequisite that registers the account and completes its profile |
| 3 | The tests could not see either write | `AUTH_ROUTES` excluded `PATCH /auth/me/profile` and `POST /auth/teacher/register` from the "zero writes" count | Session requests, account writes and workspace writes are counted separately; the zero-write assertions include account writes, and the first data-changing request is asserted to follow the gate |

### Fourth round — a remote target is an audited entry, not a confirmation

A fourth review found the remote policy was a set of variables rather than a
target policy: `xdars.ir` was blocked by name, but any other destination for the
same server — a direct IP, an alias domain, a DNS name that resolves elsewhere —
was accepted with `LOADTEST_ENV=staging`, `ALLOW_REMOTE=1` and
`CONFIRM_REMOTE_TARGET=<host>`. "Production is never a load-test target" was
therefore not true.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | A remote target was authorized by three variables | any host outside `xdars.ir`, a public IP included, ran with `LOADTEST_ENV=staging ALLOW_REMOTE=1 CONFIRM_REMOTE_TARGET=…` | Remote access is authorized **only** by an entry in `STAGING_TARGETS` (`guard.js`): exact host, scheme, port and the addresses that environment answers from. The guard does not read those variables at all |
| 2 | A name was treated as the whole identity | an alias domain, or a DNS record pointing a staging name at production, passed | The target must prove what was reached: the peer address of one request to the API root has to be a committed address (`verifyStagingIdentity`), in Node (`staging-proof.mjs`) and in k6 (`setup`), and k6 pins the connection to it. A redirect, another address or no answer stops the run |
| 3 | The policy could itself authorize production | nothing stopped an entry naming a production host | An entry that names a production host, commits no address, has no exact host/scheme/port or duplicates a host and port is rejected; the production check still runs first |
| 4 | The seeder and the bootstrap could drift from the harness | each script read its own confirmation variables | Both call the same `resolveTarget` and then `proveStagingIdentity` before their first request; k6 uses the same `verifyStagingIdentity` and `stagingHostsPin` |

**The approved list is empty.** No staging environment exists (blocker 6), so
every non-local `BASE` is refused before the first request, and a refused target
produces zero HTTP requests in all three entry points. A remote run becomes
possible only through a reviewed commit that adds one entry — an owner decision,
never an environment variable.

### Remaining risks after this round

- **The staging identity proof is a first-hop address proof.** The committed
  address is compared against the peer address the run really reached, which
  defeats a direct IP, an alias and a DNS record that moves between environments.
  The gap that remained here — a DNS answer that changes *after* the proof — is
  closed by the fifth round below: both runtimes now pin every request to the
  proven address. It is still not a cryptographic attestation of the server: a
  proxy that terminates at the committed address is inside the policy.
- **The policy is a commit.** Anyone who can commit to `guard.js` can add an
  entry; that review is the control. The guard still rejects an entry in the
  production zone, so a careless commit cannot open `xdars.ir` itself.
- **The roster only exposes a masked national code.** The pre-flight comparison
  uses the API's own `***1234` mask; the authoritative identity check is the
  sign-in probe, which the API keys by national code. A conflict that shares
  both name and last four digits is caught by the probe, not by the mask.
- **The ownership marker lives in `OUT_DIR/fixtures.json`.** Losing it is safe
  (the seeder then requires an otherwise-empty workspace), but two environments
  sharing one `OUT_DIR` will refuse to run — deliberately.
- **Sign-in verification covers every emitted account, not a sample.** There is
  no `VERIFY_LOGINS`: `students.json` is written only when every row it carries
  has signed in — existing students before the import, imported ones after it. A
  `429` stops the run with instructions to wait for the auth window; the seeder
  never retries past the limiter, because working around it would be exactly the
  bypass it must not perform.
- **That completeness costs time.** One sign-in per student, paced by
  `VERIFY_PAUSE_MS` (default `500` ms): 200 students need at least ~100 s of
  probing on top of the import, and 2000 students ~17 min. A larger cohort needs
  the pause **raised** — never lowered — to stay inside the server's auth window,
  and a `429` at student 1500 means the whole run stops and starts again after
  the window resets.
- Blockers 6–10 above are unchanged: no staging host, no server-side metric
  collection, no approved SLO, and the harness has still never been executed
  against a real environment.

### Fifth round — a local alias, and a proof the run could walk away from

A fifth review found two remaining paths by which the guard's decision and the
address the run really reached could differ.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | A compose service name was local by name | `api` and `api-r12` were in `LOCAL_SERVICE_HOSTS`, so the guard never looked at the address the connection reached; another compose project, another network or a DNS search domain answering to the same name was "local" | No hostname is local. Local is a loopback address literal only (`127.0.0.0/8`, `::1`); `api`/`api-r12` are refused before the staging policy is read, with a message pointing at the published loopback port. Every other host is a remote target that needs an audited entry with a committed address |
| 2 | The identity proof covered one request, not the run | `staging-proof.mjs` read the peer address of a probe, and every later `fetch` resolved the name again — a DNS answer that changed after the proof moved the traffic; a redirect could too | The proven address is the run's pin: Node's client replaces the resolver for every request (`client.js`, including the student sign-in probes), k6 pins with `hosts` and `maxRedirects: 0`. A redirect is refused rather than followed, and TLS verification is untouched — the request is still made for the entry's hostname |
| 3 | A caller could still reach the network outside the pinned client | the seeder's sign-in probe used a bare `fetch` | every request in `seed.mjs` and `bootstrap-teacher.mjs` goes through the pinned client; a test asserts neither file calls `fetch` directly |

**The approved list is still empty**, and it stays empty until the owner decides
otherwise: `STAGING_TARGETS` is `[]`, so every non-local `BASE` is refused before
the first request, and a remote run remains impossible in all three entry points.
No staging environment was created, no load test was run and no request was sent
to any real host — the new tests use loopback listeners and fabricated policies
only (`tests/loadtest-target-pinning.test.js`).

**Stated limit.** Pinning controls the address the client connects to and the
name it verifies the certificate for; it is not a server attestation. A proxy that
terminates TLS at the committed address is inside the policy, and so is a person
with commit rights who adds an entry — that commit is the auditable control.

### Sixth round — local is an address, and k6 is validated in CI

A sixth review found that "local" still contained two entries that are not
destinations the guard can prove, and that the k6 script had never been loaded by
the real tool.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | `0.0.0.0` was treated as local | it is the *unspecified* address — what a server binds, not a peer a client can name. On Linux a connection to it lands on `127.0.0.1`; on other stacks it is refused | refused with an explicit message; local is `127.0.0.0/8` and `::1` only |
| 2 | `localhost` was local without controlling what it resolves to | its answer comes from `/etc/hosts`, the resolver and the stack's `127.0.0.1`/`::1` preference, so "local" was an assumption again | `localhost` is refused, `DEFAULT_BASE` is `http://127.0.0.1:4100/api/v1`, and every command in the README uses the literal |
| 3 | A local destination could not be shown to be unchangeable | the guard returned a name and relied on the runtime resolving it to loopback | the approved local target is an address literal, so nothing is resolved: Node connects to the literal, k6 receives the same literal and `hosts` stays empty. A hand-built "local" target carrying a name is refused by `connectionPin` |
| 4 | The k6 script had never been loaded by k6 in CI | k6 was not installed anywhere in the pipeline, so a parse or import error would first appear on the operator's machine | a `loadtest` CI job installs `v0.54.0` with its published checksum and runs `k6 inspect` against `127.0.0.1` with fabricated fixtures, asserting the exported scenario, the thresholds and an empty `hosts`; a second step proves `localhost` is refused in the init context |

**Runtime validation is not a load test.** `k6 inspect` executes the script's init
context and prints the exported options; it starts no VU, runs no scenario and
sends no request. No Smoke, Load, Stress, Spike or Soak run is part of CI, and
`STAGING_TARGETS` is still empty.

### Seventh round — the pin and the probe had to name the same address

A seventh review found that the two runtimes could pin and prove different
addresses of the same entry.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | The pin was chosen from the entry, the proof accepted any of its addresses | `stagingHostsPin` used `entry.addresses[0]` while `verifyStagingIdentity` accepted *any* committed address. An entry with two addresses could be proven by a probe that answered from the second one, and every VU would then be pinned to the first — the proof and the load were about different servers | an entry commits exactly one address (`guard.committedAddress`). A multi-address entry is refused at validation, so neither runtime can authorize a target from it, and no function falls back to "the first one" |
| 2 | k6 fixes `options.hosts` before the probe exists | `options.hosts` is built in the init context; `setup` runs afterwards, so k6 had no way to pin the address its own probe reached | the single-address policy makes the only acceptable probe answer and the pinned address the same value by construction, and `setup` re-checks the pin it will use against `probe.remote_ip` (`k6HostsPin`) — a run whose pin is not the proven address throws before a VU starts. Node's `connectionPin` returns the same value, so the runtimes cannot diverge |

**Why the policy is limited rather than worked around.** k6 offers no supported way
to set `hosts` after the init context, and the alternatives are the ones the
previous rounds removed: trusting DNS, ignoring the probe's answer, or choosing an
address at random. Restricting an entry to one address is the only option that
keeps "the pin is the address the proof covered" true by construction. Node could
pin a multi-address entry's proven address, but the policy is shared and reviewed
once, so a policy k6 cannot honour is refused for both runtimes.

**No request and no load.** The new suite uses fabricated policies and loopback
listeners only (`tests/loadtest-k6-destination-parity.test.js`), and the `loadtest`
CI job runs it: a single address pins the proven address, a multi-address entry is
refused before the probe, and an off-list or mismatched probe answer stops the run.
`STAGING_TARGETS` is still empty, and no VU was started.

### Eighth round — RESET proved ownership by name

An eighth review found that the delete decision still rested on a label.

| # | Finding | Before | After |
| --- | --- | --- | --- |
| 1 | A prefix authorized a delete | `RESET` deleted every exam whose title started with `R12 Load Test Exam` and every question whose text started with `R12 question`, so a foreign row carrying that prefix could be removed | ownership is `seed-manifest.json` in `OUT_DIR`: the workspace id, run id, version and the exact ids the server returned. A prefix is a label, never a delete decision |
| 2 | Ownership could be lost between a create and the output step | ids reached `fixtures.json` only at the end of the run, so an interruption left created rows with no record | every create's id is written to the manifest immediately and read back before the next create; a create without an id, or an unconfirmed write, stops the run |
| 3 | A failed delete could read as a success | the reset counted attempts, and there was no manifest to prune | only a confirmed delete is counted and pruned; a refused delete is logged as kept, stays in the manifest and is never reported as removed |
| 4 | A missing or foreign manifest had no fail-closed path | there was no manifest to fall back to, and the prefix stood in for it | a missing, corrupt, incomplete or unknown-version manifest, or one from another workspace, stops `RESET` before its first `DELETE` and says a safe reset needs a fresh environment |

**Scope.** Only `tools/loadtest` and its tests and docs changed.
`STAGING_TARGETS` is still empty, the production guard is unchanged, no product
code, schema, database or release path was touched, and no load test was run. The
new tests use fabricated fixtures and a stubbed API only
(`tests/loadtest-record-ownership.test.js`).

## 8. Decisions the owner has to make

1. **Staging host**: which provider, which size, and who pays for it. Without it,
   blockers 6 and 10 cannot close.
2. **Thresholds**: adopt the provisional p95/p99 values as the SLO, or supply
   different ones.
3. **Pool instrumentation**: is a small change to the data source (timing
   `pool.connect()` and exposing it in the admin health centre) acceptable?
   Without it, pool saturation can only be inferred.
4. **Query latency**: may `pg_stat_statements` (or
   `log_min_duration_statement`) be enabled on the host?
5. **Shared-NAT scenario**: do real schools sit behind one address? If yes, that
   scenario needs its own documented run, because it changes how the API keys its
   rate limits.
