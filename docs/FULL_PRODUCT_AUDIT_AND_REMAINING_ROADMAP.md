# Xdars Exam Center v3.0.0 — Full product audit and remaining roadmap

- **Audit date:** 2026-12-12
- **Audited revision:** `main` at `d01b756e32cb282374967935c6c011b597f894bb`
  (`fix(admin): complete Super Admin security and integrity audit`, 2026-12-11 23:18 UTC)
- **Audit branch:** `exam-center-audit` (documentation-only change)
- **Scope:** the whole product — teacher workspace, student portal, question bank, exam
  lifecycle, shared banks, games, analytics, AI gateway, Super Admin, backup/restore,
  security/privacy, UI/UX, and the automated test/CI surface.
- **Method:** read the current source, migrations, tests and workflows on `d01b756`; executed
  the frontend, backend (PostgreSQL 16 **and** 18), cPanel, migration and Docker checks
  listed in §E; inspected the running application in the sandbox preview.
- **Not done:** no product code was changed, nothing was merged, nothing was deployed, no
  production data was read, ClassManager was not touched, no paid provider was added and
  Groq was not activated.

---

## A. Executive summary

Xdars 3.0.0 is a **feature-complete core product with a complete Super Admin suite**, not a
prototype with decorative screens. Every area audited below is backed by server-side code
with tenant-scoped authorization, database migrations and automated tests; the older
"⛔ missing" tables in `docs/SUPER_ADMIN_AUDIT.md` describe the state *before* PRs #52–#66 and
are **not** current.

| Question | Answer |
| --- | --- |
| Latest `main` SHA | `d01b756e32cb282374967935c6c011b597f894bb` |
| Areas audited | **15** (see the matrix in §B) |
| Critical (P0) blockers | **none found** |
| Release-blocking (P1) defects | **none found** |
| Important incomplete functionality (P2) | **5** (all narrow, none on the core exam path) |
| Polish (P3) | **6** |
| CI on `d01b756` | `CI` **success**, `blitz.cloud build` **success** |
| Test evidence | frontend **606/606**, backend **487/487** on PG16 **and** PG18, cPanel **13/13**, migrations **7/7**, production image build **OK** |

**Maturity verdict:** ready for an **online teacher pilot**, provided the owner accepts the
five P2 fidelity/compatibility gaps in §C (question-text formulas, CMQ server-mode review
parity, older full-archive restore) as known limitations of the pilot rather than blockers.

**What the product is not:** the AI Game Builder does not exist (intentionally disabled, and
no Groq integration exists anywhere in the repository), AI providers are not configured by
default, and the AI gateway implements text/structure generation only — not PDF extraction
and not essay grading.

---

## B. Feature status matrix

Legend: **CV** = COMPLETE & VERIFIED · **IV** = IMPLEMENTED BUT NOT FULLY VERIFIED ·
**PI** = PARTIALLY IMPLEMENTED · **BR** = BROKEN/REGRESSION · **NI** = NOT IMPLEMENTED ·
**BE** = BLOCKED BY EXTERNAL ACCESS.

