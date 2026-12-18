# Exam-cycle load testing

A k6 harness that simulates real student exam activity against the Xdars API:
sign-in, dashboard, assigned exams, opening an exam, repeated answer autosaves
with think time, a single submission and reading the result.

It exists to answer one question: **how many students can take an exam at the
same time before the system stops behaving?** Everything here is built so that
question can only ever be asked of a disposable environment.

> **Status.** The harness, the target guard, the seeder and their tests are in
> the repository. It has **not** been run against any real environment — no
> staging host exists yet. See `docs/R12-LOAD-TESTING-PLAN.md` for what is still
> missing (server-side metrics, a dedicated staging host, owner decisions).

---

## 1. Safety: the target guard

`guard.js` is imported by both the k6 script and the seeder, and it runs **before
the first request is built**. If it refuses the target, no HTTP is sent at all.

| Target | Result |
| --- | --- |
| `xdars.ir` and **every** subdomain (`exam.xdars.ir`, `www`, `app`, …) | **Refused, always.** No flag can open it. |
| A loopback **address literal**: `127.0.0.0/8` (`127.0.0.1`, `127.20.30.40`, …), `::1` | Allowed, environment `local` |
| `localhost` | **Refused.** It is a name: its answer comes from the resolver and the hosts file, so a local run resolves no names. Use `127.0.0.1` |
| `0.0.0.0` or `::` | **Refused.** The unspecified address is a bind address for a listener, not a destination |
| A compose service name such as `api` or `api-r12` | **Refused.** A name is not a destination; use the published loopback port |
| **Any other single-label name** (`api2`, `r12-api`, `web`, `db`, …) | Remote: refused unless it is an approved entry (see below) |
| A private address (`10.x`, `192.168.x`) | Remote: refused unless it is an approved entry |
| A direct public IP, an alias domain, any other host | Remote: refused unless it is an approved entry |
| `LOADTEST_ENV=production` | Refused, for every target |
| Non-http(s) URL, credentials in the URL, malformed host, port outside 1–65535 | Refused |

"Local" means a **loopback address literal and nothing else**. It used to be
"anything without a dot", then "loopback plus the service names `api` and
`api-r12`", and both were claims about the operator's setup rather than about the
address the socket reaches. A name can answer from another compose network,
another project or a DNS search domain, so no hostname is local — and that
includes `localhost`, whose answer depends on `/etc/hosts` and the stack's
address preference. `0.0.0.0`/`::` are refused too: the unspecified address is
what a server *binds*, not a destination a client can prove it reached.

Because the approved local target is an address literal, a local run resolves
**nothing**: Node connects to the literal and k6 receives the same literal as
`BASE` (its `hosts` pin stays empty), so no DNS answer can move a local request
after approval. `api`, `api-r12`, `localhost` and `0.0.0.0` are refused with a
message naming `127.0.0.1` instead. Adding a name back is not a supported change —
a remote target has to be an audited entry with a committed address, because that
is the only thing whose destination can be proven.

The production refusal is checked **before** the staging policy is even read, so
it has no opt-out by construction. The whole `xdars.ir` zone is blocked, not just
today's hostnames: a staging site parked in the production zone is still
production traffic.

### Remote targets: an audited entry, and an identity proof

A name is not an environment. Blocking `xdars.ir` by name alone left every other
route to the same server open — a direct IP, an alias domain, a DNS name that
resolves elsewhere — and the old policy accepted any of them with three
confirmation variables. **No environment variable authorizes a remote target
now.** `LOADTEST_ENV`, `ALLOW_REMOTE` and `CONFIRM_REMOTE_TARGET` are not read by
the guard at all; setting them changes nothing.

A remote target is authorized only by an entry in `STAGING_TARGETS`
(`tools/loadtest/guard.js`), which is the committed, reviewed policy:

```js
{ host: 'staging.example.net', scheme: 'https', port: '443',
  addresses: ['203.0.113.10'], note: 'R12 disposable staging VPS, owner-approved' }
```

