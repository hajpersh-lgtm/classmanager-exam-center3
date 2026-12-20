# CMQ — ClassManager Question Format

Status of this document: describes **CMQ 1.0.0 as implemented** in this repository
(`src/core/cmq.js`, `src/core/cmq-prompt.js`, `src/core/import-service.js`,
`src/ui/server-teacher.js`). CMQ is the provider-independent interchange format between an
AI extraction system and Exam Center. Nothing in the format depends on ChatGPT or on any
other vendor.

`schemaVersion` stays `1.0.0`: every field added since the first release is additive, and an
older consumer keeps it. The **prompt** has its own version (`CM.CMQ_PROMPT.version`, currently
`1.4.1`) because it is the teacher-facing instruction, not the data contract.

## 1. Design rules

- A package is a ZIP file; suggested name `exam-import.cmq.zip`.
- Required content: `manifest.json`, `questions.json`, optional `assets/` folder.
- All asset paths are relative to the package root and never leave it.
- The format is versioned. `schemaVersion` is `MAJOR.MINOR.PATCH`; a consumer accepts
  the same `MAJOR` and must not guess fields it does not know (unknown fields are kept).
- New question types are added by name; an unknown type never breaks a package — the
  affected question is flagged and the teacher decides what to do with it.
- No executable or active content, ever: no HTML, JavaScript, SVG, XML, scripts or
  nested archives. Essential question content must never depend on an external URL.
- Extraction metadata is optional; nothing in the schema requires a specific AI provider.

## 2. Package structure

```
exam-import.cmq.zip
├── manifest.json          required
├── questions.json         required
├── assets/                optional
│   ├── q-001-diagram.png
│   └── q-002-figure.webp
└── README.md / LICENSE.txt  optional, ignored
```

Asset rules:

| Rule | Behaviour |
| --- | --- |
| Allowed types | `png`, `jpg`, `jpeg`, `gif`, `webp` |
| Paths | relative, `/` separators, no `.`/`..` segments, no absolute paths, no drive letters, ≤ 180 chars |
| Traversal | `..`, absolute paths, backslashes, control characters → **package rejected** |
| Directory entries | `assets/`, `assets/img/` are allowed and skipped: the trailing slash is a directory marker, not an empty path segment. The path is still checked without the slash (traversal, absolute paths, control characters and executable extensions are refused), so a directory name is never a way past the rules |
| Inner empty segment | `assets//x.png` is a malformed path (`BAD_PATH`), not a directory marker |
| Executable / active | `html, htm, xhtml, js, mjs, cjs, jsx, ts, tsx, exe, dll, so, dylib, bat, cmd, com, sh, bash, zsh, ps1, py, rb, php, pl, jar, class, wasm, vbs, scr, msi, app, svg, xml, xsl, zip, 7z, rar, tar, gz, bz2, iso, apk, dmg` → **package rejected** |
| Unknown files outside `assets/` | warning, ignored |
| Unreferenced asset | warning (`ORPHAN_ASSET`), kept in the report |
| Multiple images per question | supported, up to 8 paths per question |
| Relationship | each question lists the asset paths it needs in `assets` |

## 3. `manifest.json`

```json
{
  "format": "classmanager-cmq",
  "schemaVersion": "1.0.0",
  "createdAt": "2026-12-02T10:00:00.000Z",
  "generator": "chatgpt-manual",
  "source": {
    "fileName": "riazi-sheshom.pdf",
    "pageCount": 12,
    "subject": "ریاضی",
    "grade": "ششم",
    "language": "fa",
    "pages": [
      { "page": 1, "text": "متن کامل صفحهٔ ۱، عیناً از فایل" },
      { "page": 2, "text": "متن کامل صفحهٔ ۲" }
    ]
  },
  "questionCount": 20,
  "assetCount": 3,
  "questionTypes": ["single_choice", "true_false", "short_answer"],
  "extraction": { "provider": "openai", "model": "…", "promptVersion": "1.0.0" },
  "integrity": { "algorithm": "sha256", "questionsSha256": "…" },
  "notes": "optional free text"
}
```