### B.1 Teacher experience

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Teacher profile: required fields, multi-grade (primary), multi-subject (secondary), editable school/subjects/grades/phone, optional avatar | **CV** | `auth/teacher-profile.ts` (`TEACHER_REQUIRED_FIELDS`, `assertTeachingGrades`, `assertTeachingSubjects`), `auth.controller.ts` `PATCH /auth/me/profile`, `PUT/GET/DELETE /auth/me/avatar`; `backend/src/test/teacher-public-profile.test.ts` (executed) |
| 2 | Public creator page `/c/{slug}`: real published counts, privacy, access control | **CV** | `creator/public-creator.controller.ts`, `creator/creator.service.ts` (queries real `CreatorPublication` rows, `ownerIsActive`); `teacher-public-profile.test.ts` asserts a forbidden-key list (phone, email, schoolName…) never appears; not-found state visually verified in the preview |
| 3 | **Teacher contact privacy** (phone/email/support never public) | **CV** | `publicCreatorProfile()` emits `contact` **only** when the teacher opts in, and then only the explicit support fields — never the account phone, email, name or national code. Test asserts no stored private value appears anywhere in the payload, including after the opt-in flip |
| 4 | Students: create/import/export/edit/delete, class membership, single-class default, multi-class requirement | **CV** | `workspaces.controller.ts` (`resolveStudentClass`, import ≤500 rows with per-row errors), `data/data.controller.ts` export v2; `integration.test.ts:187-345`, `student-profile.test.ts`, `tests/student-export.test.js` |
| 5 | Global national-code uniqueness + correction with validation | **CV** | `workspaces.controller.ts:458-556`; clash checked across `students` **and** `teacher_profiles`; `student-profile.test.ts` (409 on clash, mask-only responses, audit stores masks only) |
| 6 | Multi-teacher relationships; safe removal keeps the global student and other teachers | **CV** | `resolveStudentAccess`, `deactivateMembership`; `student-profile.test.ts:356-412` (other teacher keeps access, last removal deactivates, photo row retained) |
| 7 | Password-free exports | **CV** | `data.controller.ts:44-58` whitelist; `tests/student-export.test.js:135-140` asserts no hash/salt/token and a masked national code |
| 8 | Student identity & photos: central storage, permission-controlled view/upload/replace/delete, audit trail, original preserved, no AI | **CV** | `workspaces/student-photo.ts`, `PUT/GET/DELETE /students/:id/photo[?variant=original]`; `student-photo.test.ts` (audit for all three actions, no base64 in logs), `student-photo-image.unit.test.ts`, `tests/student-photo.test.js` (asserts no network/AI call) |
| 9 | Blocking exam participation without an assigned class | **PI** | Creation/import/update refuse a classless student (`resolveStudentClass`) and class-targeted assignments require a matching class (`auth/student-identity.ts` `eligibleFor`); **no explicit class check at attempt start** (`attempts.service.ts` `start`) — see P3-1 |

### B.2 Question bank, exams and shared banks

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 10 | Question CRUD, duplicate, archive, ownership | **CV** | `questions/questions.controller.ts` (`POST /workspaces/:id/questions`, `PATCH /questions/:id`, `POST /questions/:id/duplicate`, soft `DELETE`); `tests/question-bank.test.js` |
| 11 | Curriculum taxonomy consistency + historical compatibility | **CV** | `taxonomy.service.ts` (`canonicalizePayload`, legacy values registered, not dropped); `tests/curriculum.test.js`, `docs/TAXONOMY.md` |
| 12 | Option numbering and correct-answer round trip | **CV** | Zero-based storage, 1-based display; `integration.test.ts:1184` ("the correct option is stored, displayed and graded as the same option") |
| 13 | `multiple_select` and `matching` end-to-end | **CV** | `src/core/grading.js:87,102`, `snapshot.ts` (pairs sorted for students), `attempts.service.ts validateAnswer`; `tests/question-types.test.js:127,138`, `integration.test.ts:1103` |
| 14 | Images in questions | **CV** | Inline CMQ assets bounded (8 × 200 KB / 1.5 MB), signature-checked; rendered in the portal and exam preview |
| 15 | **LaTeX rendering** | **PI** | No KaTeX/MathJax or any typesetter in the tree; formulas are shown as plain `<code class="cmq-formula">`. See P2-1 |
| 16 | CMQ ZIP import (offline): validation, preview, edit, sort, bulk transfer | **CV** | `src/core/cmq.js` (zip-bomb ratio, traversal, encrypted entries, ZIP64, blocked extensions, sha256 integrity), `tests/cmq.test.js:100-629` |
| 17 | **CMQ import in server mode** (review/approve parity, provenance, confidence, formulas) | **PI** | `src/ui/server-teacher.js` `cmqPayload()` sends neither `provenance`/`confidence` nor `formulas`; no per-question edit/reorder/approve gate, and `addToBank` transfers every non-`invalid` draft including unreviewed ones. See P2-2 / P2-3 |
| 18 | Exam builder: create/edit, selection, scoring, default total 20 | **CV** | `exams.controller.ts`, `src/core/scoring.js` (`DEFAULT_TOTAL = 20`), `tests/scoring.test.js` |
| 19 | Publish + frozen snapshot; copy/duplicate instead of numbered versions | **CV** | `snapshot.ts`, re-publish blocked once attempts exist, `POST /exams/:id/duplicate` (`«(کپی)»`); numbered exam versions are **absent by design** — versioning exists only in the shared bank |
| 20 | Assignment, availability, student portal, autosave, resume, grading, release | **CV** | `assignments.controller.ts`, `student.controller.ts`, `attempts.service.ts`; `integration.test.ts:889-1008` (resume idempotent, keys stripped, results hidden until release) |
| 21 | Protection of published exams and historical attempts | **CV** | Non-draft exams uneditable, deletion blocked with attempts, attempts carry their own frozen snapshot; `integration.test.ts:1347` |
| 22 | Shared exam bank: publish/discovery/filters, full preview, independent copy, creator preserved | **CV** | `shared-exams/shared-exams.controller.ts` (`bankView` carries no workspace/user ids), `copy.ts`; `shared-exam-bank.test.ts:142-282` |
| 23 | Shared exam updates + recipient approval, snapshots untouched | **CV** | `shared-exam-updates.controller.ts`, `version-diff.ts`, content-hash versions, `SELECT … FOR UPDATE`; `shared-exam-versions.test.ts`, `shared-exam-update-concurrency.test.ts` |

