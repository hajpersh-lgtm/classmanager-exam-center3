# Security limitations and backend roadmap

This document states plainly what this release does **not** secure. Exam Center is a
standalone, offline-first prototype that stores everything in the browser's `localStorage`.

## 1. What localStorage cannot provide

| Guarantee | Today | Why it cannot be fixed in the frontend |
| --- | --- | --- |
| Trusted student identity | Student signs in with school code (+ optional PIN, PBKDF2-hashed) | The session id lives in `sessionStorage`; a student can edit it and impersonate another |
| Teacher authentication | None; `isTeacher()` returns `true` | There is no server to verify credentials |
| Tenant/workspace isolation | Logical only (`workspaceId` on records) | All data is readable by anyone with the device/browser profile |
| Answer-key protection | Student projections hide keys in API responses | The stored document is still in the browser; dev tools can read it |
| Trusted grading | Auto-grading runs locally | A determined user can alter answers, keys or scores |
| Reliable authorization | Service-layer checks | Client-side checks are advisory |
| Secure multi-user backup access | Backup file is plain JSON | No access control, no encryption at rest |
| Rate limiting | Only an in-memory attempt guard | Reset by reload |
| Immutable audit log | None | Local logs are editable |
| CMQ validation | Full validation, in the browser | A user can bypass it with dev tools |

No claim in the UI or documentation should contradict this table.

## 2. What this milestone did harden

- Student-safe projections: in-progress and unreleased submissions never include answer
  keys, `isCorrect`, earned marks or explanations.
- CSV formula-injection neutralisation on every export.
- Multi-tab safety: revision guard + `CONFLICT` instead of a silent overwrite, plus a
  `storage` listener that reloads the newer document.
- Backup validation before any write, with an undo snapshot and no partial restores.
- CMQ package hardening in the browser: ZIP Slip, absolute paths, executable/active
  content, entry/size/ratio limits, duplicate ids, integrity hash, per-question validation,
  and a review gate that no package can approve for itself.
- Images from a package are only ever rendered from embedded `data:` URLs; no remote fetch.

## 3. What remains insecure (by design of the prototype)

- Anyone with access to the browser profile can read or modify every record.
- PIN attempts are not rate-limited across reloads; the PIN protects convenience, not data.
- Teacher actions are not authenticated or audited.
- A teacher can still edit a bank question, a student record or a backup file directly.
- CMQ validation is a quality gate; it is not a security boundary.

## 4. Required backend capabilities

1. **Authentication** — teacher accounts (email/OIDC), student sign-in issued by the server,
   short-lived tokens, refresh rotation.
2. **Authorization** — roles (teacher, student, admin), workspace ownership, class ownership,
   per-exam permissions, enforced server-side on every route.
3. **Identity mapping** — ClassManager student/class ids (see
   `CLASSMANAGER_INTEGRATION_SPEC.md`), stable local ids, no name-based identity.
4. **Server-side exam scheduling and timing** — start/deadline evaluated on the server;
   attempts created and closed by the server clock, not the browser.
5. **Server-side grading** — answers validated and scored on the server; answer keys never
   sent to the student client before release.
6. **Secure file storage** — images/diagrams with authorized access, virus/type checks,
   signed short-lived URLs, no public bucket listing.
7. **CMQ server-side validation** — the same rules as `src/core/cmq.js`, enforced with hard
   limits: package size, entry count, total uncompressed size, compression ratio, ZIP Slip,
   executable content, image format sniffing, filename normalization, question count,
   schema version, duplicate ids, integrity hash.
8. **PDF processing service** — sandboxed worker, page limits, text/image extraction,
   temporary storage with TTL, no direct database access.
9. **AI provider abstraction** — server-side credentials, per-workspace configuration,
   provider-agnostic request/response mapping, timeouts, retries, cost limits, and an
   explicit "no answer invented" contract. The provider never receives database access.
10. **Audit log** — append-only events for auth, import, approval, publish, grade, restore,
    sync, with actor, workspace, timestamp and payload hash.
11. **Rate limiting** — per IP/user/route, especially sign-in, PIN verification, upload and
    AI extraction.
12. **Backup/restore permissions** — role-gated export/import, encrypted backups, restore
    approval, retention policy.
13. **API versioning** — `/v1` with additive evolution and documented contracts.

## 5. Suggested implementation sequence

1. Persistence + auth + workspace authorization (replace `storage.js` adapter and
   `auth.js`; the service layer already isolates them).
2. Move exams, attempts and grading server-side (schedule, timing, submissions).
3. File storage + CMQ upload endpoint (reuse the validator rules; keep the review UI).
4. Audit log and rate limiting across auth/import.
5. PDF processing worker and provider abstraction (method 2 of the PDF workflow).
6. ClassManager sync (preview/apply, idempotency, conflict UI).
7. Backups: server-side, encrypted, permissioned.

## 6. AI-specific rules that must survive the move

- No API key in frontend code, ever.
- The AI provider never gets database access; it receives a document and returns a package.
- No single-provider lock-in: `extraction.provider` is metadata, not a dependency.
- The AI never decides what is correct: provenance and confidence are recorded, and a
  teacher approves every question.
- Direct PDF extraction is not simulated. Until the backend exists, the feature is absent,
  not faked.

## 7. Reporting rule

Status categories used in reports:

- **IMPLEMENTED AND VERIFIED** — code exists, tests and browser checks passed.
- **IMPLEMENTED BUT NOT FULLY VERIFIED** — code exists, coverage incomplete.
- **ARCHITECTURE PREPARED** — contracts/models documented, no runtime behaviour.
- **NOT IMPLEMENTED** — absent.
- **BLOCKED BY MISSING BACKEND OR EXTERNAL SERVICE** — cannot be completed here.

Documentation and placeholder UI never justify a higher status.
