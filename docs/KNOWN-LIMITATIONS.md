# Known limitations — 3.0.0

Xdars ships in two forms with different boundaries. Read the section that matches what you run.

- **Standalone HTML** (`dist/Xdars_v3.0.0.html`) — one file, no server, no network.
- **Server deployment** (Docker image) — nginx + NestJS API + PostgreSQL.

## Standalone HTML build

- **No real authentication.** Teacher mode is open on the device. Student sign-in by school
  code (+ optional PIN) prevents accidental cross-student access; it is not production
  authentication.
- **No server-side authorization.** All checks run in the browser. Anyone with devtools access
  can change local data, scores or timestamps.
- **`localStorage` is not secure storage.** It is readable by anyone with access to the browser
  profile and is not encrypted. Do not store sensitive personal data in the standalone build.
- **No tenant isolation.** The data model carries `workspaceId`, but isolation is only logical
  in one browser.
- **No national-code identity.** National-code sign-in, enrollments, invitations, the super
  admin panel and server backups exist only in the server deployment. The standalone build
  never pretends otherwise.
- **PIN hashing depends on WebCrypto.** In a browser without `crypto.subtle` (a non-secure
  context, for example), PIN setup is refused with a clear message and code-only sign-in
  remains.
- Data lives in one browser profile: no sync, no multi-device access, no concurrent use.
  Browser quota limits apply; very large histories require the server deployment.
- Backup merge remaps incoming records to the active workspace; merging two different
  workspaces into one is not offered.
- **Offline grading is not secure, and this build cannot make it secure.** When an attempt
  starts, the frozen attempt snapshot is written to `localStorage`, and it contains the answer
  key of every graded question — multiple choice, true/false, matching and short answer —
  because grading happens in the browser. Anyone can open browser DevTools (Application →
  Local Storage, or the console) and read it, before the result is released. The interface
  never displays the key, but that is a UI decision, not a protection: treat every offline
  score as self-reported. No graded type is exempt — hiding only one of them (matching, for
  example) would not change this. The student is shown this warning before an offline attempt
  starts and can cancel it.
- Timing runs in the browser, so a technically capable student can tamper with local data.

## Server deployment

### Accounts and identity

- **Exactly one super admin.** Enforced by a partial unique index, so a second one cannot be
  created even by a direct database write. There is no way to transfer the role from the UI:
  it is a deliberate database-level operation.
- **No self-service password reset.** There is no email delivery and no "forgot password"
  flow. A student's password is reset by their teacher; a teacher's account is handled by the
  operator (super admin or database). Plan for an out-of-band support channel.
- **No email at all.** Teacher registration, approval and rejection are in-app only; nothing
  is sent to the user's address.
- **National code + password is the only student sign-in.** The older username+password and
  workspace-code+PIN paths are removed from the code, not switched off, so no setting can
  re-enable them. A student account with no national code therefore cannot sign in until its
  teacher attaches one (`PATCH /api/v1/students/:id` with `nationalCode`); the account's data,
  memberships and results are unaffected.
- **National-code keys cannot be rotated in place.** There is no re-keying tool: rotating
  `NATIONAL_CODE_HMAC_KEY` breaks every existing lookup, and replacing `NATIONAL_CODE_ENC_KEY`
  makes the stored ciphertext unreadable. See `docs/ENVIRONMENT-VARIABLES.md`.
- **A student needs an active class, not just a membership.** The exam paths
  (`GET /student/assignments`, `POST /student/assignments/:id/start`) refuse a membership whose
  class is missing or archived with `CLASS_REQUIRED` (403), even when the assignment targets the
  student directly. The create/update/import routes already refuse to produce a class-less
  account; this rule covers the legacy rows and archived classes those routes cannot reach. An
  attempt that is already running is left alone so no work is lost — the rule blocks new entries,
  it never destroys a sheet in progress. A student in that state needs their teacher to move them
  into an active class; nothing is deleted or rewritten by the server.
- **Sign-in throttling is a fixed 15-minute window** (10 attempts) per client IP **and**
  identity. A shared school NAT can therefore throttle several students together, and a
  distributed attack from many IPs is bounded per IP, not globally.
- **National-code uniqueness is platform-wide.** A person can hold only one student account
  across all teachers; a second teacher cannot create a duplicate identity for the same code.
  This is the intended model, but it means a teacher cannot "own" a student the way the legacy
  single-teacher model did.

### Data isolation

- **Workspace isolation is enforced in the API layer, not by database row-level security.**
  Every query is scoped through `WorkspaceAccess`/the principal, and the integration suite
  covers cross-workspace access, but a direct database connection bypasses it. Restrict
  database credentials accordingly.
- A teacher never sees another teacher's workspace, exams, answers, grades or personal
  question bank. Shared question-bank content is a separate, explicitly published state and a
  backup can never restore it as shared.
- Removing a membership never deletes the global student or their history in other workspaces.

### Operations

- **Migrations are forward-only and never applied at startup.** The image starts the API and
  nginx only; run `node backend/dist/database/run-migrations.js` as a separate one-shot
  operation. A `down` is a manual operation with the preconditions in `docs/ROLLBACK.md`; the
  reverse path is not shipped or test-covered, so a verified dump restore is the recovery path.
- **A 1200 rollback is destructive** (memberships and national-code columns are dropped) and
  fails while any `pending`/`rejected`/`deleted` user exists.
- **Backups are per workspace and exclude identity secrets.** A workspace backup contains no
  password hashes, no national code and no key. Disaster recovery needs a PostgreSQL dump
  *and* the same two keys (see `docs/BACKUP-RECOVERY.md`).
- **A full read (export, "release all") is not a transactional snapshot.** Exports and release-all
  walk every page with `LIMIT`/`OFFSET`, because the API offers no snapshot token and no stable
  cursor. The reader fails closed when the reported total changes mid-read, when a row id repeats,
  when an answer does not echo the page number and page size that were requested, or when the rows
  do not add up to the reported total — so a truncated read is never exported or released as a
  success. It cannot detect one row deleted and another inserted between two page reads: the total
  stays the same and no id repeats, so a row can be missing from the result while every check
  passes. Quiesce edits during a large export, and treat one taken during active editing as a
  best-effort listing rather than a consistent snapshot. A real snapshot needs server-side support
  (a transaction-scoped read or a cursor), which is not implemented.
- **AI features are disabled by default.** `AI_PROVIDER` empty means the AI endpoints answer
  `AI_NOT_CONFIGURED`. Read `docs/AI-GATEWAY.md` before enabling a provider.
- **Single container, single API process assumed for in-memory limits.** Sign-in throttling is
  shared through PostgreSQL, but the per-teacher AI burst guard is process-local; behind more
  than one instance that guard multiplies.
- **HTML5 games are served from the application origin** in an iframe sandbox. Uploaded game
  code is untrusted input; keep uploads restricted to trusted teachers.

### Verification status of this release

`docs/RELEASE-3.0.0.md` records what was actually executed (tests, builds, migration cycle,
backup round trip) and what remains an operator action. Items listed there as "not
automatically verified" were not exercised end to end and must be checked by hand before
opening the deployment to real users.
