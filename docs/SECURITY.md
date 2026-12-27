# Security model — Xdars

Status: **standalone client application**. The document below separates what is enforced by
code today from what only a backend can enforce, so nobody mistakes one for the other.

## 1. Threat model

| Actor | Capability | Consequence |
| --- | --- | --- |
| Teacher | Owns the device and the browser profile | Full access by design. |
| Student on a shared/class device | Can open dev tools, read `localStorage` | Cannot be stopped by a client-only app. |
| Student on their own device with a synced backup | Can import a crafted backup | Validation limits damage but cannot prove authorship. |
| Attacker with the HTML file | Reads all source | No secret is embedded (there are none). |

Conclusion: **browser-side checks are not authentication**. The standalone build is a
single-operator tool. Do not run graded, high-stakes examinations on it across untrusted
devices; use the API deployment for that.

## 2. Enforced today (client-side, tested)

### 2.1 Answer-key isolation

- `toStudentExam()` strips `correct`, `acceptedAnswers`, `explanation` and every grading
  field from anything a student receives.
- `toStudentSubmission()` returns only the student's own answers; `earned`, `isCorrect` and
  feedback appear only when the result is released (practice assignment, or submission
  `status: "graded"`).
- `getAttempt()`, `submitAttempt()`, `saveAttemptAnswer()` (expiry) and `startAttempt()`
  (auto-submit) all use those projections. The previous leak — the whole submission,
  including the key, returned by `getAttempt` — is fixed and covered by
  `tests/hardening.test.js`.

### 2.2 Ownership checks

Every student operation begins with `requireStudent(studentId)` and re-checks
`attempt.studentId`, `submission.studentId` and class membership. Cross-student access
raises `FORBIDDEN`. Teacher operations begin with `requireTeacher()`.

### 2.3 Input handling

- Length caps and control-character stripping in `schema.js` limits.
- Answer values sanitized per question type (`sanitizeAnswerValue`).
- No `innerHTML` for user data anywhere in `ui/`; text goes through `textContent`.
- Backup import validates the whole payload (shape, duplicate ids, limits, references)
  before writing anything, and refuses replace without explicit confirmation.

### 2.4 CSV formula injection

`util.csvCell()` prefixes text cells that start with `=`, `+`, `-`, `@`, tab or CR with an
apostrophe, so Excel/Sheets display the value instead of evaluating it. Numeric cells keep
their numeric form. Applied to every export (`studentsCsv`, `reportCsv`).

### 2.5 Multi-tab integrity

`store.update`/`store.replace` compare the persisted `revision` with the in-memory one and
raise `CONFLICT` instead of overwriting another tab's changes. A `storage` event reloads the
document and tells the user. No silent data loss.

### 2.6 Storage safety

- Atomic write: read previous → write → verify → swap; on failure the previous value is
  restored and the error surfaced in Persian.
- Corrupt documents are copied to `…__corrupt_<ts>` before the app starts empty.
- Replace-restore writes a pre-restore snapshot and offers undo.
- Quota errors are detected and reported without losing data.

## 3. Server deployment (3.0.0) — enforced by the API

The API deployment replaces every client-side boundary above with a server check. What is
enforced today:

### 3.1 Sessions and sign-in

- Session tokens are random, stored only as SHA-256 hashes, and delivered in `HttpOnly`
  cookies; the browser never holds a token in `localStorage`.
- Refresh rotation with family revocation: a reused/revoked refresh token revokes the whole
  family (theft detection).
- CSRF: double-submit token (`X-CSRF-Token` vs the readable cookie) plus `SameSite` cookies.
  In production every `POST`/`PUT`/`PATCH`/`DELETE` whose browser `Origin` (or, when the
  browser omits it, the `Referer` origin) is not in `APP_ORIGIN` is refused, and a
  cookie-authenticated write that carries neither header is refused too. A `Bearer` token is
  an API client, not a browser session, and is left to the token check.
- CORS: `Access-Control-Allow-Credentials: true` is answered only for an origin listed
  explicitly in `APP_ORIGIN`; a wildcard is dropped and never combined with credentials.
- Cookie scope: session cookies are `HttpOnly` (the CSRF token is readable by design),
  `Secure` in production, host-only (no `Domain` attribute), and `SameSite=Lax` by default.
  The page and API may live on two subdomains of one domain (`exam.xdars.ir` /
  `api.exam.xdars.ir`): they are the same site, so `Lax` is correct and `SameSite=None` is
  reserved for genuinely cross-site deployments (it then always ships with `Secure`).