### B.3 Games, analytics and AI

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 24 | Game Center: HTML/ZIP upload, validation, preview, assignment, execution, reporting, score/play persistence, HTML5 bridge | **CV** | `games/game-packages.controller.ts`, `game-packages.service.ts` (`detectKind` by magic bytes), `games.service.ts` (`submitHtmlResult` under `FOR UPDATE`, nonce, idempotency, trust label), `student-games.controller.ts`; `tests/html5-package.test.js`, `backend/src/test/html5-package.unit.test.ts`, `integration.test.ts:2483-2789` |
| 25 | Shared game bank, duplicate detection, ownership/history preservation | **CV** | `games.service.ts` (`gameHash`, `publicationState: 'duplicate'`, `copyPackage`), `shared-game-bank.test.ts` |
| 26 | **AI Game Builder / Groq** | **NI (intentional)** | Zero `groq` matches in the repository; the UI offers a copy-paste **prompt** guide (`game-upload.js`), clearly labelled, not an in-app AI feature. Must stay disabled until the Game Studio is approved |
| 27 | Professional analytics: mean/high/low/distribution, participation, question & distractor analysis, difficulty, taxonomy, student progress, comparisons, reliability, suggestions | **CV** | `analytics/analytics.service.ts` (719 lines), `src/core/analytics.js` (`MIN_SAMPLE = 5`, `teachingPlan`); `analytics.test.ts`, `analytics-trend.test.ts`, `tests/analytics.test.js` |
| 28 | AI-generated analysis in analytics | **NI (correct)** | Analytics is 100 % deterministic; no AI call exists in `src/core/analytics.js` or `src/ui/analytics.js` |
| 29 | AI gateway: providers, backend-only keys, quotas, refunds, audit, timeouts, validation | **CV** | `ai/ai-gateway.service.ts` (reserve → timeout → provider → refund on failure), `ai-quota.service.ts` (atomic upsert), `ai.config.ts` (env only), `gemini.provider.ts` (header auth); `ai.unit.test.ts`, `gemini.provider.unit.test.ts`, `integration.test.ts:3196` |
| 30 | **PDF extraction** | **NI** | No PDF processing service exists (`rg pdf` finds only score-state strings). Not claimed in `docs/AI-GATEWAY.md` |
| 31 | **Essay grading with answer key + rubric** | **NI** | `ai.controller.ts` exposes only `GET status`, `POST generate`, `GET usage`; no rubric model or endpoint |
| 32 | Admin control of AI provider settings | **PI** | Provider/key are env-only; `ai-admin.controller.ts` exposes usage, quotas, limits, adjust, refund — deliberately no key surface (good hygiene, but not operator-configurable) |