The entry is exact — host, scheme and port — and `addresses` holds **exactly one**
address, which is what turns a name into a proof. One address rather than a list is
a k6 constraint, not a convenience: k6 fixes `options.hosts` in the init context,
before `setup` can send the probe, so a k6 run can only be pinned to a value chosen
before the proof. If an entry committed several addresses, the probe could answer
from one and the VUs would be pinned to another. A multi-address entry is therefore
refused at validation (`guard.committedAddress`), in Node and in k6 alike.

After the entry authorizes the target, the run has to prove it reached *that*
environment:

- **Node** (`seed.mjs`, `bootstrap-teacher.mjs`): one request to the API root, and
  the socket's peer address must be the entry's single committed address
  (`staging-proof.mjs` → `verifyStagingIdentity`). A redirect, a different
  address or no answer stops the run before any other request. That address then
  becomes the run's **pin**: every later request — including the student sign-in
  probes — resolves the host to it through a replaced resolver, so a DNS answer
  that changes after the proof moves nothing.
- **k6**: the same shared decision in `setup()`, plus `hosts: stagingHostsPin(...)`
  so the connection is pinned to the committed address instead of a DNS answer,
  and `maxRedirects: 0` so a `Location` header can not move the run elsewhere.
  `setup` then checks that the pin it will use is the address its probe reached
  (`k6HostsPin`): a run pinned to an address the proof never covered stops before
  a VU starts.

Neither runtime follows a redirect, and neither touches TLS verification: the
pinned request is still made for the entry's hostname, so SNI and
certificate/hostname checking apply to the name the entry authorizes, and the pin
only decides where the socket connects.

