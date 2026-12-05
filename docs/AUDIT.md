# Technical audit — ClassManager Exam Center v0.7.0 — historical

> **Historical document.** This audit describes the 0.7.0 baseline the rewrite started from;
> the gaps it lists were addressed in the releases described in `CHANGELOG.md`. It is not a
> report on the current code.

Scope: `ClassManager_Exam_Center_v0.7.0.html` (1,116 lines, ~96 KB, single file, Persian RTL).
This audit was the starting point; the implementation phases that follow it are described
in `CHANGELOG.md`.

## Existing modules

| Area | Reality in 0.7.0 |
| --- | --- |
| Dashboard | Static cards and a decorative “last activity” area; counts partially wired to exams. |
| Exam list | Two sources: a decorative table populated by a modal (`saveExam`) and a real stored-exam table rendered by `renderStoredExams`. |
| Exam builder | Real local engine (`builtQuestions`, `saveBuiltExam`) with five question types, per-question score, preview and draft/published status. No chapter/topic/instructions, no reorder, no duplicate, no archive. |
| Question bank | Real CRUD (`cmec_questions_v1`), type-specific fields, tags, version counter, search + subject/type/difficulty filters, snapshots into the builder. |
| Preview | Student-facing modal with a local result panel. |
| Student runner | Modal runner with countdown, all five types, local submission and auto-grade. |
| Grading | Teacher list + manual essay score, overall feedback, CSV export. |
| Workspace backup | JSON export/import of exams, questions, submissions, settings with a basic validator and best-effort rollback. |
| Assignments | Decorative table only (`saveAssign` prepends a row; nothing stored). |
| Classes / students | No data model at all. Settings contain a single free-text class name. |
| Games | Decorative list; “upload” only echoes the file name. |

## Working functionality

- Question bank CRUD with search/filter and duplicate confirmation.
- Exam builder save/update, question snapshots, per-question score, preview.
- Student submissions persisted in `cmec_submissions_v1` with auto-grading for MCQ,
  true/false and exact short answers.
- Manual essay scoring and CSV export.
- Backup/restore of the four legacy keys, including a confirmation before overwrite.

## Incomplete, fake or broken functionality

1. **Fake exam creation** — `saveExam()` appends a `<tr>` to a decorative table and shows
   “added to demo list”; nothing is stored. Its “edit” button says “available in the next version”.
2. **Fake assignments** — `saveAssign()` prepends a hard-coded row (“ششم ب”, “بدون مهلت”,
   “فعال”); no persistence, no class link, no access control.
3. **Fake games** — `saveGame()` appends a decorative activity row; `addGame()` only reports
   the selected file name. No upload or execution.
4. **No class or student management** — the student portal identifies a student by a free-text
   display name; there is no roster, stable ID or class membership.
5. **Student portal ignores authorization** — every `status === 'published'` exam is shown to
   anyone, regardless of class, assignment, start date or deadline.
6. **No assignment link on submissions** — `examId` only; historical submissions cannot be
   attributed to a class assignment.
7. **Timer and attempt are not durable** — the countdown lives in a JS variable; refresh
   destroys the attempt and answers. A submitted exam can be started again for a “graded” exam.
8. **Duplicate submissions** — nothing prevents a second submit; `studentRunSubmitting` is
   only an in-memory flag.
9. **Grading save bug** — `saveManualGrades()` uses `return` inside `forEach`, so an invalid
   score aborts that callback but later answers are still processed and the submission is
   persisted; partial mutation is possible.
10. **Preview can leak the key in the builder** — the answer key is visible in the builder
    question list (teacher-only) but the “student preview” shares the same data shape; there
    is no explicit student projection.
11. **`innerHTML` with interpolated markup** — table rows and activity rows are built with
    template strings; user-controlled titles are inserted with `textContent` afterwards in
    most places, but the pattern is fragile and easy to regress.
12. **Weak backup validation** — checks top-level shape only; no duplicate-id check, no
    referential integrity, no size limits, no schema version, no merge mode, no undo.
13. **No migration path** — if the key layout changes, old data is silently ignored.
14. **Student identity by display name** — two students with the same name share results.
15. **No reports/analytics beyond a flat list** — no participation, per-question performance,
    class/subject/date filters, or grading-status breakdown.

## Data structures (v0.7.0)

```text
cmec_exams_v1:        [{ id, title, subject, grade, kind, duration, description, status,
                         questions: [{ id, type, text, points, difficulty, options?, correct?,
                                       accepted?, bankQuestionId?, bankVersion? }], updatedAt }]
cmec_questions_v1:    [{ id, text, subject, grade, type, difficulty, chapter, topic, skill,
                         tags[], explanation, version, createdAt, updatedAt,
                         options?, correct?, accepted? }]
cmec_submissions_v1:  [{ id, examId, examTitle, studentName, startedAt, submittedAt,
                         answers: [{ questionId, questionText, type, answer, isCorrect,
                                     points, earned, teacherScore }],
                         earned, total, autoCount, manualCount, correctCount,
                         manualPending, status, feedback?, gradedAt? }]
cmec_workspace_settings_v1: { name, className, teacher, language }
backup:               { format: "cmec-backup-v1", app, version, exportedAt,
                        data: { exams, questions, submissions, settings } }
```

## Storage architecture

Four independent `localStorage` keys, read/written ad hoc from UI functions. There is no
repository layer, no schema version, no atomic multi-key write, no quota handling beyond a
toast, and no recovery for malformed JSON (a parse error returns `[]`, which the next save
would overwrite).

## Security limitations

- DOM-based XSS risk from `innerHTML` template strings.
- No authentication or authorization; the student portal is open to any published exam.
- Scores, timestamps and answers are entirely client-side and can be edited in devtools.
- No size limits on imported JSON (only a 15 MB check in one path).
- Student names are the only identity; cross-student result leakage is possible.
- No CSRF/iframe concerns because there is no server, but imported content is not sanitized.

## Recommended development order (executed)

1. Stabilize and audit (this document), preserve the four legacy keys.
2. Persistent assignment system + class-aware student access.
3. Classes and students with stable IDs and multi-workspace-ready records.
4. Durable attempt engine: autosave, resume, deadline, duplicate-submit protection.
5. Grading and reports completion, partial scoring, question analytics.
6. Backup v2 with validation, migration, merge/replace and rollback.
7. Games integration foundation (metadata only, execution explicitly unavailable).
8. UI/UX and accessibility refinement for teacher and student surfaces.
9. Security/quality audit and automated tests.
10. Release: standalone artifact, docs, changelog, test report, known limitations.

## Compatibility promise

All four v0.7.0 keys are read on first load, migrated into a versioned state document
(`cmec_state_v1`), and left untouched. Unknown fields on exams, questions, submissions and
settings are preserved. v0.7.0 backup files remain importable. See
`docs/BACKUP-COMPATIBILITY.md`.