### B.4 Super Admin, backup and platform

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 33 | Dashboard/overview, teacher management, student/class/relationship management | **CV** | `admin/admin-analytics.service.ts`, `admin.controller.ts`, `teacher-directory.service.ts`, `student-admin.controller.ts`, `class-admin.controller.ts`; `admin-foundation.test.ts`, `admin-teachers.test.ts`, `admin-students.test.ts` |
| 34 | Shared question/game/exam moderation | **CV** | `question-bank-admin`, `game-admin`, `shared-exam-admin` controllers; `content-admin.test.ts` ("never promotes private content and audits every write") |
| 35 | Central reports & moderation state machine | **CV** | `reports-admin.controller.ts`; `reports-center.test.ts` (out-of-order transitions refused, reporter identity never revealed, scoped re-auth + reason) |
| 36 | Auth events, sessions, security/audit centre | **CV** | `auth-events.controller.ts`, `session-admin.controller.ts`, `audit-admin.controller.ts`; `security-audit-center.test.ts` (401/403/forged-role matrix, `audit_events` trigger refuses UPDATE/DELETE/TRUNCATE, session revoke needs re-auth) |
| 37 | Support tickets, notifications, announcements | **CV** | `support-admin.controller.ts`, `announcements-admin.controller.ts`; `support-notifications.test.ts` (cross-teacher ticket/attachment refusal, internal notes never leak, publish needs re-auth) |
| 38 | Platform health, incidents, monitoring | **CV** | `health-admin.controller.ts`, `health.service.ts`; `health-monitoring.test.ts` (public surface reveals nothing, error samples sanitized) |
| 39 | Feature flags & platform settings | **CV** | `feature-flags.registry.ts`, `platform-settings.service.ts`, admin controllers; flags default safe (`ai.generate`, `registration.teacher`, `games.html5_upload`) |
| 40 | Backup & restore (workspace + platform), encrypted archives, safety backup, retention | **CV** | `backup/backup-restore.service.ts` (single cutover transaction, advisory lock, rollback status), `backup.snapshot.ts` (manifest counts, checksums, byte totals), `backup.service.ts` (prune never removes the last valid point); `backup-restore.test.ts`, `data-restore.test.ts` |
| 41 | `exam_answers` in export/import; historical grading preserved | **CV** | `data-restore.test.ts:231,256`, `integration.test.ts:1426` |
| 42 | **Restoring an older full archive** (fewer tables than the current schema) | **PI** | Workspace import tolerates legacy backups (`data-restore.test.ts:311`), but platform restore requires an exact table-set match (`backup.snapshot.ts:490-495`) — a pre-`exam_answers` full archive is refused. See P2-4 |
| 43 | Backup persistence across container recreation | **IV** | Named volume `xdars-backup-archives` + `BACKUP_DIR=/var/lib/xdars-backups` validated by `compose.production.yaml` config (executed); no automated runtime test |
| 44 | Migration safety and rollback | **CV** | 34 migrations; `migrations.postgres.test.ts`, `migrations.resilience.test.ts`, `migrations.audit-rollback.test.ts` ("the audited migrations roll back and re-apply without losing rows") — executed |

