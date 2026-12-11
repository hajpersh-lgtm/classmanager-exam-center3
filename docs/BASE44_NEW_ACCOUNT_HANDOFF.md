# Base44 New-Account Handoff — Xdars Super Admin Foundation

This document lets a **new Base44 account** continue the Xdars work without access to the
previous session's chat. Read it top to bottom before doing anything, then follow the
"Exact continuation prompt" at the end.

It contains no secrets and no personal data.

---

## 1. Project identity

| Item | Value |
| --- | --- |
| GitHub repository | `https://github.com/hajpersh-lgtm/classmanager-exam-center3` |
| Product | **Xdars** (ایکس درس) — a Persian (RTL) online exam platform: teachers create classes, question banks, exams and games; students take assigned exams; results are graded and published. |
| Main branch | `main` |
| Current feature branch | `super-admin-foundation-dashboard` |
| Base implementation commit (verified) | `4bd638b7075d500d0de3e27d0bf500f182d26ba0` |
| PR head at PR creation | `00b3c76783322417dae81258476b4c14f59bf13d` |
| Pull request | **#52** — `https://github.com/hajpersh-lgtm/classmanager-exam-center3/pull/52` |
| PR status at handoff | Open, **not merged**, reported mergeable, no CI checks configured on the repo, not a draft. A final commit adding this document follows the recorded head, so **read the live head SHA from the PR**, not from this table. |

> The head SHA changes on every push. Always confirm the real SHA and diff on GitHub before
> continuing (see §5).

---

## 2. Current implementation

### 2.1 Completed in this branch

- **Re-authentication (`requireReauth`)** for sensitive admin operations: validates the current
  Super Admin password with the project's scrypt helper, issues a short-lived (10 min),
  per-account, **per-scope** confirmation token, stores only its SHA-256 hash, revokes the
  previous grant for the same scope, rate-limits failed attempts, and audits grant/failure
  without ever logging the raw password or token. Applied to **teacher suspension** and
  **teacher safe-delete**.
- **Successful-login timestamp**: `users.last_login_at` is written on successful sign-in and
  surfaced in the teacher list.
- **Shared pagination / sorting / filtering** for admin lists: uniform envelope
  `{ items, total, page, pageSize, totalPages }`, allowlisted sort keys (unknown keys fall back
  to the default — never concatenated into SQL), server-enforced row cap (100; 5000 for exports).
  Applied to teachers, students and questions.
- **Audited CSV export** (teachers, students, questions): explicit columns only, national-code
  masking, row cap with a `truncated` flag, spreadsheet **formula-injection** neutralisation,
  UTF-8 BOM, and an `audit_events` record per export.
- **Read-only analytics** (`AdminAnalyticsService`) and a real **operational dashboard**:
  clickable KPI cards, three inline-SVG trend charts (day/week/month), operational alerts that
  navigate to the matching tab, an allowlisted activity feed, and the preserved shared-content
  review section.
- **Teacher / student / question tabs** upgraded with pagination, sorting and CSV export.
- **API client** gained header support and a Blob `download` helper.
- **UI handler fixes** (this session, after visual QA): CSV export buttons, shared-content
  reject/restore actions, and the re-auth confirm flow were no-ops; all three fixed and
  re-verified end-to-end.
- **Isolated preview tooling** (`tools/preview/`) for local dashboard QA with fictional data.

### 2.2 Backend services and API endpoints

Services (`backend/src/modules/admin/`): `PlatformAdminService` (role/permission resolution,
teacher + student admin logic, bootstrap), `ReauthService`, `CsvExportService`,
`AdminAnalyticsService`. Shared helpers: `common/pagination.ts`, `common/errors.ts`.
Permissions catalog: `admin/permissions.ts`.