So a direct IP is refused (it is not the entry's host), an alias of a staging name
is refused (the entry names one exact host), and a staging name that starts
answering from another address is refused at the proof. A policy entry that names
a production host, commits no address or more than one, or duplicates a host and
port is rejected outright, so a mistaken commit cannot authorize production either.

**The shipped list is empty, on purpose.** No staging environment exists
(R12 plan, blocker 6), so every non-local `BASE` is refused before the first
request. Enabling a remote run is an owner decision that lands as a reviewed
commit adding one entry — never as a flag.

Residual limits, stated rather than hidden: the proof is a first-hop address
proof — the connection really has to reach the committed address, and every later
request is pinned to it, but the remote server itself is not cryptographically
attested, so a proxy that terminates at the committed address is inside the
policy. A person with commit rights can add an entry; that commit is the auditable
control. A local run addresses a loopback literal, so there is no name to resolve
and nothing to prove.

### Runtime validation in CI — and what it is not

`.github/workflows/ci.yml` has a `loadtest` job that installs a pinned k6
(`v0.54.0`, verified against the checksum published with the release) and runs
`k6 inspect` on `k6-exam-cycle.js` with `BASE=http://127.0.0.1:4100/api/v1` and
two fixture files fabricated inside the job. `k6 inspect` executes the script's
init context — the guard, the imports and the exported options — and prints those
options as JSON, so the job proves the script loads and parses in the real k6
runtime and that a local target pins no hostname. It starts no VU, runs no
scenario and sends no request, and a second step asserts that `localhost` is
refused before a request exists. A third step runs
`tests/loadtest-k6-destination-parity.test.js` in the same job: with fabricated
policies it proves that a single-address entry pins the address its probe proved,
that a multi-address entry is refused before the probe, and that an off-list or
mismatched probe answer stops the run.

**This is runtime validation, not a load test.** No Smoke, Load, Stress, Spike,
Soak or Breakpoint run happens in CI: each one needs an approved
`STAGING_TARGETS` entry (the list is empty) and a disposable environment, which is
an owner decision, not a pipeline step.

Reset/cleanup in the seeder additionally requires `RESET=1` **and**
`CONFIRM_RESET=1`.

Verifying the guard needs no server at all — it is covered by
`tests/loadtest-guard.test.js`, `tests/loadtest-target-pinning.test.js` and
`tests/loadtest-k6-destination-parity.test.js`.

---

## 2. What one VU actually does

The scenario is `per-vu-iterations` with `vus: VUS, iterations: 1`. One VU is one
student, and it does the following exactly once per run:

| Step | Request | Count per VU |
| --- | --- | --- |
| sign in | `POST /auth/student/login` | **1** (never retried) |
| own account | `GET /auth/me` | 1 |
| assigned exams | `GET /student/assignments` | 1 (and the fixture must be in the list) |
| open the exam | `POST /student/assignments/:id/start` | **1** (never retried) |
| answer saves | `PUT /student/attempts/:id/answers/:qid` | many, spread over `HOLD` |
| submit | `POST /student/attempts/:id/submit` | **1** (never retried) |
| result | `GET /student/attempts/:id/result` | 1 |

The session token from the single sign-in is reused for every later request, so
a VU never signs in twice and a run never doubles its login traffic.

### The hold window

`HOLD` is not a k6 stage: it is the length of the answer-saving loop **inside**
the iteration. Each VU keeps answering until `HOLD` seconds have passed, then
submits. That is why the VUs are genuinely busy during the hold instead of
sitting idle after one cycle — the defect the audit found in the previous
harness, where every VU ran one cycle and then did nothing.

Between saves each VU waits a random `THINK_MIN`–`THINK_MAX` seconds (default
**15–30 s**, i.e. a student reading a question), so a 60-second hold produces
about two to four saves per student instead of a tight request loop. The last
pause is clipped to the deadline.

`RAMP` staggers the VUs' start times across the first `RAMP` seconds inside their
own iteration — a ramp without a second iteration, so nobody signs in twice.

### The save cap must cover the window

The number of saves a VU can make inside `HOLD` is bounded by its think time:
`floor(HOLD / THINK_MIN) + 1`. `MAX_SAVES` defaults to exactly that, so the cap
is never the reason a VU stops answering. An explicit `MAX_SAVES` below it is
refused at init:

```
MAX_SAVES=200 would end the hold early: HOLD=14400s with THINK_MIN=15s can hold
961 saves. Raise MAX_SAVES to 961 or more (or omit it), or shorten HOLD — a VU
that stops answering before its deadline is an idle VU, not a load test
```

If a run still reaches the cap before its deadline (a think time that does not
sleep), the cycle records `hold_truncated`, fails the run's own `hold window
kept` check and is **not** counted as a completed cycle. A documented soak is a
soak only if every VU stayed active for the whole window.

### Controlled answers vs real errors

| Response | Meaning | Reported as |
| --- | --- | --- |
| `201` + `duplicate: true` on submit | the real idempotency contract: this attempt was already submitted | `duplicate_submits` (a first submit that hits it is an integrity anomaly and fails `submit_success`) |
| `409` / `410` / `423` | already submitted, expired, locked | `controlled_conflicts`, ends that VU's cycle, never retried |
| `429` | rate limited | `rate_limited_responses` |
| `5xx`, timeout, network error, unexpected `4xx` | infrastructure or contract failure | `real_error_rate` |

`http_req_failed` is deliberately **not** used as the gate: it counts a
controlled `409` as a failure, which is exactly the confusion this harness
removes. The gates are the per-step metrics below.

---

## 3. Metrics and thresholds

Every step has its own Trend, so a slow answer save can never hide behind a fast
login.

| Metric | Type | Gate |
| --- | --- | --- |
| `login_ms` | Trend | p95 < 1500, p99 < 3000 |
| `me_ms` | Trend | p95 < 1200, p99 < 2500 |
| `assignments_ms` | Trend | p95 < 1200, p99 < 2500 |
| `start_ms` | Trend | p95 < 2000, p99 < 4000 |
| `save_ms` | Trend | p95 < 800, p99 < 1600 |
| `submit_ms` | Trend | p95 < 3000, p99 < 6000 |
| `result_ms` | Trend | p95 < 1200, p99 < 2500 |
| `login_success`, `me_success`, `assignments_success`, `start_success`, `save_success`, `submit_success`, `result_success`, `cycle_success` | Rate | **≥ 0.99** |
| `real_error_rate` | Rate | < 0.01 |
| `semantic_failures` | Counter | **must be 0** |
| `answers_saved`, `answer_save_failures`, `attempts_started`, `attempts_resumed`, `attempts_submitted`, `results_received`, `duplicate_submits`, `cycles_completed`, `controlled_conflicts`, `rate_limited_responses` | Counter | reported |

### One request, one sample

Each operation's Rate receives **exactly one sample per request** — `true` for a
2xx, `false` for anything else, including a controlled `409`/`410`/`423`/`429`.
Whether a 2xx *body* means what the step needs is a separate signal
(`semantic_failures`), so a response can never be counted twice. `cycle_success`
also receives exactly one sample per VU, including a VU whose cycle stopped at
login: a failed cycle is a sample, not an absent one.

| Semantic failure | Meaning |
| --- | --- |
| `assignment_not_listed` | the seeded assignment is not in the student's own list — fixtures and cohort disagree |
| `attempt_missing`, `attempt_no_questions` | `start` answered 2xx but there is no usable attempt to answer |
| `attempt_expired` | the attempt expired mid-run: HOLD is too long for the exam duration |
| `duplicate_submit` | a **first** submit answered `duplicate: true` — the attempt was already finished |
| `result_missing` | the result read answered 2xx with no body |
| `hold_truncated` | the save cap was reached before the deadline: the VU went idle (see below) |

The rules are executed by `tools/loadtest/cycle.js`, and the sample counts per
path are asserted by `tests/loadtest-metrics.test.js` — not by reading the k6
script.

> **These time values are provisional starting points, not an approved SLO.**
> They are meant to be re-baselined on the real staging host, and only the owner
> can adopt them as a target.

The summary prints `avg, min, med, max, p(90), p(95), p(99)` for every Trend.

---

## 4. Setup

1. Create a **disposable** database and migrate it with the app's own runner:

   ```sh
   docker compose exec -T db psql -U cmec -d postgres -c "CREATE DATABASE r12_load"
   docker compose run --rm --no-deps \
     -e DATABASE_URL="postgres://cmec:<local-dev-password>@db:5432/r12_load" migrate
   ```

2. Start an API instance against that database on its own port (4100 keeps it
   apart from the dev stack on 4000) and wait for
   `GET /api/v1/health/ready` to answer `200`.

3. Bootstrap the load teacher **once**, with the separate script — the seeder
   never creates an account:

   ```sh
   BASE=http://127.0.0.1:4100/api/v1 node tools/loadtest/bootstrap-teacher.mjs
   ```

   It registers the account, completes its profile and proves both by re-reading
   `GET /auth/me`. Registration is `pending` by default: on the disposable
   environment set the platform setting `registration.policy` to `open` (so
   registration activates the account) or approve the account through the admin
   surface (`POST /admin/teachers/:id/approve`) and re-run the script. It never
   bypasses that decision, never retries a `429`, and is idempotent — an account
   that already signs in with a complete profile is left untouched.

4. Seed fixtures:

   ```sh
   BASE=http://127.0.0.1:4100/api/v1 OUT_DIR=/tmp/r12 node tools/loadtest/seed.mjs
   ```

   The seeder writes `fixtures.json` (exam and assignment id per level),
   `students.json` (national code + password per student),
   `students-manifest.json` (the workspace id and a SHA-256 of every national
   code this `OUT_DIR` created — the proof of which accounts are its own) and
   `seed-manifest.json` (the workspace id, run id, manifest version and the exact
   ids of the class, questions, exams and assignments this `OUT_DIR` created —
   the proof of which records `RESET` may delete).

   `OUT_DIR` is owner-only: it is created (or tightened) to `0700`, and each
   file is written atomically as a `0600` temporary file renamed over its
   target, so an interrupted run leaves the previous file intact and a
   pre-existing world-readable file is replaced rather than written through.
   The mode is read back after the write; a filesystem that can not enforce it
   (FAT/exFAT, some network or overlay mounts) stops the seeder before its
   first request instead of leaving credentials readable. See
   `tools/loadtest/secure-output.js`.

---

## 5. Running

The seeder and the harness must agree on the same fixtures, so mount the
seeder's output directory at `/scripts`.

```sh
docker run --rm --network host \
  -v "$PWD/tools/loadtest:/lt:ro" -v /tmp/r12:/scripts:ro \
  -e BASE=http://127.0.0.1:4100/api/v1 \
  -e LEVEL=50 -e VUS=50 -e HOLD=60 \
  grafana/k6:0.54.0 run /lt/k6-exam-cycle.js
```

`--network host` makes the API on the host's `127.0.0.1:4100` reachable. That is
the only supported way to reach a local API: a compose service name such as
`api` and the name `localhost` are **refused**, because the guard can not prove
what address either resolves to. Publish the API on a loopback port and address
the loopback literal (`127.0.0.1`, or `[::1]` for an IPv6-only listener). Any
other host is remote and is refused unless it is an approved entry in
`STAGING_TARGETS`.

### Exact local smoke command

A smoke run is **5 VUs, one small level, a short hold, short think time**: it
answers "does the whole cycle work end to end", not "how fast is it".

```sh
# 1. seed a tiny level for the smoke
BASE=http://127.0.0.1:4100/api/v1 OUT_DIR=/tmp/r12 STUDENTS=5 LEVELS=5 QUESTIONS=5 \
  node tools/loadtest/seed.mjs

# 2. five students, 30-second hold, 5-10 second think time
docker run --rm --network host \
  -v "$PWD/tools/loadtest:/lt:ro" -v /tmp/r12:/scripts:ro \
  -e BASE=http://127.0.0.1:4100/api/v1 \
  -e LEVEL=5 -e VUS=5 -e HOLD=30 -e THINK_MIN=5 -e THINK_MAX=10 \
  grafana/k6:0.54.0 run /lt/k6-exam-cycle.js
```

A smoke run passes when every success Rate is `1.00`, `duplicate_submits` is 0
and `cycles_completed` equals the number of VUs.

### Parameters

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASE` | `http://127.0.0.1:4100/api/v1` | API root. Subject to the guard: local is a loopback address literal only. |
| `LOADTEST_ENV` | `local` | `local` or `staging` only. A label for the log: it authorizes nothing. |
| `LEVEL` | `50` | Which seeded level's exam/assignment to use. |
| `VUS` | `LEVEL` | Number of students. |
| `OFFSET` | `0` | Index into `students.json`, to pick a different cohort. |
| `RAMP` | `0` | Seconds over which VU start times are staggered. |
| `HOLD` | `60` | Seconds each VU keeps answering before submitting. |
| `THINK_MIN` / `THINK_MAX` | `15` / `30` | Think time between saves, in seconds. |
| `MAX_SAVES` | derived: `floor(HOLD/THINK_MIN)+1` | Optional cap on saves per VU. A value below the window's capacity is refused at init. |
| `SHARED_NAT_IP` | unset | **Opt-in only.** Send this one address as `X-Forwarded-For` for every VU, to simulate a school behind one NAT. |
| `FIXTURES` / `STUDENTS` | `/scripts/…` | Where the seeder's output is mounted. |

**No synthetic client address is sent by default.** The previous harness invented
a distinct `X-Forwarded-For` per VU, which hid the real shared-IP behaviour (and
with `TRUST_PROXY=1` it actually changed how the API keyed its rate limits). A
shared-NAT run is now an explicit scenario you opt into.

### Seeder parameters

| Variable | Default | Meaning |
| --- | --- | --- |
| `STUDENTS` | `200` | Students to seed (max 2000), imported in batches of 500. |
| `QUESTIONS` | `10` | MCQ questions (max 60). |
| `LEVELS` | `50,100,200` | Levels to build an exam + assignment for. |
| `RUN` | epoch ms | Run id. Every exam title carries it, so a rerun gets fresh exams instead of hitting finished attempts. |
| `RESET` + `CONFIRM_RESET` | off | Remove only the exams, assignments and questions whose ids this `OUT_DIR`'s `seed-manifest.json` records for the same workspace. A title or text prefix never authorizes a delete; without the manifest `RESET` refuses. |
| `VERIFY_PAUSE_MS` | `500` | Pause between the per-student sign-in probes. Every emitted account is verified; a `429` is never retried. |
| `TEACHER_EMAIL` / `TEACHER_PASSWORD` | `r12.teacher@example.test` / `LoadTest123!` | The load teacher. It must already exist — bootstrap it once with `bootstrap-teacher.mjs`; the seeder only signs in. |

### No write before the ownership gate

The seeder's only request in front of the gate is the teacher sign-in, which is a
session and not data. It never registers an account and never changes the
teacher profile: both belong to the separate bootstrap step above. So until every
inventory read and the ownership check have passed, the run is **reads only** —
no class, student, exam, question, assignment, import, reset or profile write.

That is a guarantee about the seeder, not about the whole session: bootstrap
writes the account before the seeder starts, and the seeder writes its fixtures
after the gate. A failed read anywhere in front of the gate therefore leaves the
environment exactly as it was.

### Workspace ownership

A slug is not a proof of ownership. Before its first write the seeder requires
all of:

1. the API reports the signed-in load-test teacher as the workspace **owner**
   (`role: "owner"`, which the server derives from `workspaces.owner_user_id`);
2. the slug **and** the name are the seeder's own (`r12-load-workspace`,
   `R12 Load Workspace`);
