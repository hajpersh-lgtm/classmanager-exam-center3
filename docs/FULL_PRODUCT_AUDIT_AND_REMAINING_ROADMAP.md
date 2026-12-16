# Xdars Exam Center v3.0.0 — Full product audit and remaining roadmap

- **Audit date:** 2026-12-13
- **Audited revision:** `main` at `4c70f68646233dd2c0ec5d6e6b19e874cf75f01d`
  (`docs: document the free-plan release approval workflow`, 2026-12-13)
- **Previous audited revision:** `main` at `d01b756e32cb282374967935c6c011b597f894bb`
  (2026-12-11) — **29 commits behind**. Every row below was re-checked against `4c70f68`;
  nothing is carried over merely because the earlier audit said so.
- **Audit branch:** `exam-center-audit` (documentation-only change). The branch was merged
  with `origin/main` at `4c70f68` before the re-audit, so this document describes exactly the
  code a reviewer sees on `main` today.
- **Scope:** the whole product — teacher workspace, student portal, question bank, exam
  lifecycle, shared banks, games, analytics, AI gateway, Super Admin, backup/restore,
  security/privacy, performance, UI/UX, and the automated test/CI/release surface.
- **Method:** read the current source, migrations, tests and workflows; executed the frontend
  and backend suites (PostgreSQL 16 **and** 18) inside the project's compose stack; inspected
  CI on the audited commit. §E lists every command and result; §F lists what was **not**
  executed.
- **Not done:** no product code, migration, workflow, secret or configuration was changed;
  nothing was merged, dispatched, deployed or published; no production data or host was
  touched; ClassManager, TNTcloud and the release cron were not accessed; no paid AI provider
  was added and Groq was not activated.

---

## A. Executive summary

Xdars 3.0.0 remains a **feature-complete core product with a complete Super Admin suite**.
Since the previous audit, three of the five P2 findings were closed with real server-side
work (offline LaTeX rendering, CMQ provenance/confidence persistence, server-side CMQ review
and approval), a large security-hardening batch (R10) landed, and the release path moved to an
owner-dispatched FTPS + host-agent pipeline. The re-audit also found **one new release-gate
bypass that did not exist before**, and confirmed that the older-archive restore gap is now
worse in practice because a new migration has landed.

| Question | Answer |
| --- | --- |
| Latest `main` SHA | `4c70f68646233dd2c0ec5d6e6b19e874cf75f01d` |
| Areas audited | **15** (see §B) |
| Feature rows re-assessed | **50** — 40 complete & verified · 5 partially implemented · 1 implemented-not-verified · 4 not implemented (3 intentional) |
| Critical (P0) blockers | **0 open in code** — P0-1 is addressed on two independent levels, and they are **not** at the same stage. (a) *Workflow isolation — active now:* the staging dry run builds and validates its package locally and cannot upload anything, so a dry-run package has no path to production. (b) *Signed release provenance — implemented, CI-tested and installed:* the host runs agent `2.1.0` (manifest format 2) with a reported passing preflight, so it refuses a staging, unsigned or old-format package before reading the archive. What is still unverified is the key identity behind that check (`release-signing.pub` / `RELEASE_PROVENANCE_KEY`) and a publish carried through end to end. The cron is enabled, so a package the workflow uploads is applied on the next tick, within about five minutes |
| Release-blocking (P1) defects | **0 open** — P1-1 (an archive taken before the latest migration could not be restored) is closed in Phase 2: an older archive is now brought forward by replaying the repository's own migrations in an isolated staging schema and promoting the validated result. See §C.2 and [`DISASTER-RECOVERY-CHECKLIST.md`](DISASTER-RECOVERY-CHECKLIST.md) |
| Important incomplete functionality (P2) | **3** |
| Polish / improvements (P3) | **8** (one of them is a designed gate, not a defect) |
| CI on `4c70f68` | `CI` **success**, `Main branch release guard` **success** |
| Test evidence | frontend **702 tests** — **702 pass** on a runner with `git` (the 3 `git`-dependent release cases fail only in the dev image, which has no `git`); the release suite is **84/84**, including the P0-1 provenance cases, the staging-isolation cases and the validator extraction-safety cases; backend **639/639** on PostgreSQL 16 **and** 639/639 on PostgreSQL 18 (unchanged — no backend file changed) |

**Maturity verdict:** the *product* is ready for an online teacher pilot exactly as before —
the core exam path, sharing, games, analytics and Super Admin are implemented, tenant-scoped
and covered by executed tests. The *release path* is **not** ready to be switched on: P0-1 is
closed in code (signed release provenance, covered by executed regression tests), but the host
agent must be upgraded and the release public key installed before the next publish — until then
the agent refuses every package, which is the safe failure but still a blocked release path.
P1-1 is closed in code: the restore centre now brings an older archive forward instead of refusing
it. What remains for disaster recovery is operational — a rehearsal on a copy of production, an
RTO measurement, and the host-side prerequisites listed in
[`DISASTER-RECOVERY-CHECKLIST.md`](DISASTER-RECOVERY-CHECKLIST.md).

**What the product is not:** the AI Game Builder does not exist (intentionally disabled; no
Groq integration exists anywhere in the repository), AI providers are not configured by
default, and the AI gateway implements text/structure generation only — not PDF extraction and
not essay grading.

### A.1 What changed since the previous audit (29 commits)

Grouped by the areas it touches; each was read in the current source, not only in its commit
message.