| Field | Required | Rule |
| --- | --- | --- |
| `format` | yes | exactly `classmanager-cmq` |
| `schemaVersion` | yes | `1.x.y`; a different major version is rejected (`SCHEMA_UNSUPPORTED`) |
| `createdAt` | recommended | ISO timestamp; unreadable value → warning |
| `source.fileName` | recommended | original document name |
| `source.pageCount`, `source.subject`, `source.grade`, `source.language` | optional | informational; `grade` is only applied to imported questions when it is one of the app's grades |
| `source.pages` | recommended | the text of the uploaded document, page by page: `[{ "page": 1, "text": "…" }]`. It is the **only** evidence a question can be verified against (section 7.1). Without it every question stays `needs_review` and a `SOURCE_TEXT_MISSING` warning is reported. Each page text is bounded to 20 000 characters, at most 2 000 pages and 4 000 000 characters in total |
| `questionCount` | optional | mismatch with `questions.json` → warning `COUNT_MISMATCH` |
| `totalScore` (or `source.totalScore`) | optional | number `0 < totalScore ≤ 100`: the whole exam's mark when the source states one. It is only **compared** with the sum of the question scores; a disagreement is reported as `SCORE_TOTAL_MISMATCH` and the stated total is kept exactly. An unusable value is dropped with a warning, never guessed |
| `assetCount` | optional | count of **referenced** assets; mismatch → warning |
| `questionTypes` | optional | informational |
| `extraction.provider`, `extraction.model`, `extraction.promptVersion` | optional | recorded for audit only |
| `integrity.questionsSha256` | optional | SHA-256 of the raw `questions.json` bytes; mismatch → **package rejected** (`INTEGRITY_MISMATCH`) |

## 4. `questions.json`

```json
{
  "format": "classmanager-cmq",
  "schemaVersion": "1.0.0",
  "questions": [
    {
      "id": "q-001",
      "number": "1",
      "type": "single_choice",
      "text": "حاصل ۲+۲ چند است؟",
      "options": [
        { "id": "a", "text": "۳" },
        { "id": "b", "text": "۴" }
      ],
      "answer": { "value": "b", "provenance": "explicit" },
      "score": 1,
      "assets": ["assets/q-001-diagram.png"],
      "formulas": ["\\frac{1}{2}"],
      "explanation": "…",
      "subject": "ریاضی",
      "lesson": 3,
      "lessonTo": null,
      "chapter": "فصل ۲ — جمع",
      "topic": "جمع",
      "difficulty": "easy",
      "page": 3,
      "confidence": { "overall": 0.94, "text": 0.96, "options": 0.93, "answer": 0.95, "score": 0.9, "image": 0.8 },
      "warnings": ["پایان سؤال در اسکن محو بود"]
    }
  ]
}
```

