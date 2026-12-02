# PDF → Exam: the two ingestion workflows

Exam Center accepts questions from AI extraction only through a **CMQ package** and a
**teacher-approved review**. Both future and current methods share one validation and
import pipeline; there is no second, weaker path.

Status:

| Method | Status |
| --- | --- |
| 1. Manual AI extraction → CMQ ZIP → review | **Implemented and verified** |
| 2. Direct PDF upload with server-side AI extraction | **Not implemented** (architecture prepared only) |

## Method 1 — manual extraction (works today)

1. **Copy the prompt.** Open «ورود از CMQ» in Exam Center and press «کپی پرامپت» (or
   «دانلود پرامپت»). The prompt is also in `src/core/cmq-prompt.js` and is versioned
   (`1.0.0`). It is model-independent: ChatGPT, Claude, Gemini or any capable assistant.
2. **Attach the PDF** to that conversation and send the prompt.
3. **Receive `exam-import.cmq.zip`** with `manifest.json`, `questions.json` and `assets/`.
   The prompt forbids executable content and external URLs for essential content.
4. **Upload the ZIP** in «ورود از CMQ». The package is read locally: ZIP structure,
   manifest, schema version, every question, every referenced asset, duplicate ids,
   unsupported types, answer structure, scores, and archive hardening (traversal,
   absolute paths, executables, size/ratio limits).
5. **Read the report.** Blocking errors mean nothing was stored. Warnings and per-question
   issues are listed; a valid package becomes a review batch immediately.
6. **Review each question** in the workspace: original page number, embedded image or
   diagram, confidence per field, answer provenance, warnings, and a status label
   (استخراج مطمئن / نیازمند بازبینی / ناقص یا نامعتبر). On wide screens the editor and the
   source panel sit side by side; on phones the card stacks.
7. **Edit what is wrong** — text, type, options, correct answer, score, subject, topic,
   difficulty, explanation. Reorder, delete, or add a question manually. Every edit marks
   the answer as `teacher_confirmed` and clears approval.
8. **Approve** questions individually, or use «تأیید همه سؤال‌های مطمئن» for the ones the
   validator marked clean.
9. **Transfer approved questions to the bank** («انتقال تأییدشده‌ها به بانک سؤال»).
   Only approved, non-invalid questions are copied, through the normal bank service, with
   CMQ metadata (`packageId`, `questionId`, page, provenance, confidence) attached.
10. **Build exams** from the bank as usual. Exam questions are snapshots: later bank edits
    never change a published exam or an existing attempt.

Nothing is published automatically. A batch stays «در حال بازبینی» until the teacher acts;
a committed batch becomes read-only and remains as the import record.

### Edge cases the prompt and validator handle

| Situation | Behaviour |
| --- | --- |
| Scanned PDF / unreadable text | The model must not guess; it returns the text it can read plus a warning, or leaves the question out and explains in `notes`. Exam Center shows the warning and the question needs review. |
| Uncertain OCR | Low confidence per field; the question lands in «نیازمند بازبینی». |
| Incomplete text | `[…]` marker plus warning; teacher completes it. |
| Ambiguous math notation | LaTeX in `formulas` plus warning; formulas are preserved as text. |
| Question spans pages | Full text in one question, `page` = first page, warning names the last page. |
| Diagram required | Image extracted into `assets/` and referenced; if extraction fails, a warning is recorded and the teacher attaches it manually. |
| Answer key absent | `answer.value = null`, `provenance = "unknown"`, warning; the question cannot be approved until the teacher sets the answer. |
| Unknown / future question type | Accepted by the validator, imported as review-only, never silently dropped. |
| Oversized image (> 200 KB) | Validated and listed, but not persisted in browser storage; the review card warns and the image must be attached in the bank editor. This is a localStorage limitation, not a format rule. |

### Troubleshooting

| Report code | What to do |
| --- | --- |
| `FORMAT_UNKNOWN` | The AI produced a different format; re-run with the official prompt. |
| `SCHEMA_UNSUPPORTED` | Package major version is not 1.x. |
| `MANIFEST_MISSING` / `QUESTIONS_MISSING` | The ZIP lacks the required files (wrong file uploaded?). |
| `PATH_TRAVERSAL` / `ABSOLUTE_PATH` / `EXECUTABLE_CONTENT` | The package contains unsafe entries; regenerate it — never "fix" it by hand. |
| `DUPLICATE_QUESTION_ID` | Ask for unique ids; the package is rejected as a whole. |
| `ASSET_MISSING` | The question references a file that is not in the ZIP; the question is invalid until the asset is provided or removed. |
| `ZIP_BOMB_SUSPECT` / `ENTRY_TOO_LARGE` | Suspicious archive; do not proceed. |

## Method 2 — direct PDF upload (future, not implemented)

Planned flow, deliberately **not** faked in this release:

```
PDF upload ──► API (auth, role, workspace, size limits)
           ──► job queue ──► PDF text/image extraction service
           ──► AI provider adapter (server-side key, no DB access)
           ──► CMQ package builder (same schema, same validator)
           ──► review workspace (identical UI and approval rules)
```

Architectural requirements already reflected in this codebase:

- One pipeline: a server-side implementation calls the same CMQ validation rules and the
  same review/approval model; no second import path with weaker checks.
- Provider abstraction: the package carries `extraction.provider` / `model`, and nothing in
  the schema or UI depends on one vendor.
- Keys stay server-side; the browser never holds an AI credential and the provider never
  gets database access.
- No auto-publish: extraction produces drafts only, exactly like method 1.

Until that backend exists, uploading a PDF does nothing: there is no button that pretends
to extract questions, and no placeholder that claims success.

## Future capabilities (documented, not implemented)

Multiple providers in parallel, Word document extraction, duplicate detection against the
bank, suggested scoring, difficulty and topic classification, similar-question generation
with teacher approval, and automatic exam assembly from teacher-defined criteria. None of
these are present in this release.
