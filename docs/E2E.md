# End-to-end tests (`tests/e2e`)

These tests exercise the **real HTTP surface of a running server**: they register
accounts through the application's own routes, create classes, students,
questions, exams and assignments over HTTP, and then read back the responses and
the rows the server wrote. Nothing in this directory asserts that a string
appears in a source file.

They are *API-level* end-to-end tests, not browser tests. §1 explains why, and
§6 states the browser gap plainly.

---

## 1. Tooling: what already exists in this repository

Checked before writing anything, because the rule is "do not add a new heavy
tool if one exists":

| Where | What was found |
| --- | --- |
| `package.json` | `devDependencies`: `terser` only. Scripts: `test`, `build`, `package`, `serve` (plus `test:e2e`, added with this suite). |
| `backend/package.json` | `devDependencies`: TypeScript and type packages only. No test runner beyond `node --test`. |
| `.github/workflows/ci.yml` | `actions/checkout`, `actions/setup-node`, `docker/login-action`. No browser job. |
| repo-wide search for `playwright`, `puppeteer`, `cypress`, `selenium`, `webdriver`, `jsdom` | Two hits, both prose: `docs/MODERNIZATION.md:28` and `docs/UPGRADE-REPORT.md:161` describe Playwright as a *future* suggestion. No dependency, no config, no installed package. |

**Conclusion:** there is no browser automation tool in this repository, and the
task rule forbids adding Playwright. The suite therefore drives the API. A
browser-level suite is still a genuine gap — see §6.

The suite uses only `node:test`, `node:assert`, `fetch` (Node 24) and the
backend's own `pg` dependency for the four fixture steps in §4. No new
dependency was added anywhere.

---

## 2. What is covered

### `tests/e2e/teacher-student-flow.test.js` — the happy path (23 tests)

| Priority flow | Subtests |
| --- | --- |
| Teacher: registration → approval gate → login | 1–3 |
| Teacher: dashboard/workspace (blocked until the profile is complete) | 4–5 |
| Teacher: create class | 6 |
| Teacher: register student (national code + password, masked on read) | 6 |
| Teacher: create exam from the question bank → publish (frozen snapshot) | 7 |
| Teacher: assign the exam to the class | 7 |
| Student: login with national code + password | 8 |
| Student: list the assignments they are allowed to see | 9 |
| Student: start attempt (paper without the answer key) | 10 |
| Student: save answers (multiple choice + essay) | 11 |
| Student: resume after a reload (`GET /student/attempts/:id`) | 12 |
| Student: submit → automatic grading, essay parked for the teacher | 13 |
| Student: duplicate submit is idempotent (one grading record) | 14 |
| Student: result hidden before the release | 15 |
| Teacher: view submissions and the answer key (teacher-only route) | 16 |
| Teacher: finalize refused while a manual score is missing | 17 |
| Teacher: grade the essay | 18 |
| Teacher: finalize → release | 19 |
| Student: view the released result (score, feedback, key) | 20 |
| Teacher: exam report aggregates the real submission | 21 |
| Cleanup verified: every created row deleted, audit trigger restored | 22 |

### `tests/e2e/exam-controls.test.js` — the three exam controls (5 tests)

| Behaviour | Subtest |
| --- | --- |
| The three controls are stored as the teacher set them | 1 |
| The attempt is frozen under the controls, in a stable order (shuffle) | 2 |
| A write behind the furthest question is refused (no going back) | 3 |
| A supervision event is recorded server-side and reaches the teacher | 4 |
| An exam saved without the controls keeps the old behaviour | 5 |

### `tests/e2e/negative-security.test.js` — boundaries and security (17 tests)

| Requirement | Subtest |
| --- | --- |
| Cookie-session write without the CSRF token is refused (browser contract) | 1 |
| Expired session is rejected (401) | 2 |
| Student sees only their own workspace's assignments | 3 |
| Student cannot start another workspace's assignment (404, no attempt created) | 4 |
| Student cannot read/save/submit another student's attempt (403) | 5 |
| Student cannot use another workspace's teacher routes (403) | 6 |
| Teacher cannot reach another workspace's exam/roster/report/submissions (403) | 7 |
| Student cannot fetch the answer key (preview, published snapshot, bank question) | 8 |
| The student paper itself carries no `correct` / `correctAnswer` / `explanation` | 9 |
| Student without a valid class can neither list nor start (403, no attempt created) | 10 |
| Eight simultaneous starts create exactly one attempt | 11 |
| Two simultaneous submits grade the sheet exactly once | 12 |
| Disallowed upload type / MIME mismatch rejected (422), nothing stored | 13 |
| A real image is stored, re-encoded to WebP, served `private, no-store`, owner-only | 14 |
| The photo consent checkbox is **not** enforced by the API (documented gap) | 15 |
| Cleanup verified | 16 |

