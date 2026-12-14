# Xdars — v3.0.0

**Xdars** (ایکس درس, [Xdars.ir](https://Xdars.ir)) is a complete, standalone Persian (RTL)
examination platform for teachers and students:
classes, students, question bank, exam builder, persistent assignments, a timed student
runner with autosave/resume, automatic and manual grading, reports, full JSON
backup/restore — including migration of the original v0.7.0 data — and CMQ question-package
import (AI-extracted questions with a validation report, review workspace and teacher
approval before anything reaches the question bank). Every date is entered and shown in the
Persian (Jalali) calendar — Persian month names, weekdays and digits — while timestamps stay
ISO-8601 instants so historical data never shifts.

The **standalone build** is plain HTML, CSS and classic JavaScript modules: no React, no
Next.js, no bundler, no runtime dependency, no CDN and no paid service. It opens and works
offline from a single HTML file.

The **server deployment** adds a NestJS API and PostgreSQL behind the same interface: real
teacher and student accounts (national code + password), multi-teacher student memberships,
a single super admin, and versioned workspace backups. It ships as one Docker image. See
[`docs/PRODUCTION-DEPLOYMENT.md`](docs/PRODUCTION-DEPLOYMENT.md).

## Quick start

### Use the standalone file

Open `dist/Xdars_v3.0.0.html` in a modern browser. Everything is
inlined; no server is required.

### Run the modular source locally

```sh
node tools/dev-server.mjs      # http://localhost:3000
```

Any static file server works. The app is a hash-routed SPA (`#/dashboard`, `#/student`).

### Run the production server (Docker)

```sh
docker build -t xdars:3.0.0 .

# One-shot migration, run and verified before the rollout (never at container start):
docker run --rm --env-file .env.production xdars:3.0.0 \
  node backend/dist/database/run-migrations.js

docker run --rm -p 3000:3000 --env-file .env.production xdars:3.0.0
```

The container starts the API and nginx only; it never applies migrations. Set the two
national-code keys before the migration step — a production instance refuses to boot without
them. See
[`docs/PRODUCTION-DEPLOYMENT.md`](docs/PRODUCTION-DEPLOYMENT.md) for the full runbook,
[`docs/ENVIRONMENT-VARIABLES.md`](docs/ENVIRONMENT-VARIABLES.md) for every variable and
[`docs/MIGRATION.md`](docs/MIGRATION.md) for the migration and rollback procedure.

### Build the standalone file

```sh
node build.mjs                 # writes dist/Xdars_v<version>.html
```

### Build the release ZIP

```sh
node tools/package-release.mjs # writes dist/xdars-<version>.zip
```

The ZIP carries the source, docs, tests and exactly one executable file: the standalone
HTML built from the version in `src/core/version.js` (cross-checked against
`package.json`). Older standalone builds (for example `ClassManager_Exam_Center_v0.7.0.html`)
are not part of the repository or any release package; their data is still imported through
the migration code described in
[`docs/MIGRATION.md`](docs/MIGRATION.md).

### Run the tests

```sh
node --test tests/*.test.js    # Node 22+, no dependencies
```

## First five minutes

1. Open **تنظیمات و پشتیبان** and enter the school / teacher / academic year.
2. Create a class in **کلاسها**, then add students in **دانشآموزان** (or import a CSV).
3. Add reusable questions in **بانک سؤال**, or build questions directly in **آزمونساز**.
4. In the builder, set the title, subject, grade, duration and question scores. The score
   panel shows the running total against the default total of 20 (editable), can suggest an
   even split, and rebalances the adjustable questions when one score changes; a score the PDF
   states is kept exactly and never moved. **انتشار** first shows the score table for
   confirmation, then validates that the exam has questions and a total above zero. Drafts
   can be previewed (student view plus answer key) before publishing.
5. In **تخصیص آزمون**, assign the published exam to a class, set the window and deadline
   policy, and activate it.
6. Open **پنل دانشآموز**, sign in with the student code (for example `S-0001`), start the
   exam, answer, submit, and return to **نتایج و تصحیح** to grade essays.
7. In **تنظیمات و پشتیبان**, download a JSON backup. It covers every module.

## What is implemented

### Teacher workspace

- Workspace profile (name, school, teacher, academic year), subject management and
  configurable auto-grading normalization rules.
- Classes: create, edit, delete (guarded while students or assignments exist), student counts.
- Students: stable internal ID + school code, first/last name, multiple class membership,
  active/inactive status, search, class filter, CSV import/export, per-student exam history,
  optional PBKDF2-hashed PIN.
- Question bank: all eight question types, subject/grade/chapter/topic/skill/difficulty/tags,
  filters for every dimension, duplicate detection, and immutable snapshots when added to exams.
- CMQ import: ZIP package validation (manifest, schema version, every question and asset,
  duplicate ids, archive hardening), confidence/provenance review states, per-question editing,
  reordering, deletion, manual additions, individual or bulk approval, and transfer of approved
  questions into the bank. See `docs/CMQ_STANDARD_SPEC.md` and `docs/PDF_TO_EXAM_WORKFLOW.md`.
- Exam builder: create, edit, duplicate, delete, archive, publish/unpublish, preview (drafts
  included), reorder, per-question scores with a live total against the default total of 20,
  an explicit suggested split, proportional rebalancing that leaves PDF scores fixed, and a
  score-table confirmation before publishing; draft autosave in the browser session. A
  question the package gives no score for can ask the AI gateway for a suggestion, which only
  becomes a real score when the teacher confirms it.
- Assignments: exam + class + practice/graded type + start/deadline + active flag +
  deadline policy + instructions; edit, activate/deactivate, soft delete; participation,
  completion and pending-grading statistics.
- Reports: filters by exam, class, student, subject, date range and grading status;
  graded-only averages (never misleading when nothing is graded), highest/lowest,
  participation, question-level performance, CSV export.
- Backup: full JSON export, complete validation before writing, merge or confirmed replace,
  legacy v0.7.0 files, unknown-field preservation, pre-restore safety snapshot and undo.

### Student portal (visually separate, no teacher controls)

- Sign-in with school code (and PIN if the teacher set one).
- Only active assignments for the student's own classes, only published exams with questions.
- Exam cards show type, subject/grade, question count, duration, deadline and instructions.
- Runner: countdown from the stored deadline, per-question navigation palette, flagging,
  answer autosave, resume after leaving or refreshing, confirmation before submit,
  duplicate-submission protection, automatic submission on timeout, and a configurable
  “block at deadline” policy.
- Results: practice results immediately; graded results only after the teacher finalizes
  grading; per-question review, correct answers, explanations and teacher feedback when released.

### Grading

- Automatic grading for single choice, multiple select (exact set, all-or-nothing),
  true/false, fill-in-the-blank and short answer with explicit accepted answers only
  (never guessed), matching with proportional credit per correct pair, and numeric
  answers within an absolute tolerance.
- Optional normalization: whitespace, Persian/Arabic characters, digits, punctuation,
  diacritics and Latin case.
- Manual essay grading with atomic validation (0..question score), partial-progress saving,
  finalize guard while any manual score is missing, and reopening for edits.
- Consistent result calculation: earned, total, percentage, correct/incorrect/unanswered,
  pending manual grading.

### Security and data integrity

- No user data is ever assigned to `innerHTML`; the UI builds DOM with `textContent`.
- Imported and form data is type-checked, sanitized, length-capped and validated.
- Storage writes are clone → validate → persist → verify; failed writes leave memory and
  stored data untouched and report a clear error (including quota errors).
- Corrupt stored documents are moved aside, never overwritten.
- Answer keys are stored only in the internal attempt/submission snapshot; the student-facing
  projection strips them.
- Student sessions are checked in the service layer, not just by hiding buttons.

### Server workspace (PostgreSQL + NestJS API)

The same product also runs as a server workspace (`backend/`): accounts with roles, classes and
students, the question bank, exam builder, assignments and grading — all authorized and graded
on the server.

- **HTML5 game packages.** A teacher uploads a finished game as a ZIP bundle or a single
  `.html` file; the browser and the API validate it with the same module (extension **and**
  magic bytes, entry file, path and size limits, static JavaScript syntax check) and the
  package is stored in PostgreSQL.
- **Teacher preview** in a sandboxed iframe through a 30-minute capability token, plus a
  copy-ready AI prompt for generating a compatible game.
- **Student gameplay** in the same sandbox (opaque origin, no session cookie, no network), with
  server-side assignment, attempt limits, deadlines, resumable attempts and result reports; a
  self-reported score is stored and labelled as untrusted.
- **Five native game types** (multiple choice, true/false, matching, word/answer, timed quiz)
  with a teacher builder, publishing, assignments, student gameplay and analytics.
- Expired capability tokens are pruned by a small in-process cleanup job.
- **AI gateway.** Teacher-only, quota-controlled AI features behind a provider-independent
  gateway with atomic reservation, idempotent refunds and an append-only usage ledger. The
  Google Gemini adapter is implemented and tested but stays disabled until the deployment is
  allowed to use it. See [`docs/AI-GATEWAY.md`](docs/AI-GATEWAY.md).

See [`docs/HTML5-GAMES.md`](docs/HTML5-GAMES.md) and [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Project layout

```
index.html                  development entry (classic scripts, no build)
src/core/                   storage-independent domain layer
  util.js                   ids, dates, normalization, CSV, errors
  schema.js                 schema version, defaults, entity validation
  storage.js                storage adapters (localStorage / memory)
  migrations.js             v0.7.0 migration, shape upgrades, unknown fields
  store.js                  atomic state store, rollback, diagnostics
  grading.js                auto/manual grading and result calculation
  backup.js                 backup creation, validation, merge
  auth.js                   replaceable auth boundary, PBKDF2 PIN hashing
  cmq.js                    CMQ package reader, validator, review states
  cmq-prompt.js             standardized, provider-independent extraction prompt
  game-engine.js            shared gameplay engine (browser and server-side grading)
  html5-package.js          HTML5 package validation (browser and API)
  html5-prompt.js           copy-ready prompt for generating a compatible HTML5 game
  service.js                business rules, authorization, reports, backup orchestration
  import-service.js         CMQ import batches, approval, commit into the bank
src/ui/                     DOM helpers, shell/router, teacher views (incl. teacher-import.js), student portal
src/styles/app.css          design tokens and responsive RTL styling
backend/                    NestJS API, PostgreSQL schema/migrations and its test suite
tests/                      Node test suite (201 tests)
tools/dev-server.mjs        dependency-free static dev server
build.mjs                   inlines CSS + modules into the standalone artifact
src/styles/fonts/           bundled Vazirmatn variable font + OFL licence
docs/                       architecture, security, CMQ standard, PDF workflow, integration spec, migration, responsive, typography, reports
```

## Data and backup

State is stored in `localStorage` under `cmec_state_v1`. On first run, the four v0.7.0 keys
(`cmec_exams_v1`, `cmec_questions_v1`, `cmec_submissions_v1`,
`cmec_workspace_settings_v1`) are migrated automatically and left untouched. Backups are
versioned (`format: cmec-backup`, `schemaVersion` follows the app schema) and fully
validated before any write. See [docs/BACKUP-COMPATIBILITY.md](docs/BACKUP-COMPATIBILITY.md).

## Browser support

Chromium-based browsers on desktop and Android, Safari on iOS/iPadOS and desktop, and
Firefox. Layout is RTL, keyboard-navigable, with visible focus states and touch-friendly
controls. Navigation is complete at every width: a grouped sidebar on desktop and tablet, a
collapsible sidebar on large screens, and on phones a bottom bar plus a drawer that contains
**every** module. Persian text renders in the bundled Vazirmatn variable font, offline.
See [docs/RESPONSIVE-DESIGN.md](docs/RESPONSIVE-DESIGN.md) and
[docs/TYPOGRAPHY.md](docs/TYPOGRAPHY.md).

## Known limitations

The standalone browser build has no authentication, tenant isolation or server-side grading,
and `localStorage` must not be treated as secure storage. Educational games and uploaded
HTML5 packages run only in the server workspace; PDF/Excel export is not implemented and is
labelled as unavailable rather than simulated. The complete list is in
[docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md).

## Documentation

- [HTML5 game packages](docs/HTML5-GAMES.md)
- [Technical audit of v0.7.0](docs/AUDIT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Security model](docs/SECURITY.md)
- [Super admin and secure bootstrap](docs/SUPER_ADMIN.md)
- [API contracts for the future backend](docs/API-CONTRACTS.md)
- [Data migration to PostgreSQL](docs/MIGRATION.md)
- [Modernization plan (React/TypeScript, modular monolith)](docs/MODERNIZATION.md)
- [Responsive design](docs/RESPONSIVE-DESIGN.md)
- [Typography](docs/TYPOGRAPHY.md)
- [Backup & migration compatibility](docs/BACKUP-COMPATIBILITY.md)
- [Production release readiness](docs/PRODUCTION-RELEASE-READINESS.md)
- [Host agent upgrade checklist](docs/HOST-AGENT-UPGRADE-CHECKLIST.md)
- [Disaster recovery rehearsal](docs/DISASTER-RECOVERY-REHEARSAL.md)
- [Test report](docs/TEST-REPORT.md)
- [Engineering report of this upgrade](docs/UPGRADE-REPORT.md)
- [Known limitations](docs/KNOWN-LIMITATIONS.md)
- [Changelog](CHANGELOG.md)