### B.5 Cross-cutting

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 45 | Server-side authorization, tenant isolation, re-authentication, audit records | **CV** | Every admin controller uses `SessionGuard` + `PermissionsGuard` + `@RequirePermissions`; `PermissionsGuard` re-reads the user per request and ignores client role flags; 21 re-auth scopes with hashed, TTL-bound, rate-limited tokens (`admin/reauth.service.ts`) |
| 46 | CSRF / CORS / security headers / rate limits | **CV** | Double-submit `X-CSRF-Token` (`common/cors.ts`, `ALLOWED_HEADERS`), Helmet, DB-backed rate limiter on IP + identity + refresh |
| 47 | XSS / unsafe HTML rendering | **CV** | The UI builds DOM nodes with `textContent`; there is no `innerHTML` assignment anywhere in `src/ui` or `src/core` (only a comment in `dom.js` stating the rule) |
| 48 | ZIP/HTML upload isolation | **CV** | Shared validator browser+server, bytea storage (never on disk), sandboxed content CSP `sandbox allow-scripts; connect-src 'none'`, 30-minute capability tokens |
| 49 | Student national-code privacy | **CV** | HMAC + ciphertext + last-4 only; `maskNationalCode` on every response; admin CSV export masks the code and never leaks ciphertext (`admin-foundation.test.ts:408`) |
| 50 | Persian RTL, brand identity, responsive shell | **CV (shell only)** | Sign-in screen verified visually at desktop and mobile: `dir="rtl"`, Persian copy, purple→pink brand, no horizontal overflow. Signed-in surfaces **not** visually verified — see §F |

---

## C. Critical findings

### P0 — immediate security / data-loss emergency
**None found.** No unauthenticated admin path, no cross-tenant read, no plaintext secret, no
destructive migration and no exposed national code was found on `d01b756`.

### P1 — release-blocking functional/security defect
**None found.** The core path (teacher → question → exam → publish → student attempt →
grading → release → analytics) is implemented, tenant-scoped and covered by executed tests.

### P2 — important incomplete functionality

**P2-1 · Formulas are stored but never typeset.**
`src/core/cmq.js` parses `formulas`, but nothing renders LaTeX: there is no KaTeX, MathJax or
equivalent anywhere in the tree, and the offline importer prints formulas as
`<code class="cmq-formula">` (`src/ui/teacher-import.js:320-322`). A mathematics question is
therefore readable but not typeset, and a formula-heavy exam is a fidelity risk for a real
classroom. *Evidence: repository-wide search for `katex|mathjax` returns no renderer.*

**P2-2 · Server-mode CMQ import drops formulas, provenance and confidence.**
`cmqPayload()` in `src/ui/server-teacher.js` sends neither `formulas` nor
`provenance`/`confidence`, and `src/core/schema.js normalizeQuestionDraft()` strips them, so a
package imported through the server loses the source document, page, confidence and formula
data that the offline path keeps. The question entity has no such columns. *Evidence: no
`formulas`/`provenance`/`confidence` occurrence in `src/ui/server-teacher.js`.*

**P2-3 · Server-mode CMQ import has no review/approve gate.**
Offline mode has a full review → approve → commit workflow with per-question editing and
reordering. Server mode offers a validation preview plus a score field, then transfers every
draft that is not `invalid` — including questions still marked `review`. This does not meet the
"draft approval workflow" requirement on the server path. *Evidence:
`src/ui/server-teacher.js` `renderImport`/`addToBank`; contrast
`src/core/import-service.js` + `src/ui/teacher-import.js:605-780`.*

**P2-4 · A full archive from an older schema cannot be restored at platform level.**
`applyArchive` refuses any archive whose table set differs from the current schema in either
direction (`backup.snapshot.ts:490-495`). Workspace import tolerates legacy backups, but the
platform restore centre cannot accept a pre-`exam_answers` (or any pre-migration) full archive.
Disaster recovery therefore still depends on a PostgreSQL dump for old snapshots — which
`docs/BACKUP-RECOVERY.md` already states, but the UI should say it before an operator tries.

**P2-5 · No admin surface for AI provider configuration.**
Provider and key are environment-only, and there is no admin route to read provider status,
timeouts or model choice (`ai-admin.controller.ts` covers usage/quotas/refunds only). This is
good secret hygiene, but it means an operator cannot diagnose "AI not configured" from the
panel. Acceptable for the pilot; needs a read-only status surface before self-service.

### P3 — polish and usability

- **P3-1 · Attempt start has no explicit class check.** `attempts.service.ts start()` relies on
  `eligibleFor`; a legacy enrollment row with a null class could still start a
  *student-targeted* assignment. The admin health check already reports `missing_class`
  enrollments (`student-admin.service.ts:521`).