---

## 3. Running the suite

The API is not published on the host; the `api` service is only reachable inside
the compose network. Run the suite **inside the api container**, where
`DATABASE_URL` and the national-code keys are already set:

```bash
docker compose --project-name app --project-directory "$BASE44_PROJECT_ROOT" \
  -f "$BASE44_CONFIG_ROOT/docker-compose.base44.yml" \
  exec -T api sh -lc 'cd /workspace && node --test tests/e2e/*.test.js'
```

One file:

```bash
docker compose --project-name app --project-directory "$BASE44_PROJECT_ROOT" \
  -f "$BASE44_CONFIG_ROOT/docker-compose.base44.yml" \
  exec -T api sh -lc 'cd /workspace && node --test tests/e2e/negative-security.test.js'
```

Or the npm script (same thing, from inside the container):

```bash
docker compose ... exec -T api sh -lc 'cd /workspace && npm run test:e2e'
```

CI runs the same suite automatically, as its own job — see §7 for how the
`e2e` job stands up its database, migrations, API server and throwaway keys.

Environment variables the suite understands:

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_BASE_URL` | `http://127.0.0.1:4000/api/v1` | Where the API listens. From the host, through the dev server, use `http://localhost:3000/api/v1`. |
| `E2E_DATABASE_URL` | `DATABASE_URL` | The database the fixture steps and the cleanup use. |

`npm test` at the repo root (`node --test tests/*.test.js`) does **not** pick
these up on purpose: they need a live stack, a migrated database and the
identity keys, so they must not run in the dependency-free frontend job.

The suite fails fast if `GET /health/ready` is not 200. The dev stack rebuilds
with `tsc --watch` + `node --watch`; wait for the container to settle after an
edit, otherwise a restart in the middle of a request fails the run (loudly, which
is correct).

One budget to know about: `PUT/GET /students/:id/photo` sits behind the photo
ingress guard, which allows **60 requests per minute per address** (and two in
flight). The suite spends about seven of them per run, so a tight loop of more
than ~8 runs inside one minute will get a real `429 RATE_LIMITED` on the photo
subtests — that is the product's own limit working, not a defect. Wait out the
minute, or run the suites one at a time while iterating.

---

## 4. Fixtures: the four SQL steps, and why each one exists

Everything is created through the application's own HTTP routes. Direct SQL is
used for exactly four fixture steps, each because no HTTP route may do it:

1. **Approve the teacher.** `POST /auth/teacher/register` parks a new teacher as
   `pending` (default `registration.policy` is `approval`) and refuses the
   sign-in until a platform admin approves. A fresh installation has no admin, so
   the suite approves only the account it just created:
   ```sql
   UPDATE users SET status = 'active', approved_at = now() WHERE id = $1;
   UPDATE workspaces SET status = 'active' WHERE id = $1;
   ```
   The pending state itself is asserted first (subtests 1–2 of the flow file), so
   the approval workflow is still covered; only the admin's click is simulated.

2. **Expire a session.** "An expired session is rejected" would otherwise need a
   real TTL wait. The suite moves the stored expiry into the past and then makes
   the request the guard must refuse:
   ```sql
   UPDATE refresh_sessions SET expires_at = now() - interval '1 second'
    WHERE access_hash = sha256(<access token>);
   ```

3. **Produce the legacy "membership without a class" row.** The create/update
   routes refuse to write a student without a class, so the only way to test the
   boundary is the state old data still carries:
   ```sql
   UPDATE students SET class_id = NULL WHERE id = $1;
   UPDATE student_enrollments SET class_id = NULL WHERE student_id = $1;
   ```

4. **Raise the one-class default for a fixture teacher.** The platform allows one
   active class per teacher, and only the platform administrator can grant more
   (`teacher_profiles.allow_multiple_classes`, off by default). Suites that need a
   second class for the same teacher — assignment purging must spare a sibling
   class, and the CSRF subtest writes through a second class — switch the
   permission on for their own fixture account, the same column the admin's
   switch writes:
   ```sql
   UPDATE teacher_profiles SET allow_multiple_classes = true WHERE user_id = $1;
   ```
   The admin route itself is covered by the backend suite
   (`class-allowance-and-poster`, `integration`), not here.