A bare array is also accepted (with a warning) but the object form above is the standard.

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | stable, unique within the package. A duplicate id blocks the package (`DUPLICATE_QUESTION_ID`) |
| `number` | optional | original numbering, kept as text |
| `type` | yes | one of the types in §5; determines the actual question type imported |
| `originalType` | optional | source question type before conversion (for example `essay`); preserved in CMQ provenance and does not change grading behaviour |
| `text` | yes | question text, ≤ 4000 chars |
| `options` | for choice types | array of strings or `{id, text}`; 2–8 entries, none empty |
| `answer.value` | when known or reliably inferred | shape depends on the type (§5); `null` only when genuinely unknown; conversion mode requires a valid non-null answer |
| `answer.provenance` | recommended | `explicit`, `inferred`, `teacher_confirmed`, `unknown`; missing → `unknown` + warning |
| `score` | recommended | number `0 < score ≤ 100`; missing/invalid stays unset and blocks approval until the teacher supplies a valid score |
| `assets` | optional | relative paths; a missing path marks the question invalid (`ASSET_MISSING`) |
| `formulas` | optional | LaTeX strings, ≤ 20, kept as text (no math renderer is bundled) |
| `explanation` / `rubric` | optional | grading note or rubric |
| `subject` | recommended | the standard subject name. Spelling variants and the common short forms resolve to one entry (`مطالعات`, `اجتماعی` → `مطالعات اجتماعی`; `ریاضیات` → `ریاضی`; see `CM.taxonomy.resolveSubject`), so a subject is never stored twice. A name the catalog does not know is kept as written and reported (`SUBJECT_UNKNOWN`) |
| `lesson` | optional | the lesson **number**, as a number: `3`, `[10, 12]` (a question that belongs to several lessons, stored as the range 10–12) or `{ "from": 10, "to": 15 }`. Whole numbers 1–99 only; anything else is reported (`LESSON_INVALID`) and dropped, never mapped to another lesson |
| `lessonTo` | optional | the end of a lesson range; a backwards range is stored the way it reads |
| `chapter` | optional | the chapter **name**, kept separate from the lesson number |
| `topic` | optional | free text |
| `difficulty` | **required for approval** | `easy`/`medium`/`hard` (Persian values also accepted). A missing or unrecognised level stays empty, raises `DIFFICULTY_MISSING`, keeps the question out of `high` and **blocks approval** — no level is ever invented at import time |
| `page` (`sourcePage`) | recommended | 1-based PDF page |
| `confidence` | recommended | number 0–1 or object `{overall,text,options,answer,score,image}`; `overall` defaults to the minimum of the given fields |
| `warnings` | optional | strings from the extractor; any warning prevents the `high` state |
| `reviewStatus` | ignored | a package can never approve itself |

## 5. Question types

| CMQ type | `answer.value` | Exam Center import |
| --- | --- | --- |
| `single_choice` | option id, option text, or 0-based index | `mcq` (gradable) |
| `multiple_select` | array of ids/indexes | `multi` (gradable; all-or-nothing scoring) |
| `true_false` | `true` / `false` | `tf` |
| `essay` | `null` | `essay` (manual grading) |
| `fill_blank` | string or array of accepted strings | `fill` |
| `matching` | array of `{left, right}` | `matching` (gradable; proportional credit per correct pair) |
| `numeric` | number | `short` with the number as accepted answer |
| `short_answer` | string or array of accepted strings | `short` |

All seven non-essay types are supported by the current question engine and automatic grader. `multiple_select` maps to `multi` and is scored all-or-nothing; `matching` is scored proportionally per correct pair. `essay` remains manual-grading only. The conversion-mode import gate accepts only these seven gradable types with a valid answer structure and positive score; every question still requires explicit teacher approval.

## 6. Answer provenance

The format separates what the document says from what the model guessed:

| Value | Meaning |
| --- | --- |
| `explicit` | the answer is written in the source document |
| `inferred` | the model inferred it; never treated as certain |
| `teacher_confirmed` | a human set or corrected the answer (set by Exam Center after an edit) |
| `unknown` | no answer available in the source; `value` must be `null` |

Inside a package, `teacher_confirmed` is only a **claim**: the package can be written or edited
outside Xdars, so a field in it cannot prove that a teacher reviewed the answer. The server
keeps the claim in `sourceProvenance` and records `teacher_confirmed` in the trusted
`provenance` field only after an authenticated teacher actually reviews the answer in server
mode (see §10).

An `inferred` or `unknown` answer can never produce the «استخراج مطمئن» state. In essay-conversion mode, a model may independently solve a question using reliable, grade-appropriate subject knowledge and mark the result `inferred`; fabricated or uncertain answers are forbidden, and the teacher must review the result. The conversion-only gate rejects `unknown` provenance even when the answer structure is otherwise valid. A package-supplied `teacher_confirmed` value is only an untrusted claim and is rejected by this gate; `teacher_confirmed` is eligible only after the current teacher review session records an actual edit/confirmation. Approval is always a separate, explicit teacher action.

## 7. Confidence and review states

Thresholds (workspace settings, editable in the review workspace):

| Setting | Default | Meaning |
| --- | --- | --- |
| `high` | `0.85` | every reported field confidence and `overall` must be ≥ this value |
| `review` | `0.50` | documented lower bound; below it the question is still «نیازمند بازبینی», never auto-approved |

Derived states (`CMQ.deriveStatus`):