- **P3-2 · Backup volume persistence is configuration-verified only.** No automated test
  recreates the container and asserts the archive survives.
- **P3-3 · AI provider end-to-end is unexercised.** No real key exists here; the gateway's
  provider path is covered by unit tests and a mock provider only.
- **P3-4 · National-code keys cannot be rotated in place** (`docs/ENVIRONMENT-VARIABLES.md`);
  a re-keying tool does not exist.
- **P3-5 · A missing `correct` on an mcq draft defaults to option 1** in
  `normalizeQuestionDraft`; server validation still enforces an in-range integer, so the
  default is silent rather than an error.
- **P3-6 · `PR risk` workflow fails on high-risk diffs by design.** The job recomputes the
  class from the diff and exits non-zero on High Risk; it failed on every PR that touched
  database/backend/auth/api/UI files, including #65 and #66. This is a **designed gate**, not a
  regression, and must not be "fixed" by weakening the classifier.

---

## D. Remaining roadmap

Only work that is genuinely not done appears here; PRs #42–#66 are excluded.

### D.1 Recommended next milestone

**Harden the core product's fidelity and recovery story (R1–R5), then open an online teacher
pilot.** Evidence for this ordering: the exam path, sharing, games, analytics and Super Admin
are complete and tested; the gaps that remain are exactly the ones a real classroom would hit
first (typeset formulas, trustworthy question provenance, a review gate before content reaches
students, and restoring an old backup). The new Game Studio has no dependency on any of this
and can start after pilot feedback; the AI Game Builder must stay disabled until it is
approved.

### D.2 PR-sized tasks

| # | Task | Depends on | Acceptance criteria |
| --- | --- | --- | --- |
| **R1** | Typeset formulas end-to-end: persist `formulas` in server mode, render with a bundled offline-safe renderer, keep the standalone build self-contained | — | A formula question renders identically in teacher preview, student portal and standalone HTML; no network request; `tests/cmq.test.js` extended to assert rendered output, not just preservation |
| **R2** | Persist question provenance and confidence server-side (columns + DTO + payload + bank card) | R1 (same payload change) | Importing a CMQ package keeps source document/page/confidence; a migration adds the columns with a safe default; `question-bank.test.js` asserts round trip |
| **R3** | Bring the server-mode CMQ import to review parity: per-question edit, reorder, explicit approve, exclude unreviewed drafts | R2 | No question reaches the bank without an explicit approval; the import screen matches the offline review gate; a test imports a package with a `review` draft and asserts it is not transferred |
| **R4** | Tolerate older full archives in the restore centre (explicit missing-table policy, preflight message, no silent truncation) | — | A pre-`exam_answers` archive is either restored with the documented policy or refused in preflight with an actionable message; `backup-restore.test.ts` covers both |
| **R5** | Enforce class membership at attempt start and backfill legacy null-class enrollments | — | `attempts.service.ts start()` refuses a classless student for every assignment type; admin backfill is idempotent; `integration.test.ts` covers the negative case |
| **R6** | Automated test: backup archive survives container recreation (compose-level) | — | A test creates an archive, recreates the container, and reads it back through the API |
| **R7** | Read-only AI status surface in the admin panel (provider, model, timeout, last error) — no key exposure | — | The panel shows "not configured" truthfully and never renders a key |
| **R8** | AI PDF extraction and essay grading with a teacher-supplied key + rubric | owner approval; provider decision | Only after the owner approves a provider; contract tests for the "no answer invented" rule; AI stays off by default |
| **R9** | New Game Studio | separate milestone | Out of scope for this audit; the AI Game Builder and Groq remain disabled |

**Explicitly not on the roadmap** (already shipped): shared exam bank, shared game bank,
professional analytics, teacher profile and creator page, student photos, Super Admin
foundation through backup centre, auth-event logging, and the PostgreSQL 16/18 CI matrix.

---