Endpoints (all under `/api/v1`, guarded by session + database-resolved Super Admin role):

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/admin/bootstrap` | One-time creation of the first Super Admin (requires `SUPER_ADMIN_BOOTSTRAP_SECRET`; refuses a second account). |
| POST | `/admin/reauth` | Confirm current password for one scope → returns a short-lived token. |
| GET | `/admin/overview` | Role, permissions and a few read-only counters. |
| GET | `/admin/dashboard?range=day\|week\|month` | Aggregates, trends, alerts. |
| GET | `/admin/activity?limit=` | Allowlisted admin activity feed. |
| GET | `/admin/export/teachers.csv`, `/admin/export/students.csv`, `/admin/export/questions.csv` | Audited CSV export. |
| GET | `/admin/teachers` | Paginated/sorted/filtered teacher list. |
| POST | `/admin/teachers/:id/approve`, `/reject`, `/suspend`, `/reactivate` | Teacher lifecycle (suspend requires re-auth). |
| DELETE | `/admin/teachers/:id` | Safe delete (requires re-auth; preserves educational data). |
| GET | `/admin/students` | Paginated/sorted/filtered student directory with masked national code. |
| GET | `/admin/questions` | Paginated/sorted/filtered question bank. |
| POST | `/admin/questions/:id/share`, `/unshare`, `/owner`; PATCH/DELETE | Question bank admin actions. |
| GET | `/questions/reports`, POST | `/questions/:id/moderate` | Shared-content review queue. |

### 2.3 Frontend

- `src/ui/super-admin.js` — the Super Admin shell with tabs **نمای کلی / معلمان / بانک سؤال /
  دانش‌آموزان**, teacher/student/question tables, CSV export, re-auth modal, forced password change.
- `src/ui/super-admin-dashboard.js` — the operational overview (KPI cards, SVG charts, alerts,
  activity feed, shared-content review).
- `src/core/api.js` — API client (headers + Blob download).
- `src/styles/app.css` — dashboard styling.
- `index.html` — loads the new dashboard module.

### 2.4 Migrations and database changes

`backend/src/database/migrations/1700000002300-AdminFoundation.ts` (schema v23, additive):
- `users.last_login_at timestamptz` + partial index `users_last_login_idx`.
- table `admin_reauth_grants` (id, user_id → users(id) ON DELETE CASCADE, scope, token_hash
  UNIQUE, expires_at, created_at, revoked_at) + lookup index.
- `down` drops exactly what `up` created; user/audit rows are never touched.

### 2.5 Tests and build status

| Check | Command (inside the compose services) | Result |
| --- | --- | --- |
| Backend build | `api: npm run build` | PASS |
| Backend tests | `api: DATABASE_URL_TEST=postgres://…/cmec_test STUDENT_LEGACY_LOGIN=1 npm test` | **307/307 PASS** |
| Frontend build | `web: node build.mjs` | PASS — `Built dist/Xdars_v3.0.0.html (1749 KB, 60 modules)` |
| Frontend tests | `web: node --test tests/*.test.js` | **461 pass / 3 fail / 1 skip** |

The 3 failures are `tests/ftps-release.test.js` migration-gate tests that call `git`, which is
**not installed in the `web` container** (`node:22-bookworm-slim`). They are unrelated to this
branch and are an environment limitation, not a regression. One `risk-classification` test
correctly skips for the same reason.

---

## 3. Remaining roadmap

### 3.1 Completed in this PR
Re-auth foundation, login timestamp, pagination/sorting contract, CSV export, analytics +
operational dashboard, teacher/student/question list upgrades, and the UI handler fixes.

### 3.2 Still incomplete (next phases)
The permission catalog already declares these capabilities; their **admin UI and destructive
flows** are not built yet:

1. **Student account management actions** — suspend/reactivate/delete students (re-auth scoped),
   not just listing.
2. **Workspace / school management** — list, suspend, archive workspaces (`admin.workspaces.manage`).
3. **Reports & moderation queue** — a dedicated queue beyond the shared-content question reports
   (`admin.reports.manage`).
4. **Global taxonomy / platform settings** (`admin.settings.manage`).
5. **AI quota management** (`admin.ai_quota.updated` action exists; UI/flow pending).