| State | Label in UI | Rule |
| --- | --- | --- |
| `high` | استخراج مطمئن | supported type, answer `explicit`, no importer or extractor warnings, valid score, all confidences ≥ `high`, question not edited by the teacher |
| `review` | نیازمند بازبینی | complete enough to grade but needs a human look: inferred answer, any warning, low confidence, or any teacher edit |
| `invalid` | ناقص یا نامعتبر | missing text, missing/invalid answer, missing asset, unsupported type, or an error-level issue |

High confidence is **not** approval: nothing enters the question bank without
`approved = true`, which only a teacher action sets. Editing any field clears approval and
moves the question out of `high` (the extraction confidence no longer describes the text).

### 7.1 Source grounding (content verdicts)

`CMQ.evaluateContent` decides, per question, whether its content actually exists in the
uploaded document. It reads **only** `manifest.source.pages`: `provenance: "explicit"`, a
confidence score and a page number inside `pageCount` are claims the extractor wrote, and an
invented question can carry all three, so none of them verifies anything.

| Verdict | Label in UI | Rule |
| --- | --- | --- |
| `verified` | مطابق منبع | the question text, **every option**, the correct answer and the explanation were each found in the source text, on the page the question records |
| `needs_review` | نیازمند بررسی منبع | the source text does not settle it: the package carries no `source.pages`, the cited page carries no text, an option/answer/explanation was not found, a partial match, an `inferred` answer, or no recorded page. The teacher may approve it after reading the evidence |
| `rejected` | خارج از منبع | the question text appears nowhere in the document, the answer is missing or of `unknown` provenance, or the page is beyond `pageCount`. It can never be approved |

Matching normalizes Persian/Arabic letters and digits, drops diacritics and zero-width marks,
and ignores generic exam phrasing, so a shared «کدام گزینه» never counts as content. A short
field (an option such as «۴») must match completely; a longer one needs at least two shared
content words and 60 % coverage. The evidence — the page and the excerpt that supported each
field — is kept on `content.evidence` and shown in the review card.

A content verdict never rejects the package: one out-of-source question is marked and kept out
of the import while the rest stay reviewable. Package-level ZIP integrity, path and security
failures still stop the whole package.

## 8. Validation rules and limits

Blocking errors (package rejected, nothing stored):

`ZIP_EMPTY`, `ZIP_INVALID`, `ZIP64_UNSUPPORTED`, `ZIP_ENCRYPTED`, `ZIP_METHOD_UNSUPPORTED`,
`TOO_MANY_ENTRIES`, `ENTRY_TOO_LARGE`, `PACKAGE_TOO_LARGE`, `ZIP_BOMB_SUSPECT`,
`BAD_PATH`, `PATH_TRAVERSAL`, `ABSOLUTE_PATH`, `EXECUTABLE_CONTENT`, `DUPLICATE_ENTRY`,
`MANIFEST_MISSING`, `QUESTIONS_MISSING`, `MANIFEST_INVALID`, `QUESTIONS_INVALID`,
`QUESTIONS_EMPTY`, `TOO_MANY_QUESTIONS`, `FORMAT_UNKNOWN`, `SCHEMA_UNSUPPORTED`,
`DUPLICATE_QUESTION_ID`, `INTEGRITY_MISMATCH`.

Per-question issues (question marked invalid, rest of the package still usable):
`ASSET_MISSING`, `ASSET_PATH_INVALID`, `INVALID_ANSWER`, `OPTIONS_INVALID`,
`QUESTION_TEXT_MISSING`, `TYPE_NOT_GRADABLE`.

Warnings: `ANSWER_MISSING`, `SCORE_MISSING`, `SCORE_INVALID`, `SCORE_TOTAL_MISMATCH`,
`CONFIDENCE_MISSING`, `DIFFICULTY_MISSING`, `SUBJECT_UNKNOWN`, `LESSON_INVALID`,
`MISSING_PROVENANCE`, `UNKNOWN_PROVENANCE`, `COUNT_MISMATCH`,
`ORPHAN_ASSET`, `UNEXPECTED_FILE`, `UNSUPPORTED_ASSET`, `HIDDEN_FILE`, `MACOSX_ARTIFACT`,
`ASSET_LIMIT`, `ASSET_NOT_PERSISTED`, `QUESTIONS_SHAPE`.