3. either a previous run recorded this workspace id in `OUT_DIR/fixtures.json`,
   or the workspace holds no content the seeder did not create.

Otherwise it stops with zero writes and names the reason. Use one `OUT_DIR` per
environment: the recorded workspace id is the marker that keeps a later run from
seeding a different workspace. `RESET` runs only after this gate, and even then
it deletes only ids recorded in `seed-manifest.json` for the same workspace —
never a class, a student or a foreign row.

### Record ownership and RESET

A prefix is a label, not a proof: any teacher can title an exam
`R12 Load Test Exam …`. So the seeder records ownership of what it creates.

`seed-manifest.json` in `OUT_DIR` carries the manifest `version`, the
`workspaceId`, the `runId` and `createdAt`, and the exact ids the server returned
for the class, questions, exams and assignments this `OUT_DIR` created. Every
create is followed immediately by a manifest write — atomic, `0600` inside the
`0700` `OUT_DIR` — that is read back before the next create runs. A create whose
response carries no id, or a manifest write that can not be confirmed, stops the
run.

`RESET` deletes a row only when its id is listed in that manifest **for the same
workspace**. It reads exams, assignments and questions first (a failed read
deletes nothing), then deletes the manifest's assignments, exams and questions in
that order. A foreign exam or question that happens to carry the R12 prefix is
left untouched, and so is a foreign assignment attached to an R12-prefixed exam.