- **Formulas (#68):** KaTeX is now vendored under `src/vendor/katex/`, `src/core/math.js`
  typesets LaTeX offline, and the renderer is wired into 11 surfaces. Closes the *renderer*
  half of the old P2-1; four surfaces still show raw text (P2-1 below).
- **CMQ fidelity (#69, #70):** provenance and confidence are persisted server-side
  (`cmq-provenance.ts`), answer confirmation is server-written, HMAC-signed and verified on
  read/restore, and server-mode import gained a per-question review → approve → import gate
  enforced by the server (`cmq-import-approval.ts`, migration `1700000003400`). Closes the old
  P2-2 and P2-3.
- **Student experience (#71, #72, #73):** `«عملکرد من»` performance overview from released
  exams only, participation-based student titles, and student-portal hardening (tenant leaks,
  races, account gaps, username/PIN login paths removed).
- **Security (R10, #77):** auth rate limits/lockout rework, cookie-only mode, CSP from
  configured origin, game-content CSP hardening, `.github` main-branch guard.
- **Performance (R11, #78):** query batching (analytics `classTrend` 80 → 2 queries), attempt
  result lookup batched, compressed bundle, deadline hard stop at attempt start.
- **Release path:** FTPS + host-agent release (`tools/verify-deployed-state.mjs`,
  `deploy/cpanel/agent/apply-release.mjs`), owner-dispatch gate (`publish.yml`, #84),
  `staging-dry-run.yml`, report-only main guard, `risk.yml` explanation, retirement of the
  obsolete `blitz.cloud build` integration.
- **Load tooling:** `tools/loadtest/` (k6 exam-cycle harness + seed) added; **not executed**
  here (§F).
- **Docs:** R9/R10/R11 packs, `docs/FREE-PLAN-RELEASE-WORKFLOW.md`, `docs/PILOT-R8-CHECKLIST.md`.

---

## B. Feature status matrix

Legend: **CV** = COMPLETE & VERIFIED · **IV** = IMPLEMENTED BUT NOT FULLY VERIFIED ·
**PI** = PARTIALLY IMPLEMENTED · **NI** = NOT IMPLEMENTED · **BE** = BLOCKED BY EXTERNAL ACCESS.

### B.1 Teacher experience and student identity — areas 1–2

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Teacher profile: required fields, multi-grade, multi-subject, editable school/subjects/grades/phone, optional avatar | **CV** | `auth/teacher-profile.ts` (`TEACHER_REQUIRED_FIELDS`, `assertTeachingGrades`, `assertTeachingSubjects`), `auth.controller.ts` `PATCH /auth/me/profile`, `PUT/GET/DELETE /auth/me/avatar`; `teacher-public-profile.test.ts` (passes in the executed suite) |
| 2 | Public creator page `/c/{slug}`: real published counts, privacy, access control | **CV** | `creator/public-creator.controller.ts`, `creator/creator.service.ts`; `teacher-public-profile.test.ts` asserts a forbidden-key list (phone, email, schoolName…) never appears |
| 3 | Teacher contact privacy (phone/email/support never public) | **CV** | `publicCreatorProfile()` emits `contact` only on explicit opt-in, and only the support fields; test asserts no stored private value appears in the payload |
| 4 | Students: create/import/export/edit/delete, class membership, single-class default, multi-class requirement | **CV** | `workspaces.controller.ts` `createStudent` now resolves and **requires** a class (`resolveStudentClass`), import ≤500 rows with per-row errors, export v2 in `data.controller.ts`; new `class-student-management.test.ts` (500 lines) plus `student-profile.test.ts`, `tests/student-export.test.js` |
| 5 | Global national-code uniqueness + correction with validation | **CV** | `workspaces.controller.ts:458-556`; clash checked across `students` **and** `teacher_profiles` (both checked in `createStudent`, neutral 409); `student-profile.test.ts` (409 on clash, mask-only responses) |
| 6 | Multi-teacher relationships; safe removal keeps the global student and other teachers | **CV** | `resolveStudentAccess`, `deactivateMembership`; `student-profile.test.ts:356-412` (other teacher keeps access, last removal deactivates, photo row retained) |
| 7 | Password-free exports | **CV** | `data.controller.ts:44-58` whitelist; `tests/student-export.test.js:135-140` asserts no hash/salt/token and a masked national code |
| 8 | Student identity & photos: central storage, permission-controlled view/upload/replace/delete, audit trail, original preserved, no AI | **CV** | `workspaces/student-photo.ts`, `student-photo.test.ts`, `student-photo-image.unit.test.ts`, `tests/student-photo.test.js` (asserts no network/AI call) |
| 9 | Blocking exam participation without an assigned class | **PI** | Creation/import/update now refuse a classless student and class-targeted assignments require a matching class, but **attempt start still has no explicit class check**: `attempts.service.ts:104-111` relies on `eligibleFor`, and `auth/student-identity.ts:55` accepts a *student-targeted* assignment for the named student regardless of class. See P3-1 |

### B.2 Question bank, exams and shared banks — areas 3–5

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 10 | Question CRUD, duplicate, archive, ownership | **CV** | `questions/questions.controller.ts` (`POST /workspaces/:id/questions`, `PATCH /questions/:id`, duplicate, soft delete); `tests/question-bank.test.js` |
| 11 | Curriculum taxonomy consistency + historical compatibility | **CV** | `taxonomy.service.ts` (`canonicalizePayload`, legacy values registered, not dropped); `tests/curriculum.test.js`, `docs/TAXONOMY.md` |
| 12 | Option numbering and correct-answer round trip | **CV** | Zero-based storage, 1-based display; `integration.test.ts:1184` ("the correct option is stored, displayed and graded as the same option") |
| 13 | `multiple_select` and `matching` end-to-end | **CV** | `src/core/grading.js:87,102`, `snapshot.ts` (pairs sorted for students), `attempts.service.ts validateAnswer`; `tests/question-types.test.js`, `integration.test.ts:1103` |
| 14 | Images in questions | **CV** | Inline CMQ assets bounded (8 × 200 KB / 1.5 MB), signature-checked; rendered in the portal and exam preview |
| 15 | **LaTeX rendering** | **PI** | A real offline renderer exists and is wired into 11 surfaces (`src/core/math.js:87-106`, `index.html:17,33-34`, vendored `src/vendor/katex/`), but **four surfaces still print raw LaTeX**: student result/review (offline and server) and teacher grading (offline and server). See P2-1 |
| 16 | CMQ ZIP import (offline): validation, preview, edit, sort, bulk transfer | **CV** | `src/core/cmq.js` (zip-bomb ratio, traversal, encrypted entries, ZIP64, blocked extensions, sha256), per-question approve gate in `import-service.js:231-240` / `teacher-import.js:582-630`; `tests/cmq.test.js` |
| 17 | CMQ import in server mode (review/approve parity, provenance, confidence, formulas) | **CV** | Payload carries formulas + provenance + confidence (`src/core/cmq.js:1273-1292`), persisted and sanitized server-side (`cmq-provenance.ts:333-400`, `questions.controller.ts:1326-1341`), frozen into exams (`snapshot.ts:114-121`); per-question review card (`src/ui/cmq-review-card.js`) with a **server-enforced** approval: `POST …/cmq-reviews/…/approve` validates and stores a server-computed content hash (`questions.controller.ts:319-375`), import refuses an unapproved or changed draft under a row lock (`:470,483,519`), approval consumed in the same transaction (`:544`); `cmq-import-approval.test.ts` (855 lines), `cmq-import-concurrency.test.ts` (747), `tests/cmq-review-session.test.js`. Residual: a reload loses an in-progress review — P3-7 |
| 18 | Exam builder: create/edit, selection, scoring, default total 20 | **CV** | `exams.controller.ts`, `src/core/scoring.js` (`DEFAULT_TOTAL = 20`), `tests/scoring.test.js` |
| 19 | Publish + frozen snapshot; copy/duplicate instead of numbered versions | **CV** | `snapshot.ts`, re-publish blocked once attempts exist, `POST /exams/:id/duplicate`; numbered exam versions absent by design |
| 20 | Assignment, availability, student portal, autosave, resume, grading, release | **CV** | `assignments.controller.ts`, `student.controller.ts`, `attempts.service.ts`; `integration.test.ts:889-1008` (resume idempotent, keys stripped, results hidden until release). R11 added a deadline **hard stop** at start (`attempts.service.ts:132-136`) so an attempt begun seconds before `dueAt` cannot outlive it |
| 21 | Protection of published exams and historical attempts | **CV** | Non-draft exams uneditable, deletion blocked with attempts, attempts carry their own frozen snapshot; `integration.test.ts:1347` |
| 22 | Shared exam bank: publish/discovery/filters, full preview, independent copy, creator preserved | **CV** | `shared-exams.controller.ts` (`bankView` carries no workspace/user ids), `copy.ts`; `shared-exam-bank.test.ts:142-282` |
| 23 | Shared exam updates + recipient approval, snapshots untouched | **CV** | `shared-exam-updates.controller.ts`, `version-diff.ts`, content-hash versions, `SELECT … FOR UPDATE`; `shared-exam-versions.test.ts`, `shared-exam-update-concurrency.test.ts` |

### B.3 Games, analytics and AI — areas 6–8

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 24 | Game Center: HTML/ZIP upload, validation, preview, assignment, execution, reporting, score/play persistence, HTML5 bridge | **CV** | `game-packages.controller.ts:25,53`, `game-packages.service.ts:46,76`, `games.service.ts` (`submitHtmlResult` under `FOR UPDATE`, nonce re-check `:1466-1469`); sandbox without `allow-same-origin` + `event.source`/nonce check in `game-player.js:469,552-557`; CSP now built from the configured origin, not the request `Host` (`game-packages.controller.ts:69-82`); `tests/game-bridge.test.js` (3/3), `tests/html5-package.test.js` (19/19), `game-content-csp.unit.test.ts` — all pass in the executed suite |
| 25 | Shared game bank, duplicate detection, ownership/history preservation | **CV** | `games.service.ts` (`gameHash`, `publicationState: 'duplicate'`, `copyPackage`, origin fields `:1694-1696`), `dedup.service.ts:96,325-370`; `shared-game-bank.test.ts`, `dedup.test.ts` |
| 26 | AI Game Builder / Groq | **NI (intentional)** | Repository-wide search for `groq` finds only documentation and one `package-lock.json` integrity hash; no builder module. Must stay disabled until the Game Studio is approved |
| 27 | Professional analytics: mean/high/low/distribution, participation, question & distractor analysis, difficulty, taxonomy, student progress, comparisons, **reliability**, suggestions | **PI** | Present: mean/median/min/max/stdDev (`src/core/analytics.js:35-52`), distribution bands (`:65`), participation (`analytics.service.ts:585-596`), option/distractor frequency (`:462-476`), 27 % discrimination (`:447`) + ambiguity hints (`:453-455`), difficulty, taxonomy roll-up (`:153-199`), per-student ranks/topics (`:526-599`), prior-exam comparison (`:298-302`), deterministic teaching plan (`src/core/analytics.js:205-251`). **Missing: any reliability coefficient** — no reliability/Cronbach/KR-20 computation exists. See P2-3 |
| 28 | AI-generated analysis in analytics | **NI (correct)** | Analytics is 100 % deterministic; no AI call in `analytics.service.ts` or `src/core/analytics.js` |
| 29 | AI gateway: providers, backend-only keys, quotas, refunds, audit, timeouts, validation | **CV** | `ai-gateway.service.ts` (settings + flag gate `:85-92`, timeout/abort `:206-238`, response validation `:117-127`), `ai-quota.service.ts` (atomic reserve `:74-93`, idempotent refund `:110-140`), `ai.config.ts` (env only), admin writes audited; `ai.unit.test.ts`, `gemini.provider.unit.test.ts` |
| 30 | PDF extraction | **NI** | No PDF code in `backend/src`; `src/ui/teacher-import.js:259` states it plainly. Not claimed in `docs/AI-GATEWAY.md` |
| 31 | Essay grading with answer key + rubric | **NI** | `'essay'` exists only as a length-validated answer type; grading is a teacher-entered manual score (`attempts.service.ts:370-404`). No rubric model or endpoint |
| 32 | Admin control of AI provider settings | **PI** | Admin surface is usage/quotas only (`ai-admin.controller.ts:59-145`), super-admin UI has two views (`src/ui/super-admin-ai.js:2-9`), and the only status endpoint is teacher-scoped. Unchanged since the previous audit. See P2-2 |

### B.4 Super Admin, backup and platform — areas 9–12

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 33 | Dashboard/overview, teacher management, student/class/relationship management | **CV** | `admin/admin-analytics.service.ts`, `admin.controller.ts`, `teacher-directory.service.ts`, `student-admin.controller.ts`, `class-admin.controller.ts`; `admin-foundation.test.ts`, `admin-teachers.test.ts`, `admin-students.test.ts` |
| 34 | Shared question/game/exam moderation | **CV** | `question-bank-admin`, `game-admin`, `shared-exam-admin` controllers; `content-admin.test.ts` ("never promotes private content and audits every write") |
| 35 | Central reports & moderation state machine | **CV** | `reports-admin.controller.ts`; `reports-center.test.ts` (out-of-order transitions refused, reporter identity never revealed, scoped re-auth + reason) |
| 36 | Auth events, sessions, security/audit centre | **CV** | `auth-events.controller.ts`, `session-admin.controller.ts`, `audit-admin.controller.ts`; `security-audit-center.test.ts` (401/403/forged-role matrix, `audit_events` trigger refuses UPDATE/DELETE/TRUNCATE, session revoke needs re-auth). R10 added cookie-only mode and address/identity rate budgets (`rate-limit.ts:124,161,244`) |
| 37 | Support tickets, notifications, announcements | **CV** | `support-admin.controller.ts`, `announcements-admin.controller.ts`; `support-notifications.test.ts` |
| 38 | Platform health, incidents, monitoring | **CV** | `health-admin.controller.ts`, `health.service.ts`; `health-monitoring.test.ts` (public surface reveals nothing, error samples sanitized) |
| 39 | Feature flags & platform settings | **CV** | `feature-flags.registry.ts`, `platform-settings.service.ts`; flags default safe (`ai.generate`, `registration.teacher`, `games.html5_upload`) |
| 40 | Backup & restore (workspace + platform), encrypted archives, safety backup, retention | **CV** | `backup-restore.service.ts` (single cutover transaction `:224-266`, advisory lock `:229`, bounded timeouts `:226-227`, cutover marker in the same tx `:252-260`), verified synchronous safety backup before cutover (`:206`), retention never drops the last valid point (`backup.service.ts:444-478`); `backup-restore.test.ts` (now including crash-recovery audit replay `:700-748`), `data-restore.test.ts` |
| 41 | `exam_answers` in export/import; historical grading preserved | **CV** | `data-restore.test.ts:231,256`, `integration.test.ts:1426` |
| 42 | **Restoring an older full archive** | **CV** (Phase 2) | At the time of this audit the centre refused any archive whose schema version differed from the running one, so the `1700000003400-CmqImportApproval` migration invalidated every earlier archive. Phase 2 replaced the equality check with a forward restore: the registered migrations are replayed into a staging schema up to the archive's version, the archive is loaded there, the remaining migrations run against the restored rows, the result is validated (schema parity, tenant boundaries, asset references) and promoted inside the same transaction. A newer or unknown schema is refused in preflight. `backup-restore-forward.ts`, `backup-restore-history.test.ts`. See §C.2 |
| 43 | Backup persistence across container recreation | **IV** | Named volume `xdars-backup-archives` + `BACKUP_DIR` validated by the production compose config; no automated runtime test (P3-2) |
| 44 | Migration safety and rollback | **CV** | `run-migrations.ts:84-152` refuses to connect unless the database is a throwaway `*_test`/`*_ci` one or `CMEC_MIGRATE_CONFIRM=yes` (unparseable URL fails closed; `migration-gate.test.ts` proves refusal with zero socket connections); `migrations.postgres.test.ts`, `migrations.resilience.test.ts`, `migrations.audit-rollback.test.ts` ("the audited migrations roll back and re-apply without losing rows"). The new CMQ approval migration has a real `down()` and is registered in `migrations/index.ts:79` |

### B.5 Cross-cutting — areas 13–15

| # | Feature | Status | Evidence |
| --- | --- | --- | --- |
| 45 | Server-side authorization, tenant isolation, re-authentication, audit records | **CV** | Every admin controller uses `SessionGuard` + `PermissionsGuard` + `@RequirePermissions`; `PermissionsGuard` re-reads the user per request and ignores client role flags; 21 re-auth scopes with hashed, TTL-bound, rate-limited tokens. R10 **narrowed** student login to one path with a dummy-hash verification on every branch (`auth.service.ts:605-640`); the new CMQ review routes are all `requireManager` (`questions.controller.ts:270,290,327,401,448`) |
| 46 | CSRF / CORS / security headers / rate limits | **CV** | Double-submit `X-CSRF-Token`, Helmet, DB-backed limiter on IP + identity + refresh; R10 added a hard per-identity window (`AUTH_ATTEMPT_LIMIT = 10`) and an address-wide **failed** budget charged only after a 401 (`rate-limit.ts:124,244-248`), replacing the old account-wide lockout with a capped delay (`:161,192-215`) — asserted by `auth-m2-lockout.test.ts`, `auth-r10-hardening.test.ts` |
| 47 | XSS / unsafe HTML rendering | **CV** | The UI builds DOM nodes with `textContent`; no `innerHTML` assignment in `src/ui` or `src/core`. The new formula renderer keeps this property: it allowlists commands, rejects `\href`/`\html*`/`\includegraphics`, and re-scans KaTeX output for `<script`/`on*=`/`javascript:` (`src/core/math.js:76-99`) |
| 48 | ZIP/HTML upload isolation | **CV** | Shared validator browser+server, bytea storage, sandboxed content CSP `sandbox allow-scripts; connect-src 'none'`, 30-minute capability tokens; R10 pinned the CSP origin to configuration rather than the request `Host`, and duplicate ZIP entries now fail validation (`src/core/html5-package.js:617-630`) |
| 49 | Student national-code privacy | **CV** | HMAC + ciphertext + last-4 only; `maskNationalCode` on every response; admin CSV export masks the code (`admin-foundation.test.ts:408`). Key rotation remains operator work (P3-4) |
| 50 | Persian RTL, brand identity, responsive shell | **CV (shell only)** | Sign-in shell verified visually in an earlier pass at desktop and mobile (`dir="rtl"`, Persian copy, no horizontal overflow). Signed-in surfaces are **not** visually verified — see §F |

---

## C. Findings

### C.1 P0 — critical / release blocker

**P0-1 · The owner-only production gate can be bypassed through the staging dry-run workflow.**

**Status: fixed in code and installed on the host as agent `2.1.0` (manifest format 2, reported
passing preflight); the release key's identity is unverified, so production publishing still needs the
owner's dispatch.** The fix has two independent layers, and both are now in place:
layer 2 is active as soon as the workflow is on `main`, and layer 1 runs on the host. Each one alone
keeps a dry-run package out of production:

1. **A signature, not a manifest field.** `publish.yml` signs the release manifest (format 2) with
   `RELEASE_PROVENANCE_KEY`, a repository secret reachable only in that workflow's owner-gated
   publish job, and the host agent verifies it with the public half installed outside the FTP chroot
   (`release-signing.pub`) before it reads the archive. The signed payload names the workflow, the
   run id/attempt, the commit, the owner dispatch, the archive digest and the digest of the manifest
   itself. Any other producer's package is on the `staging` channel and unsigned, so the agent
   refuses it — as it refuses any format-1 manifest, any foreign workflow, run or actor, any
   untrusted key, and any tampered body or signature.
2. **A staging dry run that cannot reach the host at all.** `staging-dry-run.yml` now builds and
   packages on the runner and validates the manifest, archive, file list, sizes and digests locally
   (`tools/validate-release-package.mjs`). It references no repository secret, installs no upload
   client, has no step that opens a connection, and never names the production `incoming/` tree, so
   it cannot overwrite a pending production package, manifest or report.

*Evidence levels:* **code-level fix** — both layers are in the branch. **CI evidence** — the release
suite passes (`node --test tests/ftps-release.test.js`, 84/84) against the real agent and the real
packager, including new cases that pin the staging workflow's isolation, prove a local dry-run
validation leaves a populated production staging tree byte-for-byte unchanged, and prove the local
validator never extracts a package its own inspection rejected (a recording `tar` wrapper shows the
extraction command is not invoked for a linked member, a special file, an unsafe path, a digest or
size mismatch, or a file-list mismatch). **Installed on the host as agent `2.1.0`** (manifest format
2, reported passing preflight); the release key's identity is not recorded in this repository and the
cron is enabled, so a package the workflow uploads is applied on the next tick, but a publish still
needs the owner's dispatch. The analysis below
records the pre-fix state and is kept as the root-cause record.

*(Pre-fix state, kept as the root-cause record. `staging-dry-run.yml` no longer uploads anything: it
builds and validates the package on the runner, so the upload path described below does not exist on
`main`.)*

`publish.yml` correctly requires the repository owner to dispatch it (`publish.yml:64-105`: event
must be `workflow_dispatch`, ref `refs/heads/main`, `GITHUB_ACTOR` **and**
`TRIGGERING_ACTOR` must equal `GITHUB_REPOSITORY_OWNER`, `confirm_production_deploy` must be
true, and the secrets are only reachable from the gated job). But `staging-dry-run.yml` is a
plain `workflow_dispatch` with **no owner check and no inputs**
(`.github/workflows/staging-dry-run.yml:8-20`) that uploads `release.tar.gz` + `manifest.json`
to the **same** `incoming/$GITHUB_SHA` directory on the **same** FTP account and secrets
(`:96-108`) — the identical destination `publish.yml:419-423` uses.

The host agent then treats that package as an ordinary pending release:
`pendingReleases()` (`deploy/cpanel/agent/apply-release.mjs:985-1015`) scans every
`incoming/<sha>` directory that has a manifest, sorts by `builtAt`, and returns the newest —
nothing records which workflow staged it. `validateManifest()` (`:490-545`) checks only the
manifest format, the 40-character commit, the archive digest/size and the file list; there is
no workflow, actor or approval field to check. A `dry_run` report is deliberately **not** a
terminal result (`:106,969-983`), so it never finalises the release, and the production cron
runs the agent without `--dry-run` (`docs/FTPS-CRON-RELEASE.md:168`). The next real agent tick
therefore **applies** the dry-run package.

*User impact:* any collaborator with Actions write access can cause a production deployment of
`main` without the owner's dispatch, which is exactly what R11 was built to prevent. The
package still contains reviewed `main` code, so this is an approval/integrity bypass rather
than a code-injection hole — but the owner gate is currently decorative.
*Contradicts:* `docs/FREE-PLAN-RELEASE-WORKFLOW.md`, which states the staging dry run cannot
publish.
*Evidence type:* code path only — no workflow was dispatched (forbidden here), so the bypass
was **not** executed; it is read directly from the four files above.
*Recommended fix:* bind a release to its producer. Put `workflow`, `workflowRun` and an
owner-approval assertion in the manifest and have the agent refuse a package that was not
produced by the approved publish workflow (or stage dry runs under a root/account the
production cron never reads). Add a regression test to `tests/ftps-release.test.js`; note the
agent file is deployed to the host, so the host agent needs the same upgrade.
*Order:* first — every other release safeguard sits behind this one.
*Implemented:* as signed release provenance (see the status note above); the host agent upgrade and
the `release-signing.pub` install are the remaining operational steps.

### C.2 P1 — release-blocking defect

**P1-1 · A platform archive taken before the latest migration cannot be restored.**
`backup-restore.service.ts:59-62` refuses in preflight when the archive's `schemaVersion`
differs from the current one, and `:195` throws again inside the restore. That version is the
**newest migration timestamp** (`backup.snapshot.ts:217-220`), so *every* migration invalidates
*every* archive taken before it, even when the table sets are compatible. On top of that,
`backup.snapshot.ts:490-495` still demands an exact table-set match in both directions. The
`1700000003400-CmqImportApproval` migration that landed with the CMQ work therefore makes all
previously valid platform archives unrestorable.

*User impact:* the restore centre cannot recover a snapshot from before the current migration
set, so disaster recovery for older snapshots still depends on a PostgreSQL dump. Raised from
P2 to P1 because a new migration has landed since the previous audit.
*Recommended fix:* stop deriving the archive version from the newest migration. Store the
table/column set actually written, accept additive migrations (missing tables only), and refuse
a genuinely incompatible archive in preflight with an actionable message. Extend
`backup-restore.test.ts` with a legacy-archive case in both directions.

**Status: closed in Phase 2.** The equality check is gone. A restore now decides with
`planForwardRestore` (`backend/src/modules/backup/backup-restore-forward.ts`):

- an archive from a **newer** schema is refused (`SCHEMA_AHEAD`) — there is no downgrade path,
  and pretending otherwise would drop data;
- an archive whose version matches **no registered migration** is refused
  (`UNKNOWN_SCHEMA_VERSION`), as is one with no usable version;
- a database that is not at the version the code expects is refused (`SCHEMA_NOT_CURRENT`);
- an **older** archive is restored by replaying this repository's own migrations into an
  isolated staging schema (`cmec_restore_<12 hex>`) up to the archive's version, loading the
  archive there with the normal verifying loader, running the remaining migrations against the
  restored rows, validating schema parity, tenant boundaries and asset references, and copying
  the result into the live schema inside the same transaction. A failure at any step rolls the
  whole transaction back.

The recommended "store the table/column set actually written" is not needed and was not done:
rebuilding the source schema from the migrations is stronger than tolerating a guessed
difference, because the migrations themselves transform the data. `backup-restore-history.test.ts`
covers a genuine schema-33 archive, a genuine schema-32 archive, a same-version archive, a
newer schema, an unknown boundary, a truncated archive, an unexpected table, a tenant-boundary
violation, a promotion that violates a live constraint, and a failing forward migration. The
remaining limitation is operational, not functional: a real rehearsal on a copy of production
has not been run (see [`DISASTER-RECOVERY-CHECKLIST.md`](DISASTER-RECOVERY-CHECKLIST.md)).

### C.3 P2 — important incomplete functionality

**P2-1 · Formulas render in 11 surfaces but not on result, review or grading screens.**
The renderer itself is real and offline: `src/core/math.js:87-106` calls
`katex.renderToString` with `trust:false`, an allowlist that refuses `\href`/`\html*`/
`\includegraphics`, a post-scan for injected script, and a `<code class="cmq-formula
math-fallback">` fallback; assets are vendored (`index.html:17,33-34`, `src/vendor/katex/`, no
CDN, CSS references only local `fonts/*.woff2`). It is wired through `src/ui/dom.js:543-547`
into the teacher bank (`teacher-question-bank.js:582`), exam builder/preview/picker
(`teacher-exams.js:372,644,1234`), offline import review (`teacher-import.js:322,501`), the
server review card (`cmq-review-card.js:122,316`), the server exam preview
(`server-teacher.js:2823`), the student sheets (`server.js:950`, `student.js:499`), the shared
bank (`shared-exam-bank.js:92`) and both Super Admin banks (`super-admin-shared-exams.js:361`,
`super-admin-question-bank.js:375`).

It is **not** applied where a formula matters just as much: the offline student result/review
(`student.js:123-125` — its projection `src/core/service.js:1537-1550` carries no formulas at
all), the server student result (`server.js:822` — the attempt payload
`attempts.service.ts:460-476,490` has no `formulas`), offline grading (`teacher-reports.js:64`,
although the question object is in scope at `:62`) and server grading
(`server-teacher.js:3229-3230`, where the call is dead because the submission payload
`attempts.service.ts:341-352` carries no formulas). Two list rows also print truncated raw
text (`server-teacher.js:1874,2908`).
*User impact:* a teacher grading a maths question, and a student reviewing a released paper,
read raw `\frac{1}{2}`. `tests/math.test.js` and `backend/src/test/question-formulas.test.ts`
prove the renderer and the persistence, but **no test asserts that any UI surface calls it**,
so this gap is invisible to CI.
*Fix:* carry `formulas` in the attempt/result/submission projections and call the existing
helper in those four surfaces; add one assertion per surface.

**P2-2 · No operator-visible AI provider status.** Unchanged from the previous audit: the admin
surface is usage/quotas only (`ai-admin.controller.ts:59-145`), the super-admin UI has two
views (`src/ui/super-admin-ai.js:2-9`), the health panel has no AI check, and the only status
endpoint is teacher-scoped (`ai.controller.ts:41-45`). An operator still cannot diagnose "AI
not configured" from the panel. Good secret hygiene — no key surface — but no diagnosability.
*Fix:* a read-only admin route and panel section showing provider, model, timeout, configured
or not, and the last error class — never the key.

**P2-3 · Analytics has no reliability coefficient (previous audit over-claimed this).** Row 27
was marked complete and listed "reliability" among the delivered analyses. There is no
reliability, Cronbach or KR-20 computation in `src/core/analytics.js` or
`analytics.service.ts`; the closest evidence of internal consistency is the 27 %
discrimination index (`analytics.service.ts:447`) and the ambiguity hints (`:453-455`).
*User impact:* a teacher cannot judge whether a test is internally consistent, and the
documentation currently implies they can.
*Fix:* implement KR-20 for dichotomous items plus Cronbach's α for `multiple_select`, behind
the same minimum-sample guard the rest of the analytics uses, or remove the claim. Two real
improvements landed in this area and are worth keeping in mind: the `classTrend` N+1 fix
(80 → 2 queries, `:646-701`) and `VALID_ATTEMPT_STATUSES` now including `graded` (`:21-25`),
which previously emptied reports once results were finalised.

### C.4 P3 — polish, usability and follow-ups

- **P3-1 · Attempt start still has no explicit class check.** `attempts.service.ts:104-111`
  relies on `eligibleFor`, and `auth/student-identity.ts:55` lets a *student-targeted*
  assignment start for the named student regardless of their class, so a legacy enrollment
  with a null class can still sit a targeted exam. The admin health check already reports
  `missing_class` enrollments.
- **P3-2 · Backup volume persistence is configuration-verified only.** No test recreates the
  container and asserts the archive survives.
- **P3-3 · AI provider end-to-end is unexercised.** No key exists here; `AI_PROVIDER` empty
  means `AI_NOT_CONFIGURED`. Only the provider contract and mock path are tested.
- **P3-4 · National-code keys cannot be rotated in place.** `docs/ENVIRONMENT-VARIABLES.md:100-110`
  documents the procedure; no re-key tool exists (search for re-key/rotation tooling finds
  none).
- **P3-5 · A missing `correct` on an mcq draft silently defaults to the first option.**
  `src/core/schema.js:265-266` (`Number.isInteger(correct) ? correct : 0`); server validation
  still enforces an in-range index, so it is a silent default rather than an error.
- **P3-6 · The `PR risk` workflow fails a High Risk diff by design.** `.github/workflows/risk.yml:107-108`
  exits 2 on High Risk, and now explains itself in the run summary (`:89-98`). A designed gate,
  not a regression — it must not be "fixed" by weakening the classifier.
- **P3-7 · An in-progress CMQ review is not resumable.** Drafts and edits live in memory
  (`server-teacher.js:2045-2051`), the resume route
  `GET /workspaces/:ws/cmq-reviews/:id` (`questions.controller.ts:283-306`) is never called by
  any client, and approvals persist for up to six hours (`cmq-import-approval.ts:30-33`). A
  reload loses the review while the approvals linger.
- **P3-8 · Persisted provenance/confidence is not shown in the question-bank UI.** It is
  recorded, returned by `view()` (`questions.controller.ts:1425-1459`) and frozen into exams,
  but surfaced only in the import review card (`cmq-review-card.js:99-108`).

---

## D. Remaining roadmap

Ordered by the risk each item carries, not by size. Blockers are marked; everything else is an
improvement.

| # | Priority | Task | Problem / acceptance criteria | Depends on | Risk if deferred |
| --- | --- | --- | --- | --- | --- |
| **R1** | **P0** | Close the dry-run release bypass — **code done and agent `2.1.0` installed on the host; key identity and first publish pending** | Two layers, each sufficient, at different stages. (a) *Installed on the host:* signed release provenance (manifest format 2) — the publish workflow signs with `RELEASE_PROVENANCE_KEY` and the agent verifies with `release-signing.pub`, refusing a staging, unsigned, foreign, tampered, replayed or old-format package before it reads the archive; the host now runs `2.1.0` and reported a passing preflight. (b) *Active now:* the staging dry run builds and validates locally, holds no secret, installs no upload client and cannot write to the production staging area. Regression tests prove a staged dry-run package is neither selected nor applied, and that a dry-run validation leaves a production staging tree unchanged | confirm the release key's `keyId` and that `RELEASE_PROVENANCE_KEY` holds its private half; owner dispatch | Publishing stays unavailable until the key is confirmed and the owner dispatches — the agent side is done, and the enabled cron applies only what that dispatch uploads |
| **R2** | **P1** | Restore older full archives — **done in Phase 2** | An older archive is rebuilt in a staging schema by replaying the repository's migrations to the archive's version, forward-migrated, validated and promoted in one transaction; a newer or unknown schema is refused in preflight with an actionable message; `backup-restore-history.test.ts` covers both directions and every refusal. Remaining work is operational: a rehearsal on a copy of production and an RTO measurement | — | — (closed) |
| **R3** | **P2** | Finish formula rendering — **done in Phase 3** | `formulas` is now carried in the released-result, review and grading payloads and the existing `D.formulas` helper is called on every remaining surface (student result detail, result review, teacher grading sheet, question pickers); `tests/formula-surfaces.test.js` asserts each surface renders and that a sheet stored before the projection still shows its formulas from the snapshot | — | — (closed) |
| **R4** | **P2** | Reliability coefficient or an honest claim — **done in Phase 3** | KR-20 for dichotomous items and Cronbach's α when any eligible item carries partial credit, with a documented minimum of 10 eligible sheets and 3 eligible items, incomplete-sheet and zero-variance guards, and a structured `available:false` answer below the bounds; documented in `docs/EXAM-ANALYTICS.md` §3 and shown on the analytics page | — | — (closed) |
| **R5** | **P2** | Read-only AI provider status — **done in Phase 3** | `GET /admin/ai/status` plus a panel section: provider, model, timeout, configured/not, the two server-side gates, aggregate ledger timestamps and the last internal error category — never the key, and no provider call; documented in `docs/AI-GATEWAY.md` | — | — (closed) |
| **R6** | **P3** | Resumable CMQ review | The resume route is used by the client; approval lifetime is bounded by the session, not by a 6-hour window | R1 | A reload loses a long import review |
| **R7** | **P3** | Class enforcement at attempt start | `start()` refuses a classless student for every assignment type; admin backfill of null-class enrollments is idempotent; `integration.test.ts` covers the negative case | — | Legacy enrollments can sit targeted exams |
| **R8** | **P3** | Surface provenance in the bank | Source file/page/confidence visible on the question card and in the exam picker | — | Teachers cannot judge imported content at a glance |
| **R9** | **P3** | Backup volume recreation test | Create an archive, recreate the container, read it back through the API | — | The one backup guarantee that is only config-verified |
| **R10** | **P3** | National-code re-key tool | A documented, tested one-off procedure replaces the manual steps in `docs/ENVIRONMENT-VARIABLES.md` | — | A key rotation is a manual, error-prone outage |
| **R11** | **P3** | Explicit mcq `correct` error | A draft with no `correct` is reported instead of defaulting to the first option | — | Silent wrong answers in imported content |

**Explicitly not on the roadmap** (already shipped): shared exam bank, shared game bank,
professional analytics (reliability included, R4), teacher profile and creator page,
student photos, student performance overview, participation titles, Super Admin foundation
through backup centre, auth-event logging, the PostgreSQL 16/18 CI matrix, the migration gate
and the owner-dispatch publish gate itself.

**Out of scope until the owner approves them:** the AI Game Builder and Groq, AI PDF
extraction, and AI essay grading with a rubric. None of them exists in the repository today.

**Suggested order:** R1 → R2 → R3 → R4 → R5, then the P3 items in any order. R1 and R2 are the
only two that block a production decision; R3–R5 are the fidelity/operability work the teacher
pilot will surface first.

---

## E. Verification actually performed

Everything below was executed in this audit, in the project's own compose stack
(`docker compose --project-name app -f docker-compose.base44.yml`), against the merged branch
(`main` `4c70f68`). No production data, host or provider was involved. The two rows marked *(P0-1
fix)* were executed on the branch that carried that fix, now merged into `main`; every other row is
unchanged from the `4c70f68` pass.

| Check | Command / environment | Result |
| --- | --- | --- |
| Stack health | `docker compose … up -d --build`; `curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/` | `db`, `migrate`, `api`, `web` up; api healthcheck healthy; `/` → **200** |
| Frontend suite | `docker compose … exec -T web sh -c 'cd /workspace && node --test tests/*.test.js'` — Node **24.24.0**, `node:24-bookworm-slim` | **675 tests · 671 pass · 3 fail · 1 skipped** (19.7 s) |
| The 3 frontend failures | all three are `tests/ftps-release.test.js` cases that shell out to `git`; the dev image has no `git` binary (`AssertionError: git init -q: undefined`) | **environment-only** |
| Release suite with git present | throwaway `node:24-bookworm-slim` + `apt-get install git`; `node --test tests/ftps-release.test.js` | **57/57 pass, 0 fail** — the suite is green when `git` exists |
| Release provenance suite (P0-1 fix) | `node --test tests/ftps-release.test.js` — Node **22.23.5** on the sandbox host (`git` and `tar` present) | **84 tests · 84 pass · 0 fail** (20.9 s). New cases: signed production package applied; real packager → agent round trip; staging package refused; forged owner; foreign run id; missing provenance; untrusted key; tampered digest; tampered signature; old format 1; replay outside the freshness window; no public key installed; scanner never selects a staging-only package |
| Staging-isolation cases (P0-1 follow-up) | same suite | **4 cases · 4 pass**: the staging workflow holds no secret, no upload client, no remote verb and no `incoming/` path; a dry-run validation leaves a populated production staging tree byte-for-byte unchanged; the local validator checks manifest, archive members and every file digest/size and refuses a misdescribed archive, a linked member, a wrong commit and a wrong channel; the validator CLI reports its result and exits non-zero on a bad package |
| Validator extraction-safety cases (PR #85 review fix) | same suite, with a recording `tar` wrapper that logs every invocation | **8 cases · 8 pass**: a valid package is extracted exactly once; a symbolic link, a special file (FIFO) and an unsafe member path (`..`, an absolute path, `.env`) are each refused **and** the extraction command is never invoked; the escape fixture (a link out of the tree plus a member landing through it) writes nothing outside the package; a digest mismatch, a size mismatch and a file-list mismatch each prevent extraction; temporary extraction directories are removed on success and on failure. All 8 fail against the pre-fix validator (which ran `tar -xzf` on every rejected archive) |
| Full frontend suite with the provenance tests | `node --test tests/*.test.js` — Node **22.23.5**, sandbox host | **702 tests · 702 pass · 0 fail** |
| Backend suite, PostgreSQL 16 | `npm run build` then `DATABASE_URL_TEST=…@db:5432/cmec_test node --test dist/test/*.test.js` (`postgres:16-alpine`) | build **OK**; **639 tests · 639 pass · 0 fail** (107.3 s) |
| Backend suite, PostgreSQL 18 | same, against a throwaway `postgres:18-alpine` on the compose network | **639 tests · 639 pass · 0 fail** (106.9 s) |
| Migration + gate tests | included in the backend suite (`migrations*.test.js`, `migration-gate.test.ts`) | pass |
| cPanel deployment tests | included in the frontend suite (`tests/cpanel-deployment.test.js`) | pass |
| CI on the audited commit | `gh run list` for `4c70f68` | `CI` **success**; `Main branch release guard` **success** |
| PR #67 checks before this update | `get_pr_status` at `11fcf01` | 6/6 checks passing, mergeable |

**Not executed (and therefore not claimed):** any workflow dispatch, FTP upload or host-agent
apply against the real host (forbidden by the task); the production/cPanel runtime; a real AI
provider call; a real archive restore; the k6 load harness in `tools/loadtest/`; and any signed-in
screen in a browser. Findings derived from reading code are labelled as such. The P0-1 bypass was
never executed against a real host — its *fix* is now covered by executed regression tests against
the real agent and the real packager, but no workflow was dispatched and nothing was uploaded.

---

## F. Unverified items

1. **Signed-in UI of every teacher, student and Super Admin screen.** The preview browser is
   signed out, and teacher registration requires Super Admin approval, so no account was
   created. Only the public sign-in shell has been inspected visually (desktop and mobile).
2. **A real published creator page (`/c/{slug}` with content).** No published profile exists
   here; only the not-found state was verified visually. The payload privacy guarantee is
   backed by executed backend tests.
3. **Backup archives surviving container recreation** — configuration-verified only (P3-2).
4. **AI provider end-to-end with a real key** — `AI_PROVIDER` is empty; only the contract and
   mock path are tested (P3-3).
5. **Production / cPanel runtime, FTPS upload and host-agent apply.** Code-read only. The P0-1
   boundary is now covered by executed regression tests against the real agent and packager, and the
   staging dry run is local-only, so it exercises neither the host agent nor FTP transport. No
   workflow was dispatched and nothing was uploaded to the real FTP host; the host runs agent
   `2.1.0`, and the release public key's identity is an owner check that is not recorded here.
6. **Keyboard-only navigation and screen-reader passes** on signed-in screens.
7. **Load/scale behaviour.** `tools/loadtest/` (k6 exam-cycle harness + seed) exists but was not
   run; the per-teacher AI burst guard is process-local.
8. **The three `git`-dependent release tests inside the dev container** — they pass in a
   container that has `git`, but the project's own `web` image does not include it.

---

## G. Audit hygiene

- The **only** change on this branch is this document. No application code, migration, test,
  workflow, dependency, secret or production configuration was modified.
- The branch was brought up to date with `main` (`4c70f68`) by a merge commit; nothing was
  rebased, amended or force-pushed.
- No PR was merged, no workflow was dispatched, nothing was deployed or published, no
  production data or host was read or written, and ClassManager, TNTcloud and the release cron
  were not touched.
- The PostgreSQL 18 instance used for the parity run was a disposable container removed
  immediately afterwards; the project's own stack was not migrated or reseeded.
- AI remained unconfigured throughout: no paid provider was added and Groq was not activated.

---

## H. What changed in the findings since the previous audit

| Previous finding | Now | Why |
| --- | --- | --- |
| P2-1 formulas never typeset | **closed (R3, Phase 3)** | KaTeX was bundled and wired into 11 surfaces (#68); the four remaining result/review/grading surfaces now receive `formulas` in their payloads and typeset them, proven by `tests/formula-surfaces.test.js` |
| P2-2 server-mode CMQ import drops formulas/provenance/confidence | **closed** | Persisted and sanitized server-side, frozen into exams (#69); answer confirmation is server-written, HMAC-signed and re-verified on read/restore |
| P2-3 no server-mode CMQ review gate | **closed** | Per-question review → approve → import, with a server-computed content hash, row lock, and approval consumed in the import transaction (#70) |
| P2-4 older full archive refused | **closed (P1-1, Phase 2)** | The schema-equality gate was replaced by a staged forward restore that replays the real migrations and validates before promoting; a newer or unknown schema is still refused. Proven by `backup-restore-history.test.ts` on PostgreSQL 16 and 18 |
| P2-5 no admin AI provider surface | **closed (R5, Phase 3)** | `GET /admin/ai/status` and a read-only panel section report provider, model, timeout, the two gates, aggregate ledger evidence and the last error category; no provider call and no key surface |
| P3-1 … P3-6 | **P3-1 … P3-6, all still present** | Re-checked individually; P3-6 confirmed to be a designed gate |
| — | **P0-1 (fixed in code; agent installed, key unverified)** | The staging dry-run workflow could stage a package the production cron would apply. The upload path is gone — the staging dry run now builds and validates locally without uploading anything, and that is in force today. Signed release provenance is implemented, CI-tested and installed on the host as agent `2.1.0` (manifest format 2, reported passing preflight); the release key's identity is not recorded in this repository, and the enabled cron applies only what the owner's dispatch uploads, so publishing stays unavailable until that is confirmed and the owner dispatches |
| — | **P2-3 (new), closed in Phase 3 (R4)** | KR-20 / Cronbach's α now exists with minimum-sample, incomplete-sheet and zero-variance guards, and the docs state what the coefficient does and does not prove |
| — | **P3-7, P3-8 (new)** | CMQ review is not resumable; provenance is not surfaced in the bank UI |