Limits (constants in `src/core/cmq.js`):

| Limit | Value |
| --- | --- |
| package size | 20 MB |
| entries | 500 |
| uncompressed total | 60 MB |
| single entry | 8 MB |
| compression ratio | 120:1 |
| `manifest.json` / `questions.json` | 8 MB each |
| questions | 500 |
| options | 8 |
| assets per question | 8 |
| image persisted for review | 200 KB each, 1.5 MB per package (larger images are re-encoded in the browser first; an image that still does not fit is reported to the teacher, never dropped silently) |

## 9. Security posture of this implementation

The offline import workspace validates **in the browser**, and that pass is a quality gate,
not a security boundary. Server mode therefore re-validates every question it receives: the
image count, per-image and total size limits, the declared MIME type, the `data:` URL shape
and the leading bytes of the decoded image. A payload whose signature contradicts its declared
type is rejected with `422`, and an image that exceeds the budget is returned in the
response's `warnings` list so the teacher is told which file did not travel. Oversized images
are first re-encoded in the browser (WebP/JPEG, downscaled only as far as needed); an image
that still cannot fit keeps an explicit warning instead of disappearing.

## 10. Persisted provenance in server mode

The offline workspace keeps provenance and confidence on its own draft. Server mode stores the
same facts with the question, in `questions.payload.cmq`, so they survive editing, copying,
publishing and backup/restore instead of living only in the review screen.

```json
{
  "version": 1,
  "packageId": "imp_…",              // the client's review batch, when it had one
  "packageHash": "sha256 of the zip",
  "sourceFile": "physics-final.pdf", // from manifest.source.fileName
  "questionId": "q-12",              // the question's own id inside the package
  "originalType": "single_choice",   // the CMQ type as the source stated it
  "page": 4,
  "extraction": { "provider": "…", "model": "…", "promptVersion": "…" },
  "sourceProvenance": "explicit",    // what the package claimed, kept verbatim
  "provenance": "explicit",          // what the server trusts (see the rules below)
  "confirmation": null,              // written only by an authenticated teacher review
  "confidence": { "overall": 0.91, "text": 0.94, "options": 0.9, "answer": 0.88, "score": 0.92, "image": 0.7 },
  "importedAt": "2026-01-02T03:04:05.000Z",
  "importBatchId": "server-side uuid of the import request"
}
```

Rules the server enforces (`backend/src/modules/questions/cmq-provenance.ts`):

- **Allow-list only.** A fixed set of keys is kept; every string is bounded, `packageHash` must
  be a SHA-256 digest, `page` must be a positive integer, and `provenance` must be one of the
  four states in §6. Anything else is dropped. A block larger than 4 KB is refused outright
  rather than truncated, and a malformed block never fails the import — the question is stored
  without provenance.
- **The server stamps the import.** `importedAt` and `importBatchId` come from the server; a
  client value for either is ignored, so an import can not be back-dated or attributed to
  another batch.
- **Absence is preserved.** A package that stated no confidence stores `confidence: null` and a
  missing/unknown answer stores `provenance: "unknown"`. Nothing is defaulted to a high value.
  A package with no provenance at all stores no `cmq` key — the payload of a legacy package or a
  hand-written question is byte-for-byte what it always was.
- **A claim is not a confirmation.** A package's `teacher_confirmed` is kept in
  `sourceProvenance` and the trusted `provenance` starts at `unknown`. No package, create body or
  edit body can supply a `confirmation`, so neither the reviewing teacher nor the moment can be
  forged. A stored block that claims a confirmation without a record is read back the same way,
  so rows written before this rule are never silently trusted.