### 3.3 Recommended order and dependencies
1. Student account management (reuses `requireReauth` + pagination + CSV patterns).
2. Workspace management (depends on student/teacher models being stable).
3. Reports queue (depends on the existing `question_reports` / `content_duplicates` tables).
4. Taxonomy/settings and AI quota (lower risk, do last).

### 3.4 Explicitly excluded
- Any **ClassManager** integration or unrelated product changes.
- Any mutation of **published exam snapshots** or historical attempts.
- Production deployment or publishing (requires explicit owner approval).
- Merging this PR (requires review + owner authorization).

---

## 4. Development setup

### 4.1 Runtimes
- **Node.js 22** (containers use `node:22-bookworm-slim`).
- **PostgreSQL 16** (tested; 13 is the floor).
- Package manager: **npm** (backend uses `npm ci`).

### 4.2 Commands
```bash
# backend
cd backend
npm ci
npm run build                 # tsc
npm run start                 # node dist/main.js
npm run migrate               # node dist/database/run-migrations.js
npm test                      # build + node --test dist/test/*.test.js (needs a *_test DB)

# frontend / root
node build.mjs                # builds the single-file offline bundle into dist/
node --test tests/*.test.js   # root test suite
node tools/dev-server.mjs     # serve the static frontend (dev)
```

The API refuses a test database whose name does not end in `_test` (`prepareDatabase`), so tests
never touch real data.

### 4.3 Database and migrations
- Point `DATABASE_URL` at a Postgres database and run `npm run migrate` (backend) to apply
  migrations in order. Migrations are additive and reversible.
- Local development used Docker Compose: services `db` (postgres:16-alpine), `api` (NestJS, live
  source), `web` (static frontend on port 3000 with an API proxy), and a one-shot `migrate`
  service.

### 4.4 Required environment-variable NAMES (values are never stored here)
- `DATABASE_URL` (required)
- `NATIONAL_CODE_HMAC_KEY`, `NATIONAL_CODE_ENC_KEY` (required for student identity)
- `SUPER_ADMIN_BOOTSTRAP_SECRET` (needed once, to create the first Super Admin; rotate/remove after)
- `APP_ORIGIN`, `TRUST_PROXY`, `PORT`, `NODE_ENV`
- Optional: `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`, `COOKIE_SAMESITE`,
  `ACCESS_TOKEN_MINUTES`, `REFRESH_TOKEN_DAYS`, `CMEC_API_ORIGIN`, `CMEC_API_BASE`,
  `CMEC_REPO_ROOT`, `CMEC_STATIC_ROOT`, `STUDENT_LEGACY_LOGIN`.

Full reference: `docs/ENVIRONMENT-VARIABLES.md`.

### 4.5 Optional: local preview data for the dashboard
`tools/preview/seed-admin-preview.mjs` and `cleanup-admin-preview.mjs` fill/clear a **fictional**
dataset (fixed `b0000000-…` UUID prefix, refuses non-local hosts, no password stored in the repo).
See `tools/preview/README.md`. Never point them at production.

---

## 5. Base44 reconnection instructions (new account)

**What GitHub preserves** (travels with the repository): all code, branches, commits, the open PR
#52 and its history, `docs/`, and this document.

**What does NOT transfer automatically** (must be set up again in the new account): Base44 account
ownership, billing/credits, the Base44 app/session, the sandbox environment and its Docker Compose
configuration, and all secret **values** (they live in the secret store, not in Git).

Steps:

1. **Import / open the repository** in the new Base44 account:
   `https://github.com/hajpersh-lgtm/classmanager-exam-center3`.
2. **Connect the repository** and confirm the default/base branch is `main`.
3. **Create a working branch from `main`** (or check out `super-admin-foundation-dashboard` to
   continue this PR). Verify the **actual latest commit SHA** on GitHub — do not trust any SHA in
   this document; they go stale.