Fail-closed: no manifest, a manifest from another workspace, an unknown version,
a malformed or incomplete file, or a missing list all stop the run before its
first DELETE. A delete the server refuses (an exam with attempts, for example) is
logged as kept, is not counted as removed, and keeps its id in the manifest so a
later reset can retry it — a refused delete is never reported as a success.

Legacy data: `students-manifest.json` and the workspace id in `fixtures.json` are
kept unchanged, but neither is used to claim ownership of an exam, question or
assignment. A row created by an older run that has no id in `seed-manifest.json`
is **not** deletable — a prefix can not stand in for the missing proof. Without
the manifest a safe `RESET` is impossible: use a fresh `OUT_DIR` and a fresh
disposable database.

### Fail-closed reads

Every list the seeder decides from — classes, exams, questions, students,
assignments — is read through one helper that stops the run on any network,
permission or API error, naming the endpoint and the reason. A failed read is
**never** read as an empty list: an ownership verdict or a reset computed from a
list that could not be read would be a guess. `RESET` reads all three lists
before its first delete, so a read failure leaves the workspace untouched.

### Student reconciliation and sign-in verification

The roster only exposes the API's mask, `***1234`, and a mask is the last four
digits: two different national codes can share it, so a mask match is
corroboration, never proof of identity. The proof is `students-manifest.json`,
which the seeder writes into the same `OUT_DIR` and binds to one `workspaceId`:

