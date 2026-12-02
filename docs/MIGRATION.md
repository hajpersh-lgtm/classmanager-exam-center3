# Data migration — v0.7.0 → 1.x → database

Three migrations exist, in order of maturity:

1. **v0.7.0 → 1.x (implemented, automatic, tested).** Legacy `localStorage` keys are read,
   converted and written into the versioned document.
2. **Backup import (implemented, tested).** A `cmec-backup-v1` (0.7.0) or `cmec-backup`
   (1.x) file is validated completely and merged or replaced.
3. **Document → PostgreSQL (designed, not implemented).** The target schema and procedure
   are below; the code that will perform it is the backend, not this build.

## 1. Automatic upgrade on first load

`core/migrations.js` detects `cmec_exams_v1`, `cmec_questions_v1`, `cmec_submissions_v1` and
the settings key, then:

- derives classes/students from the free-text class names and submission names of 0.7.0,
  keeping the original text as an attribute and assigning a stable id;
- snapshots questions into exams (`sourceQuestionId`, `sourceVersion`);
- links each submission to a derived student and assignment when possible;
- preserves every unknown field (`mergeKeepUnknown`) at state, workspace, class, student,
  question, exam and submission level;
- leaves the legacy keys untouched, so a downgrade is still possible;
- is idempotent: a second run changes nothing.

Corrupt legacy data is **never** migrated silently: the app starts empty, reports which keys
failed, and asks the user to import a healthy backup.

## 2. Backup compatibility

| Format | Source | Handling |
| --- | --- | --- |
| `cmec-backup-v1` | 0.7.0 | Migrated during validation; warnings returned. |
| `cmec-backup` (1.x) | this app | Validated, sanitized, merged or replaced. |
| Unknown `format` | anything else | Rejected before any write. |

Guarantees: complete validation before writing, duplicate-id rejection, reference warnings,
size limits, pre-restore snapshot + undo for replace, and no overwrite of existing records in
merge mode (conflicts are counted and reported).

## 3. Target schema (PostgreSQL)

```
workspaces(id pk, name, school_name, teacher_name, academic_year, settings jsonb, created_at, updated_at)
users(id pk, email, password_hash, role, created_at, …)          -- platform-owned
memberships(workspace_id fk, user_id fk, role, pk(workspace_id, user_id))
classes(id pk, workspace_id fk, name, grade, subject, note, created_at, updated_at)
students(id pk, workspace_id fk, first_name, last_name, full_name, student_code, status,
         pin_hash, pin_salt, created_at, updated_at)             -- unique(workspace_id, student_code)
enrollments(student_id fk, class_id fk, pk(student_id, class_id))
subjects(id pk, workspace_id fk, name)
questions(id pk, workspace_id fk, subject, grade, chapter, topic, skill, difficulty, type,
          text, options jsonb, correct, accepted_answers jsonb, explanation, tags text[],
          version, created_at, updated_at)
question_versions(id pk, question_id fk, version, payload jsonb, created_at)
exams(id pk, workspace_id fk, title, subject, grade, type, duration, instructions,
      total_score, status, published_at, archived_at, created_at, updated_at)
exam_questions(id pk, exam_id fk, source_question_id, source_version, type, text, options jsonb,
               correct, accepted_answers jsonb, explanation, points, position)
assignments(id pk, workspace_id fk, exam_id fk, class_id fk, type, starts_at, due_at,
            deadline_policy, active, deleted, instructions, created_at, updated_at)
attempts(id pk, workspace_id fk, assignment_id fk, exam_id fk, class_id fk, student_id fk,
         status, started_at, expires_at, last_saved_at, submitted_at, submission_id,
         exam_snapshot jsonb, revision int)
attempt_answers(attempt_id fk, question_id, value jsonb, updated_at, pk(attempt_id, question_id))
submissions(id pk, workspace_id fk, assignment_id fk, attempt_id fk, exam_id fk, student_id fk,
            class_id fk, exam_snapshot jsonb, earned numeric, total numeric, status,
            manual_pending bool, feedback, submitted_at, graded_at, revision int)
grading_records(id pk, submission_id fk, question_id, score numeric, feedback, graded_by fk,
                graded_at, previous_score numeric)
audit_logs(id pk, workspace_id fk, actor_id fk, action, entity, entity_id, payload jsonb, created_at)
attachments(id pk, workspace_id fk, question_id fk, storage_key, mime, bytes, created_at)
```

Indexes: `students(workspace_id, student_code)`, `exams(workspace_id, status)`,
`assignments(workspace_id, exam_id)`, `submissions(workspace_id, exam_id, student_id)`,
`attempts(student_id, status)`, `audit_logs(workspace_id, created_at)`.

Rules: every table carries `workspace_id`; row-level security keyed on the caller's
memberships; `exam_questions` is immutable once the exam leaves `draft`; submissions and
grading records are append-only (regrades insert a new `grading_records` row).

## 4. Document → database procedure

1. Export from the app (`تنظیمات و پشتیبان → دریافت فایل پشتیبان`). Keep the file.
2. Validate with `POST /backup/validate`; resolve every error, review warnings.
3. Import inside one transaction:
   workspace → subjects → classes → students → enrollments → questions (+versions) →
   exams (+exam_questions) → assignments → attempts → submissions → grading_records.
4. **Id preservation:** existing ids are inserted verbatim (`id` is text/uuid), so backup
   files, links and reports stay valid. Only collisions with an existing row are reported.
5. Recompute `total_score`, `earned` and status server-side; never trust the file's numbers.
6. Verify counts against `payload.counts`; a mismatch aborts the transaction.
7. Record the migration in `audit_logs` and store `meta.schemaVersion`/`importedAt`.
8. Keep the uploaded JSON in cold storage for 30 days; it is the rollback.

Rollback: the transaction either commits completely or not at all; for a committed import the
pre-import snapshot (stored by step 8) is re-imported with the same procedure.

## 5. What is not migrated

- `games[]` metadata only (`status: "metadata_only"`); execution data does not exist.
- Corrupt legacy keys (never migrated, only reported).
- Browser-only preferences (sidebar collapse) — they live in `localStorage`, not the document.
