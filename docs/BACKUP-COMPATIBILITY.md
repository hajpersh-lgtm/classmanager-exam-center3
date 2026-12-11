# Backup and migration compatibility

## Server workspace backup (`cmec-server-backup`)

The teacher-facing **دریافت پشتیبان JSON / بازیابی از فایل** buttons use the server
endpoints `GET /workspaces/:id/export` and `POST /workspaces/:id/import`.

Version 2 (current) contains the workspace profile, classes, questions, exams, assignments,
attempts, games, answers, grading records, published results, and:

- `students` — every person in the workspace, whether their legacy `students.workspace_id`
  points here or they belong here only through `student_enrollments`;
- `enrollments` — the `student_enrollments` rows of this workspace with their status
  (`active`, `pending`, `rejected`, `removed`), class and local code.

Version 1 files (no `enrollments`) still import; they simply restore no memberships.

### Identity data never travels in a backup

- `nationalCodeEnc` and `nationalCodeHmac` are never exported. The HMAC is keyed to the
  environment and the ciphertext is only readable with the same encryption key, so neither is
  meaningful on another installation — and neither is needed to restore a workspace.
- The raw national code and the encryption key are never written to a backup or a log.
- Only `nationalCodeLast4` (the masked digits) is exported, so restored lists render the same.
- Import rebuilds student rows from a whitelist and always writes both secret columns as
  `NULL`, so an old backup that still contains them cannot reintroduce them.
- `student_credentials` (password hashes) are never exported.

### Restore semantics

- Rows are matched by their server UUID; an existing global student is never duplicated or
  overwritten — only the membership is added.
- Memberships are always written for the target workspace, so another workspace's memberships
  and data are never modified or removed.
- An enrollment whose exported UUID already exists (restoring into another workspace of the
  same installation) is inserted with a fresh id instead of being dropped.
- Import is idempotent (a second run adds no rows) and runs in a single transaction: a failure
  leaves nothing behind.
- Import requires manager access to the target workspace; export requires membership.
- `answers` — the student answer sheet — is restored with its attempt and question: a row is
  accepted only for an attempt that belongs to this workspace (or arrived in the same file) and
  a question that is in the workspace bank or in that attempt's snapshot. A row naming another
  workspace's attempt is skipped and counted in `rejected`, so a crafted file cannot leak data
  between workspaces.
- One answer per (attempt, question) is enforced by the sheet's own unique constraint, so a
  duplicate in the file is skipped and a re-import never duplicates a row.
- An answer already on the server is never overwritten: a merge restore keeps the local sheet.
- A backup made before the answer sheet was restored (no `answers` key) still imports; it simply
  restores no answers and never deletes an existing one.
- The supported restore target is a fresh installation or the same workspace. Importing into a
  different existing workspace reuses rows by id, so class/exam references keep pointing at
  the rows that already exist.

## Offline format (1.0.0)

## Current format

```json
{
  "format": "cmec-backup",
  "schemaVersion": "1.0.0",
  "app": "ClassManager Exam Center",
  "appVersion": "1.0.0",
  "exportedAt": "2026-12-02T05:00:00.000Z",
  "counts": { "classes": 2, "students": 30, "questions": 40, "exams": 6,
              "assignments": 4, "attempts": 2, "submissions": 12, "games": 0 },
  "data": { "...full state document..." }
}
```

The backup includes the workspace, subjects and grading settings, classes, students, question
bank, exams (with question snapshots), assignments, in-progress attempts, submissions,
manual grades and feedback, game metadata, and application metadata.

## Accepted input formats

| `format` | Origin | Handling |
| --- | --- | --- |
| `cmec-backup` | 1.0.0 | Validated and imported directly. |
| `cmec-backup-v2` | reserved | Validated like the current format; unknown fields preserved. |
| `cmec-backup-v1` | 0.7.0 | `data.exams/questions/submissions/settings` migrated through the v0.7.0 pipeline. |

A v0.7.0 backup file has this shape:

```json
{ "format": "cmec-backup-v1", "version": "0.7.0",
  "data": { "exams": [], "questions": [], "submissions": [], "settings": {} } }
```

## v0.7.0 localStorage migration

On first load, if `cmec_state_v1` does not exist, the app reads:

- `cmec_exams_v1`
- `cmec_questions_v1`
- `cmec_submissions_v1`
- `cmec_workspace_settings_v1`

and builds a 1.0.0 state:

- Workspace name/teacher come from the legacy settings; the raw settings object is preserved
  as `workspace.legacySettings`.
- The legacy `className` becomes a class. If it is empty, a “کلاس من” class is created.
- Legacy subjects are added to the workspace subject list.
- Exams keep their IDs, titles, questions, status and all unknown fields. `kind` is mapped to
  a 1.0 `type` (`تمرینی→practice`, `نمرهدار→graded`, `زماندار→timed`, `تشخیصی→diagnostic`).
  The total score is computed from the question points.
- Bank questions keep their IDs, versions, timestamps and unknown fields.
- Because 0.7.0 had no roster, a student record is derived for each distinct submission name
  (stable internal ID, generated school code, membership in the migrated class).
- Submissions keep their IDs, answers, scores, status, feedback and unknown fields. They are
  linked to the derived student and to the matching exam, with `assignmentId: null` because
  0.7.0 had no assignments. A full `examSnapshot` is attached so review and grading keep
  working even if the exam is later deleted.
- No attempt is invented for legacy submissions (they are already submitted).

**The four legacy keys are never modified or deleted.** Migration is idempotent: once
`cmec_state_v1` exists, later loads read it and do not re-import.

If a legacy key is malformed JSON, automatic migration is refused for safety, the corrupt
key is left in place, the app starts with a clear error notice, and a healthy backup can be
imported instead.

## Validation before restore

Nothing is written until the whole payload has been checked:

- recognized `format` and object `data`;
- required arrays and record types;
- per-collection record limits (`50,000`);
- duplicate IDs rejected;
- every string sanitized and length-capped;
- referential warnings for missing classes/exams/students (history is preserved rather than
  rejected);
- published exams without questions are reported as warnings.

## Restore modes

- **Merge (default):** adds records whose IDs are not present, remaps them to the active
  workspace, and never overwrites an existing record. Conflicts are counted as skipped.
- **Replace:** requires an explicit checkbox plus a confirmation dialog. A safety snapshot of
  the current state is written to `cmec_state_prerestore_v1` before the replace. If the write
  fails, the current state is untouched and the safety snapshot remains.

The Settings screen shows the safety snapshot and offers **undo last restore**.

## Unknown and future fields

- Migration copies each raw record and overlays normalized known fields, so unknown fields
  survive.
- The state loader starts from the stored document and fills only missing defaults, so
  top-level, workspace and record-level fields from a newer minor release are preserved.
- Backup validation uses the same approach; it does not rebuild records from a whitelist.

## Rollback

- Every state mutation is clone → validate → persist → verify. A failed write leaves both
  memory and the stored document unchanged.
- A failed replace leaves the pre-restore safety snapshot available.
- Deleting a class/student/exam is blocked when it would destroy history; exams with
  submissions are archived instead; assignments are soft-deleted so submissions remain.

## Manual verification checklist

1. Export a backup from 1.0.0; import it in merge mode into an empty workspace → counts match.
2. Import the same file again → no duplicates, conflicts reported as skipped.
3. Import with replace → old data replaced; “undo last restore” brings it back.
4. Import a v0.7.0 backup → exams, questions, submissions and settings appear; unknown fields
   are still present in the stored JSON.
5. Corrupt a legacy key → app reports it, does not overwrite it.