- an existing student counts as "ours" only when the manifest records **that
  exact national code** (SHA-256) for this workspace; a mask match without that
  entry stops the seeder as unproven;
- a manifest from another `OUT_DIR`/workspace, or one that can not be read,
  stops the seeder instead of being treated as empty;
- a row with the seeder's name but a different national code, two rows with the
  same name, or an existing student without a national code stops it as before.

The authoritative check is a real sign-in probe, which the API keys by national
code, and it runs for **every** account written to `students.json` — existing
students before the import, imported ones afterwards. `students.json` is only
written when every row it carries was proven; there is no sample size that makes
an unverified credential safe. A `429` stops the run with instructions to wait
for the auth window: the seeder never retries past the limiter and never emits
credentials it could not confirm.

---

## 6. Scenario taxonomy

| Scenario | Shape | What it answers | Example |
| --- | --- | --- | --- |
| **Smoke** | 5 VUs, one small level, 30 s hold, think 5–10 s | Does the whole cycle work end to end? | §5 |
| **Baseline** | VUS = the expected real cohort, `RAMP=0`, one hold | What does one realistic cohort look like on an idle system? The reference for every later comparison. | `VUS=50 HOLD=300` |
| **Load** | Ramp to the expected peak over minutes, hold for the length of a real exam | Does the system stay inside its thresholds at expected peak? | `VUS=200 RAMP=120 HOLD=1800 THINK_MIN=15 THINK_MAX=30` |
| **Stress** | Ramp past the expected peak until thresholds break | Where does it break, and what breaks first? | `VUS=400 RAMP=300 HOLD=1800` |
| **Spike** | Sudden jump (short ramp) then hold | Does a burst of students arriving at once (exam start) degrade the system or recover? | `VUS=200 RAMP=10 HOLD=600` |
| **Soak** | Moderate VUs for hours | Do memory, connections or pool usage drift over time? | `VUS=50 HOLD=14400` (4 h) — the derived cap is **961** saves, so each VU stays active for the full window |
| **Breakpoint** | Step the level up between runs until a gate fails | The highest level that still passes, and the first metric to fail. | 50 → 100 → 200 → 300 … |
| **Recovery** | Breakpoint run, then a smoke run immediately after | Does the system return to baseline once load stops? | breakpoint, then §5 |