## E. Test evidence (executed in this audit)

Everything below ran against `d01b756` in an isolated copy of the repository, with the live
preview stack untouched. PostgreSQL instances were disposable containers; no production data
was used.

| Check | Command | Result |
| --- | --- | --- |
| Frontend suite (Node 22, CI parity) | `node --test tests/*.test.js` | **606 tests, 606 pass, 0 fail** |
| Frontend suite (Node 24) | same | **606 pass, 0 fail** |
| Backend suite, PostgreSQL 16 | `npm ci && npm test` (`DATABASE_URL_TEST` → PG 16.16) | **487 tests, 487 pass, 0 fail** |
| Backend suite, PostgreSQL 18 | same (PG 18.7) | **487 tests, 487 pass, 0 fail** |
| Migration up/down/resilience | `node --test dist/test/migrations*.test.js` | **7 pass, 0 fail**, incl. "the audited migrations roll back and re-apply without losing rows" and "a fresh database migrates completely and a second run applies nothing" |
| cPanel deployment tests | `node --test tests/cpanel-deployment.test.js` | **13 pass, 0 fail** |
| cPanel Node 24 build | `deploy/cpanel/build.sh` | OK — `public/index.html`, `public/assets/app.js`, `backend/dist/main.js`, `deploy/csp.js` present; no stray `node_modules` |
| Standalone production build | `npm run build` | `dist/Xdars_v3.0.0.html` — 2167 KB, 81 modules |
| Production Docker image | `docker build -t xdars:audit .` | built successfully |
| Production Compose configuration | `docker compose -f compose.production.yaml config` | `BACKUP_DIR=/var/lib/xdars-backups`, volume mounted, `xdars-backup-archives` named volume |
| GitHub CI on `d01b756` | `gh run list` | `CI` **success** (frontend, backend PG16+PG18, cPanel, Docker); `blitz.cloud build` **success** |
| GitHub CI on PR #66 | `gh run list` | `CI` success; `PR risk` **failure — by design** (High Risk classification of a database/backend/auth/UI diff) |

**Environment-only or designed failures:** none of the executed suites failed. The only red
status in CI is the `PR risk` gate, which is *supposed* to fail a High Risk diff and is not a
test regression. No assertion was weakened or skipped.

---

## F. Unverified items

These could not be verified in this environment. They are **not** claimed as working.

1. **Signed-in UI of every teacher, student and Super Admin screen.** The preview browser is
   signed out (no replayed session, no `.base44/preview-login.json`, no seeded account) and I
   did not create an account, because teacher registration requires Super Admin approval and
   would leave test data behind. Only the public sign-in shell was inspected visually — at
   desktop and mobile — for RTL, brand and overflow.
2. **A real published creator page (`/c/{slug}` with content).** No published profile exists in
   this sandbox; only the not-found state was verified visually (correct 404 copy, no data
   leak, no crash). The payload privacy guarantee is backed by executed backend tests.
3. **Backup archives surviving container recreation** — verified only through the Compose
   configuration, not at runtime (P3-2).
4. **AI provider end-to-end with a real key** — `AI_PROVIDER` is empty here, so the gateway
   answers `AI_NOT_CONFIGURED`; only the provider contract and mock path are tested (P3-3).
5. **Production/cPanel runtime** — the build and its assertions ran; the app was not deployed
   or started on a cPanel host.
6. **Keyboard-only navigation and screen-reader passes** on signed-in screens — not performed
   beyond the sign-in shell.
7. **Load/scale behaviour** — no concurrency or volume testing was attempted; the per-teacher
   AI burst guard is process-local and documented as such.

---

## G. Audit hygiene

- No application code, migration, test or configuration was modified by this audit; this
  document is the only change.
- No PR was merged, nothing was deployed, no production data was read or written, ClassManager
  was not touched, no paid provider was added, Groq was not activated, and the AI Game Builder
  remains disabled.
- Every PostgreSQL instance used for verification was a disposable container created for this
  audit; the running preview stack was not restarted or migrated.