Every other action — registration, login, profile, class, student, question,
exam, publish, assignment, attempt, answers, submit, grading, release, photo
upload/read/delete — is a real HTTP request to the running server.

---

## 5. Cleanup, and how to verify it

Each suite deletes everything it created at the end of the run and then *counts
the rows back* (`cleanup()` in `tests/e2e/helpers.js`). The final subtest fails
if any of the following is non-zero: `users`, `workspaces`, `teacher_profiles`,
`workspace_memberships`, `students`, `student_enrollments`,
`student_credentials`, `student_photos`, `classes`, `questions`, `exams`,
`exam_questions`, `exam_assignments`, `exam_attempts`, `exam_answers`,
`grading_records`, `published_results`, `refresh_sessions`, `audit_events`,
`auth_events`. It also asserts the sessions of the deleted accounts are refused
afterwards (401), and that the append-only audit trigger is enabled again.

Two details are worth knowing:

* **`audit_events` is append-only** (migration 29 installs
  `audit_events_no_mutation`), and its foreign keys to `workspaces`, `users` and
  `students` are `NO ACTION`. Without removing the audit rows it wrote, the suite
  could never delete the records it created. The cleanup therefore disables that
  one trigger **inside a single transaction**, deletes only rows whose
  `workspace_id` / `actor_user_id` / `actor_student_id` belong to this run, and
  re-enables it before committing. Postgres DDL is transactional, so a failed
  cleanup rolls the trigger back into place; the final subtest re-reads
  `pg_trigger.tgenabled` to prove it.
* **Authentication rate limits** live in `auth_rate_limits`. The suite clears the
  two address-scoped buckets it charges (`register:<ip>`, `failed:<ip>`) before
  the first request, so several runs in one 15-minute window are not throttled by
  their own history, and again at the end, together with every key created during
  the run. Per-identity buckets of other processes are left alone.

Verify by hand after a run (all zeros):

```bash
docker compose --project-name app --project-directory "$BASE44_PROJECT_ROOT" \
  -f "$BASE44_CONFIG_ROOT/docker-compose.base44.yml" exec -T db \
  psql -U cmec -d cmec -c "select (select count(*) from users) users,
    (select count(*) from workspaces) ws, (select count(*) from students) students,
    (select count(*) from exams) exams, (select count(*) from audit_events) audit,
    (select count(*) from auth_events) auth_events,
    (select count(*) from auth_rate_limits) rate_limits;"
```

A crash mid-run is covered by a `t.after` safety net that runs the same cleanup.
If a process is killed outright, the same function can be called from a one-off
script; the statements are the `CLEANUP_STEPS` table in `helpers.js`.

---

## 6. Browser coverage (narrow, real Chromium)

The cPanel build job now runs one real-browser regression test after generating
the Production frontend. It uses the Chrome/Chromium binary already present on
the GitHub-hosted Ubuntu runner and Node's built-in WebSocket client for the
Chrome DevTools Protocol; it adds no npm dependency and no third-party workflow
action.

The test serves the actual generated Production KaTeX vendor asset, stylesheet
and fonts from the build output. It renders the production CSP from
deploy/nginx.conf through deploy/csp.js, sends that policy as the page response
header, then opens the test page in headless Chromium. It verifies:

* both formulas first appear as readable source fallbacks and then upgrade to
  actual KaTeX markup;
* the fingerprinted vendor JavaScript and KaTeX stylesheet are each requested
  once, only after formulas are present;
* the browser downloads and loads a same-origin KaTeX WOFF2 font; and
* the browser reports no CSP block or CSP console violation for the deferred
  JavaScript, stylesheet or font.

The runtime no longer stores formula DOM nodes in a strong Map. Pending nodes
are held through WeakRef entries, dead references are pruned on new formula
work, and a detached-but-still-referenced formula can still be upgraded when
the assets finish loading. Where WeakRef is unavailable, the readable fallback
is retained without keeping the DOM node alive for an asynchronous upgrade.