Rules that apply to all of them:

- **HOLD must stay well below the seeded exam duration** (60 min). If an attempt
  expires mid-run, saves start answering `410`, which is a controlled response
  and correctly lowers `save_success`.
- `RAMP` staggers start times but does not change the login count: still exactly
  one per VU.
- Every level has its own exam and assignment, so levels never collide; every
  run has its own `RUN` id, so a rerun never reuses an exhausted exam.
- Rate limits are real: sign-in is 10 attempts per 15 minutes per
  (address + identity) and the address-wide failure budget only counts failed
  sign-ins. One login per VU with correct credentials stays inside that; a
  harness that retried a failed login would not.

---

## 7. Integrity checks after a run

```sql
-- no student may have two attempts for the same assignment
SELECT count(*) FROM (SELECT assignment_id, student_id FROM exam_attempts
  GROUP BY 1,2 HAVING count(*)>1) d;

-- every attempt keeps exactly one row per question
SELECT count(*), min(c), max(c) FROM
  (SELECT attempt_id, count(*) c FROM exam_answers GROUP BY 1) x;

-- no duplicate answer rows
SELECT count(*) FROM (SELECT attempt_id, question_id FROM exam_answers
  GROUP BY 1,2 HAVING count(*)>1) d;

-- every saved answer is a valid option index for its own question snapshot
SELECT count(*) FROM exam_answers a
  JOIN exam_attempts t ON t.id = a.attempt_id
  JOIN LATERAL jsonb_array_elements(t.snapshot->'questions') q
    ON (q->>'id') = a.question_id::text
  WHERE jsonb_typeof(a.answer) = 'number'
    AND (a.answer)::text::int >= jsonb_array_length(q->'options');
```

A repeated submit must answer `201` with `{ "duplicate": true }` — not `409`.

---

## 8. What this harness still cannot see

Client-side latency is only half of a capacity answer. CPU, RAM, disk I/O,
PostgreSQL connections, pool saturation, query latency and Passenger process
memory are **not** collected by k6. The collection plan — including which of
these cPanel/LiteSpeed/Passenger already expose and which need a separate tool —
is in [`docs/R12-LOAD-TESTING-PLAN.md`](../../docs/R12-LOAD-TESTING-PLAN.md).
