# Architecture — ClassManager Exam Center 1.0.0

## Principles

1. **Standalone first.** The product must work by opening one HTML file, with no server,
   no account and no external service.
2. **No unnecessary technology.** Plain HTML/CSS/JavaScript, classic scripts and a global
   `CM` namespace. No framework, no bundler, no transpiler, no runtime dependency.
3. **Business rules outside the DOM.** All validation, authorization, grading, reporting and
   backup logic lives in `src/core/`, which is also loaded by the Node test suite.
4. **One source of truth.** A single versioned state document, mutated only through the store
   and the service layer.
5. **Backward compatibility.** v0.7.0 data and backups are migrated, never discarded.

## Module map

```
src/core/util.js        pure helpers: ids, dates, Persian normalization, CSV, errors
src/core/schema.js      schema version, defaults, limits, entity normalization/validation
src/core/storage.js     storage adapter interface + localStorage and memory implementations
src/core/migrations.js  v0.7.0 → 1.0.0 migration, shape upgrades, unknown-field preservation
src/core/store.js       atomic clone→validate→persist→verify store, rollback, diagnostics
src/core/grading.js     answer grading, result summary, atomic manual-score application
src/core/backup.js      backup payload, full validation, merge, sanitization
src/core/auth.js        replaceable auth boundary, PBKDF2-SHA256 PIN hashing
src/core/service.js     all business operations, authorization checks, reports, backup flow
src/ui/dom.js           safe DOM builder, SVG icon set, modals, toasts, tables, fields
src/ui/shell.js         hash router, teacher shell, mobile navigation, notices
src/ui/teacher-*.js     dashboard, classes/students, exams/builder/bank, assignments,
                        reports/grading, settings/backup/games
src/ui/student.js       student portal, runner, result screens
src/ui/app.js           boot: auth, storage adapter, store, router
```

Script order is explicit in `index.html`; `build.mjs` inlines the same files in that order
into the standalone artifact. There is no hidden dependency graph.

## State document

Stored at `localStorage["cmec_state_v1"]`:

```js
{
  schemaVersion: "1.0.0",
  appVersion: "1.0.0",
  revision: 12,
  createdAt, updatedAt,
  activeWorkspaceId: "ws_default",
  workspaces: [{
    id, name, schoolName, teacherName, academicYear, language,
    grades: [...], subjects: [{ id, name }],
    settings: { grading: { whitespace, persian, caseInsensitive, digits, punctuation, diacritics } },
    legacySettings, createdAt, updatedAt
  }],
  classes:     [{ id, workspaceId, name, grade, subject, academicYear, note, createdAt, updatedAt }],
  students:    [{ id, workspaceId, studentCode, firstName, lastName, fullName, classIds[],
                  status, pinHash, pinSalt, createdAt, updatedAt }],
  questions:   [{ id, workspaceId, text, type, subject, grade, chapter, topic, skill,
                  difficulty, tags[], options[], correct, accepted, acceptedAnswers[],
                  explanation, mediaUrl, version, createdAt, updatedAt }],
  exams:       [{ id, workspaceId, title, subject, grade, chapter, topic, type, instructions,
                  duration, status, totalScore, questions: [snapshot], publishedAt,
                  archivedAt, createdAt, updatedAt }],
  assignments: [{ id, workspaceId, examId, classId, type, startsAt, dueAt, active,
                  instructions, deadlinePolicy, deleted, createdAt, updatedAt }],
  attempts:    [{ id, workspaceId, assignmentId, examId, classId, studentId, startedAt,
                  expiresAt, durationMinutes, status, answers{}, lastSavedAt, submittedAt,
                  submissionId, autoSubmitted, examSnapshot }],
  submissions: [{ id, workspaceId, assignmentId, attemptId, examId, studentId, studentName,
                  classId, examTitle, examSnapshot, answers[], earned, total, correctCount,
                  incorrectCount, unansweredCount, autoCount, manualCount, manualPending,
                  status, feedback, startedAt, submittedAt, gradedAt, autoSubmitted }],
  games:       [{ id, workspaceId, title, subject, grade, description, status }],
  meta:        { migratedFrom, legacyKeys, lastBackupAt, lastImportAt, lastImportMode }
}
```

Every record carries `workspaceId`; repositories filter by the active workspace. The first
release exposes one workspace, but the model already supports several.

### Question snapshots

Adding a bank question to an exam creates an examination-specific snapshot with its own `id`,
`sourceQuestionId`, `sourceVersion` and a deep copy of the content. Editing or deleting the
bank question never changes an existing or published exam, and editing an exam never changes
the bank.

### Attempt snapshot and answer-key boundary

The stored attempt keeps a full question snapshot (needed to grade a stable exam even if the
teacher edits the exam mid-attempt). Anything returned to the student surface is projected
through `toStudentExam()` / `safeAttempt()`, which remove `correct`, `acceptedAnswers` and
`explanation`. Submissions keep the full snapshot so historical review and grading remain
possible; the student result API reveals the key only after the result is released.

## Store and persistence

`createStore(adapter)` exposes `getState`, `update(mutator)`, `replace(state)`, `subscribe`,
`exportRaw` and diagnostics.

`update()`:

1. clones the current state,
2. applies the mutator to the clone,
3. optionally validates the whole draft,
4. increments `revision`, persists and verifies the readback,
5. swaps the clone into memory and notifies listeners.