This is deliberately not full-app browser E2E. It does not cover sign-in,
teacher/student routes, local storage, RTL layout, responsive breakpoints,
keyboard flows, upload interactions, the exam timer, or the auto-save UI. Those
remain outside the current browser test and should not be inferred from this
KaTeX/CSP result. The API-level E2E suite remains the separate database-backed
verification layer described below.
---

## 7. CI: how the `e2e` job runs the suite

The suite runs automatically on every pull request and every push to `main`, in
its own job in `.github/workflows/ci.yml` — **`API-level E2E (PostgreSQL 16,
Node.js 24)`** — separate from the `frontend`, `cpanel` and `backend` unit jobs,
so a red run names the API-level suite and not a unit suite. It needs its own
job because it boots the real server and drives it over HTTP, which no unit job
does. The job's steps, in order:

1. **PostgreSQL service.** A `postgres:16-bookworm` service container creates a
   dedicated database named **`cmec_e2e_ci`** — a throwaway name, never a
   production/cPanel one. Before anything is written, a fail-fast step asserts
   both that `DATABASE_URL` names `cmec_e2e_ci` and that a real connection to it
   reports `current_database() = cmec_e2e_ci`; the job stops red if either
   fails, so the suite can never be pointed at a real database by a bad URL.
2. **Install and build.** `backend` is installed lockfile-pinned
   (`npm clean-install`, npm's long form of `npm ci`) and compiled with
   `npm run build`.
3. **Migrations.** The repository's own runner, `node
   dist/database/run-migrations.js`, is run against that database only. Its
   name ends in `_ci`, one of the two throwaway suffixes the runner itself
   accepts (`*_test` / `*_ci`), so the runner's confirmation gate — which is
   what stops an accidental migration of production — needs no
   `CMEC_MIGRATE_CONFIRM=yes` override here: the URL alone proves the target is
   disposable.
4. **Start the API.** `node dist/main.js` runs in the background with
   `PORT=4000`, `APP_ORIGIN=http://localhost:3000`, `NODE_ENV=test`,
   `CMEC_ENV=test` and `CMEC_REPO_ROOT` set to the checkout, plus the
   national-code keys generated *inside the job* with
   `openssl rand -hex 32`. No key value is committed, and none is a real
   secret: each exists only for this one run of this one job.
5. **Wait for readiness.** The job polls
   `http://127.0.0.1:4000/api/v1/health/ready` for up to two minutes and fails
   — printing the server log tail — if the API never answers 200.
6. **Run the suite.** `npm run test:e2e` from the repository root, with
   `E2E_BASE_URL=http://127.0.0.1:4000/api/v1` and the `cmec_e2e_ci`
   `DATABASE_URL`. There is no `continue-on-error` and no `|| true` on the test
   step: a failing test fails the job red.
7. **Stop the server.** The API process is killed on every outcome
   (`if: always()`), green or red, and on a red run the server log tail is
   printed before that.

Fixture cleanup is part of the suite and stays exactly as it is: the job does
not disable it, and because every CI database is a fresh, job-scoped
`cmec_e2e_ci`, the run leaves nothing behind anyway. The job holds no
repository secret and touches nothing outside its own runner: everything in it
— database, keys, accounts, files — is ephemeral.

The cleanup disables the audit trigger for the length of one transaction, which
needs table ownership — the CI role is the PostgreSQL superuser, so it works,
but a restricted deployment role would not be able to run the suite.

The API-level suite remains an HTTP/database test and does not render the SPA.
The separate cPanel build job now runs the focused real-Chromium KaTeX/CSP test
described in §6; it does not replace broad browser coverage of application
routes, consent controls, responsive layout or other interactive UI behaviour.

---

## 8. Observations recorded while writing the suite

* **Photo consent is not a server-side rule.** See subtest 15 of
  `negative-security.test.js`. If server-side consent enforcement is added, that
  subtest must flip to expecting a refusal.
* **The class-less refusal is a 403 with a moving error code.** The server that
  this suite was written against answers `FORBIDDEN`; a dedicated
  `CLASS_REQUIRED` code exists in `backend/src/common/errors.ts` and is expected
  by `backend/src/test/attempt-start-race.test.ts`. The API-level suite asserts
  the invariant that must hold either way — 403, and no attempt row created —
  and accepts both codes, so it does not break while that change lands.
* **Every flow in scope passed** on the stack used for development: 40 tests, 0
  failures, 0 skips, repeatable back to back (each run leaves the database
  empty).
