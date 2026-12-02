# Security model — ClassManager Exam Center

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

## 3. Required before production (backend)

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

## 4. Operational rules for this repository

- Never commit `.env`, credentials, tokens or production keys. There are none today; keep it
  that way.
- Errors shown to users are Persian messages from `AppError`; stack traces stay in the
  console only.
- Before shipping a change that touches grading, projections or backup, run
  `node --test tests/*.test.js` (includes the security suite).

## 5. Reporting

Security issues: open a private issue with the maintainers rather than a public report that
includes student data.