If persistence fails (quota, blocked storage, failed verification), the in-memory state is
untouched and an `AppError` with a Persian message is thrown. The store also attempts to
restore the previous raw value. On boot, a corrupt state document is copied to
`cmec_state_v1__corrupt_<timestamp>` and reported, never silently overwritten.

The adapter interface (`read/write/remove/keys`) isolates `localStorage`. A future backend
can implement the same interface, or replace the service repository functions, without
touching the UI.

## Service layer and authorization

`CM.Service` is the only mutation surface. Teacher operations call
`CM.Auth.requireTeacher()`; student operations call `requireStudent(studentId)`, which checks
the signed-in student session. This is defense in depth: hiding a button is not the control.

In the standalone release teacher mode is open (there is no server to authenticate against).
Student sign-in by school code + optional PIN prevents accidental cross-student access on a
shared classroom browser, but it is explicitly a classroom convenience, not production
authentication.

## Assignment and attempt lifecycle

```
create assignment (published exam + class + window + policy)
        │
studentAssignments()  ── filters active + own class + published exam + time window
        │
startAttempt()  ── returns existing in-progress attempt (resume) or creates one:
        │           expiresAt = min(now + duration, dueAt)
        │           graded: one attempt only; practice: retry after submission
        ├── saveAttemptAnswer()  ── validates type, autosaves, auto-submits on expiry
        ├── submitAttempt()      ── idempotent; duplicate returns the existing submission
        └── syncExpiredAttempts()── on portal load, closes attempts past their deadline
                                    (auto-submit, or expire with policy "block")
```

Submission creation and attempt closure happen in the same store transaction, so a duplicate
click cannot create two submissions. `submitAttempt` on an already submitted attempt returns
the existing submission (`duplicate: true`).

## Grading pipeline

`gradeAttemptQuestions()` maps each question + answer through `gradeAnswer()`:

- MCQ: index equality.
- True/false: boolean equality.
- Short/fill: normalized equality against explicit accepted answers; no accepted answer means
  manual, never a guessed mark.
- Essay: manual.

`summarizeAnswers()` computes earned, total, percentage, correct/incorrect/unanswered,
auto/manual counts and `pendingManual`. A submission is `graded` only when no manual score is
missing. `applyManualScores()` validates every provided score against 0..points on a copy
before any change; the store transaction then persists all scores or none.

## Reports

`buildReport(filters)` filters submissions by exam, class, student, subject, date range and
grading status. Averages, highest and lowest use only fully graded submissions; when none
exist they are `null` and the UI shows “—”. Participation is eligible students (classes with
assignments for the exam) versus distinct submitters. Question statistics aggregate answers
from the filtered submissions. CSV is generated from the same rows.

## Backup and restore

Export: full state + `format`, `schemaVersion`, `appVersion`, `exportedAt`, counts.

Validation: format recognition (`cmec-backup`, `cmec-backup-v2`, `cmec-backup-v1`), required
arrays, record limits, duplicate IDs, referential warnings (dangling class/exam/student),
string sanitization. Nothing is written during validation.

Merge: adds records whose IDs do not exist, remaps them to the active workspace, never
overwrites, and reports added/skipped counts.

Replace: requires explicit confirmation, writes a safety snapshot to
`cmec_state_prerestore_v1`, then replaces the state. A failed write leaves the current state
untouched; the safety snapshot can be restored from the UI.

## Security model

- All dynamic text uses `textContent` through the `h()` helper; the only static SVG markup is
  parsed by `DOMParser` from developer-authored strings.
- Inputs are normalized and length-capped (`safeText`, `LIMITS`); numeric scores are validated.
- Imported backups are fully validated and sanitized before storage.
- Storage errors are surfaced, never swallowed; corrupt data is preserved.
- PINs are hashed with PBKDF2-SHA256 (120k iterations, random salt) via WebCrypto. Plain PINs
  are never stored.
- No `eval`, `new Function`, dynamic script injection or remote code.

**Boundary:** the standalone app cannot protect data from someone with access to the browser,
cannot prevent devtools manipulation of scores/timestamps, and cannot provide multi-user
authorization. A production deployment must re-grade and re-authorize on the server.

## Extension points

- **New question type:** add a label/auto flag in `QUESTION_TYPES`, a normalization branch in
  `normalizeQuestionDraft`, a grading branch in `gradeAnswer`, and a renderer branch in the
  builder and runner. No engine rewrite.
- **New report/export:** add a function in `service.js` over `buildReport`; CSV already
  exists, PDF/Excel can consume the same rows.
- **Multi-workspace UI:** the state already scopes every record; add a workspace switcher and
  filter by `activeWorkspaceId`.
- **Games:** `games[]` stores metadata with `status: "metadata_only"`. Execution requires a
  sandboxed iframe, a validated `postMessage` contract with origin checks, and server-side
  identity/score validation; the UI labels execution unavailable until then.

## Future backend mapping

| Standalone | Future target |
| --- | --- |
| `LocalStorageAdapter` | PostgreSQL/Neon through an API |
| `CM.Service` in the browser | the same operations in Cloudflare Workers |
| Session flag / student code | replaceable auth (teacher/student accounts) |
| `examSnapshot` in JSON | normalized tables with tenant `workspace_id` + RLS |
| Media URL field | Cloudflare R2 object storage |
| Client grading | server-side re-grading as the authoritative result |

The domain functions are free of DOM and storage assumptions, so they can be moved behind an
API with minimal changes.
