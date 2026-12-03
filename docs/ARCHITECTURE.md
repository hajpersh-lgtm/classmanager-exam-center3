# Architecture — ClassManager Exam Center

This document describes what the code does today and the boundaries it exposes for the
ClassManager Next integration. It is written for the next engineer, not for marketing.

## 1. Runtime shape

```
index.html                     ← modular entry (development + preview)
  src/styles/app.css           ← design tokens, components, responsive rules
  src/core/*.js                ← domain + infrastructure (no DOM)
  src/ui/*.js                  ← rendering only
dist/ClassManager_Exam_Center_v1.2.0.html  ← build output (styles, scripts, font inlined)
dist/classmanager-exam-center-1.2.0.zip    ← release package (source, docs, tests, one executable)
```

Plain classic scripts, load order fixed by `index.html`, one global namespace `CM`.
No bundler, no runtime dependency, no network call at runtime.

### Layers

| Layer | File(s) | Rule |
| --- | --- | --- |
| Utilities | `core/util.js` | Pure helpers: normalization, dates, Persian digits, CSV (formula-safe), cloning. |
| Calendar | `core/jalali.js` | Jalali↔Gregorian conversion, leap years, month lengths, Persian formatting and parsing. Date-only keys stay local calendar days; timestamps stay ISO instants. |
| Schema | `core/schema.js` | Entity factories, normalization, validation, limits, version constants. |
| Storage | `core/storage.js` | `read/write/remove/keys` adapter interface. `localStorage` and memory implementations. |
| Migrations | `core/migrations.js` | v0.7.0 keys → current document; idempotent, field-preserving. |
| Store | `core/store.js` | Single document, clone → validate → persist → swap. Revision guard, rollback, `reload()`. |
| Domain | `core/service.js` | Every business rule and authorization check. UI never mutates state. |
| Grading | `core/grading.js` | Deterministic auto-grading, manual scoring, summaries. Pure functions. |
| Backup | `core/backup.js` | Export, full validation, merge/replace, legacy import, sanitizing. |
| CMQ | `core/cmq.js`, `core/cmq-prompt.js` | ZIP reader, CMQ 1.0 validator, confidence/provenance, review-state derivation, standardized prompt. Pure: no DOM, no storage. |
| Import | `core/import-service.js` | Import batches (the review workspace), editing, approval, commit into the question bank. |
| Auth | `core/auth.js` | Replaceable session module (see §5). |
| Shell | `ui/shell.js` | Hash router, sidebar, drawer, bottom bar, notices. |
| Views | `ui/teacher-*.js`, `ui/student.js` | Screen rendering; call `CM.Service` / `CM.ImportService` only. |
| DOM kit | `ui/dom.js` | `h()`, icons, modal, table, form fields, CSV download. Never `innerHTML` for user data. |
| Date picker | `ui/datepicker.js` | Jalali calendar popover with Persian month/weekday names, time selects, today/selected markers and a mobile bottom sheet. Emits ISO instants or date-only keys. |

## 2. Data document

One versioned JSON document in `localStorage` (`cmec_state_v1`), top-level
`schemaVersion` (currently `1.1.0`; the app version is `1.2.0`), monotonic `revision`, `updatedAt`.

Collections: `workspaces`, `classes`, `students`, `questions`, `exams`, `assignments`,
`attempts`, `submissions`, `games`, `imports`. Every record carries `id` and `workspaceId`;
`imports` holds CMQ review batches and is additive in schema `1.1.0`.

## Dates and timezone policy

- Timestamps (`startsAt`, `dueAt`, `submittedAt`, `expiresAt`, `createdAt`, …) are stored
  as ISO-8601 UTC instants and are never rewritten. They are rendered in the viewer's
  local timezone, so an instant never shifts to another day.
- Date-only values (the report `from`/`to` filters) are stored as `YYYY-MM-DD` local
  calendar days and never pass through UTC.
- The Jalali picker converts the chosen Jalali day and time to a local `Date` and stores
  `toISOString()`; availability and deadlines compare against that exact instant.
- Exam scheduling uses the device's local clock consistently: the instant the teacher
  picks is the instant students are compared against.

Invariants:

- `id` is stable and generated (`class_…`, `student_…`, `exam_…`). Names and school codes are
  attributes, never identity.
- Exam questions are **snapshots** (`sourceQuestionId`, `sourceVersion`) with their own ids;
  editing a bank question cannot change a published or completed exam.
- Attempts keep the full question snapshot for grading; students never receive it (§4).
- Submissions are append-only history; deleting a student with history is refused.

## 3. Request/response flow (browser)

```
view → CM.Service.<operation>() → CM.store.update(draft => …) → adapter.write
                                        ↓
                             revision check → validate → persist → swap → notify
```