- Sign-in limits are counted in PostgreSQL (shared by every API instance): one window per
  client address + identity, and a second per account alone, so credential stuffing from many
  addresses cannot multiply the budget. `refresh` has its own window.
- An unknown teacher email is verified against a dummy scrypt hash, so response timing does
  not reveal whether an account exists.
- Only a stored platform admin is a super admin; a role is never read from a client.

### 3.2 Authorization

- Every workspace route goes through `WorkspaceAccess` (membership or ownership).
- Attempts, answers, grading and released results are checked against the caller's own
  student id or workspace; a cross-tenant read answers `403`, never the data.
- A shared student's global password can only be reset by the workspace that owns the
  identity; any other teacher must let the student use `POST /auth/student/password`.

### 3.3 Exam integrity

- Publication freezes a snapshot; editing a bank question never changes a published exam.
- Answer keys are stripped by `toStudentSnapshot`; results are visible only after release.
- Server-authoritative expiry, single submission, and no answer edit after submit.
- Manual scores are bounded by the question points and finalised before release.

### 3.4 Input and output

- `ValidationPipe` with `whitelist` + `forbidNonWhitelisted` on every DTO route; handlers
  without a DTO validate field by field in their service.
- Request bodies: 64 KB on `/api/v1/auth`, 8 MB JSON elsewhere, raw 26 MB only on the game
  package upload route.
- No `innerHTML` for user data in the frontend; question images are signature-checked.
- SQL is parameterized (raw SQL uses `$1` placeholders; query-builder filters use a fixed
  column allowlist).
- Errors return `{ error: { code, message } }`; stack traces and database detail never reach
  the client, and a malformed body is a `400`/`413`, not a `500`.

### 3.5 Response headers

- API: helmet (`default-src 'none'`, `frame-ancestors 'none'`, nosniff, no-referrer,
  HSTS), `Cache-Control: no-store`; Express's default `X-Powered-By` fingerprint is disabled.
- Page: strict CSP (`script-src 'self'`, no eval, no inline script), `frame-ancestors 'self'`,
  nosniff, no-referrer, Permissions-Policy, and HSTS only over HTTPS — see `deploy/nginx.conf`.
  `connect-src` is `'self'` by default and gains only the validated API origin (`CMEC_API_ORIGIN`)
  in a two-subdomain deployment; no other directive is widened — see
  `docs/ENVIRONMENT-VARIABLES.md`.
- Uploaded game content is served from its own capability token with a `sandbox` CSP and
  `connect-src 'none'`, inside an iframe without `allow-same-origin`.

### 3.6 What still needs a real server

- Copy protection: the production bundle is minified and `src/` is not served, but browser
  code can always be read. Licensing is a design, not an active lock — see `docs/LICENSING.md`.
- Dependency advisories in the NestJS family (moderate) require a NestJS major upgrade;
  the affected `file-type` path is not used by this API (uploads are validated by
  `src/core/html5-package.js`).

## 4. Required before production (backend)

Not implemented here; prepared as boundaries (`docs/API-CONTRACTS.md`).

1. **Server-side authentication** — teacher and student accounts, Argon2id/bcrypt password
   hashing, secure `HttpOnly; Secure; SameSite` session cookies, session expiry and
   revocation, login rate limiting and lockout, password recovery tokens (single-use, short
   TTL).
2. **Server-side authorization** — every endpoint checks the session, role, workspace
   membership, class/student ownership and assignment eligibility. A teacher may only read
   their workspace; a student only their own attempts and released results.
3. **Authoritative grading** — the server stores answers, re-grades from its own copy of the
   key, and only then publishes results. Client-provided scores are ignored.
4. **Exam security** — the key never leaves the server; attempt payloads are projections;
   submission writes are idempotent and bound to the session's student id and attempt.
5. **Transport and headers** — HTTPS only, HSTS, CSP, `X-Content-Type-Options`,
   `Referrer-Policy`, no secrets in the bundle.
6. **Database** — parameterized queries via the ORM, least-privilege DB user, per-workspace
   row-level security, encrypted backups.
7. **Audit log** — who changed/read what and when, append-only.
8. **Rate limiting** — per IP and per account on auth, attempt save and submission.

## 5. Operational rules for this repository

- Never commit `.env`, credentials, tokens or production keys. There are none today; keep it
  that way.
- Errors shown to users are Persian messages from `AppError`; stack traces stay in the
  console only.
- Before shipping a change that touches grading, projections or backup, run
  `node --test tests/*.test.js` (includes the security suite).

## 6. Reporting

Security issues: open a private issue with the maintainers rather than a public report that
includes student data.