4. **Inspect PR #52** and its full diff before touching code (`gh pr view 52`, `gh pr diff 52`, or
   the GitHub UI). Do not re-implement work that already exists on the branch.
5. **Restore the development environment** by providing the environment-variable values from
   §4.4 in the new account's secret store (never commit them). Generate `NATIONAL_CODE_*` keys with
   `openssl rand -base64 48` (HMAC and ENC must differ). Set `SUPER_ADMIN_BOOTSTRAP_SECRET` only
   long enough to create the first Super Admin, then rotate/remove it.
6. **Run migrations**, then **verify**: backend build, backend tests, frontend build, frontend
   tests (expect the 3 `git`-missing failures), and a manual sign-in to the Super Admin panel.
7. **Continue without overwriting**: never force-push, reset, rebase or amend pushed commits.
   Branch history only moves forward. To undo a change, add a new commit.
8. **Future work**: one feature branch per task, one PR into `main`, with tests and a clear
   description. Never merge or deploy without explicit owner authorization.

---

## 6. Important project rules (must be preserved)

- **Only one global Super Admin.** Registration and every API/UI path must refuse creating a
  second platform admin.
- **Database-backed authorization.** Roles/permissions are resolved from the database on every
  request; browser flags, headers or body values are never a source of authority.
- **Secure bootstrap and session controls.** The bootstrap endpoint is disabled unless the secret
  is configured, and refuses once an admin exists. The first admin must change the password before
  any admin action is allowed.
- **Re-authentication for sensitive operations.** Destructive actions (suspend/delete, and future
  student/workspace actions) require a fresh, scope-bound password confirmation.
- **Audit logging.** Sensitive actions are written to `audit_events`; never log passwords, tokens
  or national codes.
- **National-ID masking and privacy.** National codes are HMAC-indexed, AES-encrypted at rest, and
  only ever exposed masked (`***1234`). Student identity is never shown on the dashboard.
- **Teacher/student relationship isolation.** A teacher only ever sees their own workspace; the
  admin panel is the only cross-workspace surface and is Super-Admin-only.
- **Published exam snapshots and historical attempts must never be mutated.** Admin actions that
  touch questions (archive/share/owner change) leave published exams, answer sheets and grades intact.
- **No mock data in real product features.** Demo/preview data must remain isolated (fixed UUID
  prefix, local DB only) and be removed after use.
- **No production deployment without explicit owner approval.**
- **Never edit `main` directly.** All work goes through a feature branch and a PR.
- **Do not merge PRs without review and authorization.**

---

## 7. Exact continuation prompt (copy into the new Base44 account)

```
You are continuing the Xdars project on GitHub repo
https://github.com/hajpersh-lgtm/classmanager-exam-center3 .

1. First read docs/BASE44_NEW_ACCOUNT_HANDOFF.md in full.
2. Verify the ACTUAL GitHub state: current main SHA, the branch
   super-admin-foundation-dashboard, and the live head SHA of PR #52. Do not trust any SHA
   written in the document.
3. Inspect PR #52 and its complete diff. Do NOT redo work that is already present.
4. Do not overwrite, reset, rebase, amend or force-push existing commits.
5. Continue from the next incomplete roadmap item in the handoff (section 3.2), in the
   recommended order (3.3), on a NEW feature branch created from main, with its own PR.
6. Preserve every project rule in section 6 — especially: one global Super Admin,
   database-backed authorization, re-auth for sensitive operations, audit logging,
   national-ID masking, teacher/student isolation, immutable published exam snapshots,
   isolated preview data, and no direct changes to main.
7. Run the checks in section 2.5 and report actual results (backend build + 307 tests,
   frontend build, frontend tests with the 3 known git-missing failures, plus a live
   Super Admin sign-in check).
8. Never deploy to production and never merge a PR without explicit owner authorization.
9. If a critical security, data-integrity or migration risk appears, stop that operation,
   preserve the work, and document the blocker instead of hiding it.
```