`CM.store.update` refuses to write when the persisted `revision` differs from the one loaded
in this tab (another tab wrote meanwhile) and raises `CONFLICT`. The UI reloads and the user
repeats the action; no silent overwrite is possible.

## 4. Projections (the security boundary that exists today)

| Consumer | Function | Guarantees |
| --- | --- | --- |
| Student, running exam | `safeAttempt()` / `toStudentExam()` | No `correct`, `acceptedAnswers`, `explanation`, no per-question key. |
| Student, submitted paper | `toStudentSubmission()` | Own answers only; `earned`, `isCorrect`, feedback only after release (practice, or graded). No `examSnapshot`. |
| Student, result detail | `getStudentSubmissionDetail()` | Locked until release; then key + explanation for review. |
| Teacher | `getExam`, `getSubmission`, `buildReport` | Full record. Requires `requireTeacher()`. |

`getAttempt`, `submitAttempt`, `saveAttemptAnswer` (expiry path) and `startAttempt`
(auto-submit path) all return the student projection — the earlier leak of the whole
submission (with keys) through `getAttempt` is closed and covered by tests.

## 5. Authentication today (and why it is not one)

The standalone build has no server. `core/auth.js` is an explicit placeholder:

- `isTeacher()` returns `true` — the teacher workspace is open on this device.
- Student sign-in is a classroom convenience: school code + optional PBKDF2-SHA256 PIN,
  session id in `sessionStorage`.
- Neither is a security boundary against a user who owns the browser and its storage.

Everything sensitive is therefore **already routed through one module** (`service.js`) with
`requireTeacher()` / `requireStudent(id)` calls at the entry of each operation, so a backend
can enforce the same checks server-side without touching the views. `docs/SECURITY.md` states
what a production deployment must add.

## 6. Module boundaries for ClassManager Next

The examination domain must stay usable as a module of a larger platform:

- `CM.Service` is the only API surface; it takes ids and plain data, returns plain data.
- No UI module reads storage, and no core module touches the DOM (verified by tests running
  in Node with no DOM).
- Identity, workspace membership and class rosters are **consumed** through documented
  interfaces (`docs/API-CONTRACTS.md`), not re-invented per component.
- Data ownership: identity and membership belong to the platform; exam content, attempts,
  grading and reports belong to this module, keyed by `workspaceId`, `classId`, `studentId`.

## 7. Extension recipes

- **New question type:** add to `QUESTION_TYPES` with `auto: false`, normalization, grading
  branch, builder field set and runner renderer. Never add a type whose grading is undefined.
- **New report:** a function over `buildReport()`; CSV/PDF reuse the same rows.
- **New persistence backend:** implement the adapter interface and pass it to `createStore`;
  the domain does not change. That is the seam the API server will use.
- **Server:** replace `CM.Service` with an HTTP client exposing the same function names and
  result shapes (`docs/API-CONTRACTS.md`), and move grading + projections behind it.

## 8. CMQ import pipeline

```
ZIP upload ─► CM.CMQ.parseZip (central directory, inflate, path hardening)
           ─► CM.CMQ.validateEntries (manifest, schema, questions, assets, limits)
                 ├─ blocking errors ─► report only; nothing is stored
                 └─ valid ─► CM.ImportService.createBatch ─► state.imports (review)
                                ─► review workspace (edit / reorder / delete / add / approve)
                                ─► CM.ImportService.commitApproved
                                      ─► CM.Service.saveQuestion (normal bank validation + versioning)
```

Properties that matter:

- The package can never approve itself: `status` is derived by the validator, `approved` is
  only set by a teacher action, and an `invalid` question cannot be approved at all.
- A batch is workspace-scoped, included in backups, sanitized on restore, and read-only once
  committed (`status: "committed"`); committed questions keep `cmq` metadata (package id,
  question id, page, provenance, confidence).
- Import never publishes an exam. It writes bank questions; exams keep their own snapshots,
  so a later bank edit cannot alter a published exam or an existing attempt.
- Images travel inside the package and are stored as embedded `data:` URLs within a fixed
  budget; the UI never fetches a package path or an external URL.
- All of this runs in the browser and is a quality gate, not a security boundary. The same
  rules must be enforced server-side (`docs/SECURITY_LIMITATIONS_AND_BACKEND_ROADMAP.md`).

## 9. Known architectural limits

- One document per browser profile; no multi-user concurrency beyond the revision guard.
- Grading runs client-side; it is correct but not authoritative against a determined user.
  The server must re-grade from stored answers before results are published.
- `games[]` is metadata only (`status: "metadata_only"`); execution is labelled unavailable.
- Reports are computed on demand over the full submission list; fine at classroom scale,
  indexed/aggregated server-side later.