- **Only a real review confirms.** When an authenticated teacher with edit rights actually changes
  the answer, the server stores `provenance: "teacher_confirmed"` with
  `confirmation: { by, at, method: "answer_change", signature }` — the teacher id from the session,
  the server clock, an HMAC `signature`, and a `question.answer_confirmed` audit event. Text,
  points, taxonomy and metadata edits never confirm, a confirmed answer keeps its original
  confirmation record, and it can never be downgraded. Only the owner-teacher edit route issues a
  confirmation: an administrator moderating someone else's question passes no reviewer, so a
  moderation edit never confirms an answer and never audits one either.
- **A backup can not forge a confirmation.** A workspace backup is JSON a manager can edit, so a
  structurally valid `confirmation` record is not proof on its own. The server signs the
  confirmation with a server-only HMAC over `by`, `at`, `method` and the question's row id (key
  derived with the `cmq-confirmation-v1` label from `CMQ_CONFIRMATION_HMAC_KEY`, or from the
  national-code HMAC secret only when no dedicated key is set). On restore a `teacher_confirmed`
  block is kept only when that signature verifies against the row it is restored to; an unsigned,
  altered or re-targeted record is downgraded to `unknown` with `sourceProvenance` and every other
  source fact preserved. A genuine export/import round trip keeps a valid confirmation with its
  original reviewer and moment, and the restore is never reported as a new teacher review (no
  `question.answer_confirmed` event is emitted). The signing secret never appears in the backup,
  a response or a downloadable file.
- **No key, no confirmation.** If no usable signing key is configured (nothing at all, or a
  dedicated key that is present but shorter than 32 characters — which is never silently replaced
  by another secret) the server issues no confirmation: the answer edit is still saved, the answer
  state and `sourceProvenance` stay as they were, no audit event is written, and the response
  carries the `CMQ_CONFIRMATION_UNAVAILABLE` warning. An unsigned `teacher_confirmed` record would
  look verified while proving nothing, so it is never stored.
- **Rotation is safe.** Signatures made before a rotation keep verifying while the old root secret
  is listed in `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS`; new confirmations are always signed with the
  current key. A rotation that drops the old root without that list does not corrupt anything — the
  affected confirmations simply become unprovable and restore as `unknown`. See
  `docs/ENVIRONMENT-VARIABLES.md`.
- **Source facts are immutable.** A teacher editing text, options, answers, points or taxonomy
  carries the block over untouched; the original measurement, the package identity and the import
  moment are never rewritten.
- **Conversion-only mode is server-bound.** When the teacher unchecks «سؤال‌های تشریحی به همان شکل باقی بمانند», the client opens the review with `autoGradeOnly: true`. The server persists that choice on `cmq_import_reviews.auto_grade_only`; it is not read again from the approval or import request. Both the approval endpoint and the final import endpoint reject manual/unsupported question types and any answer provenance other than `explicit` or `inferred`. The second check is intentional: changing the browser request or calling the API directly cannot turn a conversion-only session into an ordinary import. Existing sessions and clients default to `false`, preserving the ordinary review path.
- **Ownership is not provenance.** The importing teacher and workspace are the row's own
  `created_by`/`workspace_id` (server-controlled); the block carries no owner or workspace id,
  and a package can not name either.
- **Copies keep the attribution, never the confirmation.** Duplicating a question and receiving a
  shared exam carry the original block over; the copy relationship is the row's
  `source_question_id`/`source_shared_exam_id`, never a rewrite of the provenance. A confirmation
  does not travel: its signature is bound to the source row id, so on a new row it could never
  verify. The copy keeps the claim in `sourceProvenance` and starts as `unknown` instead of
  inheriting a confirmation no teacher made for it.
- **Frozen and hidden where it should be.** A published exam snapshot keeps the block it was
  published with (and so does each student attempt). It is never part of the content hash used
  for duplicate detection, never indexed for search, never shown in the shared bank, and never
  included in a student-facing projection.

## 11. Versioning

- `MAJOR` — breaking change; a consumer rejects a different major version.
- `MINOR` — additive fields or new question types; older consumers keep unknown fields and
  flag unknown types.
- `PATCH` — documentation or clarification only.

CMQ 1.0.0 is the version implemented here. `CM.CMQ.SCHEMA_VERSION` is the single source of
truth in code; the prompt in `src/core/cmq-prompt.js` embeds the same version string.
