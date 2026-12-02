# Changelog

All notable changes to ClassManager Exam Center. Versions follow semantic versioning; the
standalone release is delivered as **1.0.0** with the phase work below included and tested.

## 1.0.0 — 2026-12-02

Stable standalone release.

### Added

- Versioned state document (`cmec_state_v1`, schema `1.0.0`) with workspace scoping on every
  record and preservation of unknown fields.
- Storage adapter layer, atomic store (clone → validate → persist → verify), quota handling,
  corrupt-data preservation and diagnostics.
- Automatic migration of the four v0.7.0 localStorage keys, without deleting or modifying them.
- Classes: CRUD with duplicate-name checks, student counts and deletion guards.
- Students: stable internal ID, school code, multiple class membership, active/inactive
  status, search/filter, CSV import/export, per-student history, optional PBKDF2 PIN.
- Question bank: full filters (subject, grade, chapter, topic, type, difficulty, skill,
  search), duplicate detection, version counter, immutable exam snapshots, add-one/add-many to
  the builder or an existing draft exam.
- Exam builder: metadata (subject, grade, chapter, topic, type, duration, instructions),
  create/edit/duplicate/delete/archive/publish/unpublish, question reordering, per-question
  score, total-score consistency validation, student-safe preview, session draft persistence.
- Persistent assignment system: exam + class, practice/graded, start/deadline window,
  active flag, deadline policy, instructions; edit/activate/deactivate/soft delete;
  participation, completion and pending-grading statistics.
- Student portal: code (+PIN) sign-in, class/assignment-filtered exam list, distinct visual
  design, result history.
- Examination runner: durable attempt with stored snapshot, deadline-derived countdown,
  autosave, resume, question palette, flagging, submit confirmation, duplicate-submission
  protection, timeout auto-submit, deadline “block” policy, result release rules.
- Grading: explicit-rule auto-grading for MCQ/TF/short/fill, configurable normalization,
  atomic manual essay scoring, partial-progress saving, finalize guard, reopen.
- Reports: filters (exam, class, student, subject, date range, grading status), graded-only
  averages, highest/lowest, participation, question-level statistics, CSV export.
- Backup v2: complete JSON, full validation, merge/replace modes, v0.7.0 import, pre-restore
  safety snapshot and undo, rollback on failure.
- Games integration foundation: metadata library only, with execution explicitly labelled
  unavailable.
- 49 automated tests covering migration, assignments, attempts, grading, reports, backup,
  rollback and security boundaries.
- Documentation: audit, architecture, backup/migration compatibility, test report, known
  limitations, user guide, README.
- Build script producing the single-file standalone artifact.

### Changed

- Replaced the ad-hoc localStorage access with a repository/service architecture.
- Replaced decorative dashboard/assignment/game controls with real operations or explicit
  “unavailable” labels.
- Student access is now derived from class membership, active assignments, publication state
  and time windows.
- Submissions carry assignment, attempt, student and class identifiers plus an exam snapshot.

### Fixed

- Exam creation no longer creates a decorative table row.
- Assignments are persisted and enforced instead of being a demo row.
- Manual grading validates all scores before writing; partial mutation is impossible.
- A submitted attempt cannot be edited or submitted twice.
- The runner restores answers and remaining time from storage.
- Student results cannot be read by another student session.
- Backup validation rejects malformed files before any write and can be undone.

### Preserved

- `ClassManager_Exam_Center_v0.7.0.html` is kept unchanged in the repository.
- The v0.7.0 localStorage keys are read, migrated and left intact.

## Phase history (included in 1.0.0)

- **0.8.0** — Persistent assignment system, class-aware student access, assignment statistics.
- **0.9.0** — Classes, students, stable IDs, CSV import/export, student history.
- **0.10.0** — Durable attempt engine, autosave, resume, deadline policies, duplicate protection.
- **0.11.0** — Grading completion, partial scoring, reports, participation, question analytics, CSV.
- **0.12.0** — Backup v2, validation, merge/replace, legacy migration, rollback, undo.
- **0.13.0** — Games integration foundation (metadata only, execution unavailable).
- **0.14.0** — Security/quality pass: safe DOM construction, input limits, authorization checks,
  atomic grading, corrupt-data handling.
- **1.0.0** — Release: standalone artifact, documentation, test report, known limitations.
