# CMQ Xdars — the package standard

The product name shown to teachers is **CMQ Xdars**. The package's technical identifier stays
`classmanager-cmq` (see `format` below): it is a data-contract value that older files, importers
and compatibility tests already carry, so renaming the brand never renames the format.

Status of this document: describes **CMQ 3.0 as implemented** in this repository
(`src/core/cmq.js`, `src/core/cmq-prompt.js`, `src/core/import-service.js`,
`src/ui/server-teacher.js`). CMQ is the provider-independent interchange format between an
AI extraction system and Exam Center. Nothing in the format depends on ChatGPT or on any
other vendor.

The **prompt** (`CM.CMQ_PROMPT.version`) is `3.0.7` and produces a package whose
`schemaVersion` is `1.1.0`. The two extensions 1.1.0 adds over 1.0.0 are the strict question
contract (§5.1) and grouped true/false statements (§5.2). Both are additive: a `1.0.0`
package is still read, with the wider option rule and the single-boolean true/false it was
written against, so an older file never becomes unreadable.

A package that declares `schemaVersion` `1.1.0` or later is held to the **CMQ 3.0 contract**
measured in code (`CM.CMQ.packageDeclaresContract` → `structureIssues` → `packageScoreIssues`):
exactly four options for a single-answer question, four or five for a multiple-answer one,
grouped true/false statements that add up to their question, every mark a whole quarter, and a
package total of exactly 20 points. A broken 3.0 package is a package **error**, not a review
note: it can never quietly become an exam.

## 1. Design rules

- A package is a ZIP file; suggested name `exam-import.cmq.zip`. The name the prompt asks
  for is Finglish ASCII built from the package's real subject, grade and lesson, e.g.
  `riazi-sheshom-dars-1.cmq.zip` or `riazi-sheshom-fasl-2.cmq.zip`: lowercase Latin
  letters, Latin digits and hyphens only, with the exact `.cmq.zip` suffix. A Persian or
  Arabic letter, a Persian digit, a space or any other non-ASCII character is not allowed;
  the lesson/chapter part is left out rather than guessed, and the visible content of the
  package stays Persian. At import time the selected file name is validated too: a single CMQ
  archive must be named [a-z0-9-]+.cmq.zip; the outer batch archive must use a lowercase
  ASCII .zip name; and every file below packages/ must be a flat
  packages/[a-z0-9-]+.cmq.zip entry. Persian letters or digits, spaces, uppercase letters,
  nested paths and any other non-ASCII characters are rejected. This rule applies only to
  package filenames and does not restrict Persian asset names such as assets/سلام.png.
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
  "schemaVersion": "1.1.0",
  "createdAt": "2026-12-02T10:00:00.000Z",
  "generator": "chatgpt-manual",
  "totalScore": 20,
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
  "questionTypes": ["single_choice", "multiple_select", "true_false", "matching"],
  "extraction": { "provider": "openai", "model": "…", "promptVersion": "3.0.7" },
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
| `source.pages` | recommended, **not evidence** | the page text the package *claims* the questions came from: `[{ "page": 1, "text": "…" }]`. It is read for nothing: the questions and this text travel in the same archive, so a fabricated package can carry fabricated evidence for itself. Approving a question never reads this field — approval is the teacher's decision about a complete question (§7.2) — and the legacy content match, when one runs at all, uses only text a **server** extracted. Each page text is bounded to 20 000 characters, at most 2 000 pages and 4 000 000 characters in total |
| `questionCount` | optional | mismatch with `questions.json` → warning `COUNT_MISMATCH` |
| `totalScore` (or `source.totalScore`) | optional in `1.0.0`, expected in `1.1.0` | the whole exam's mark. A **3.0 package** states `20`: a different declared total is refused (`TOTAL_SCORE_POLICY`) and the question marks must add up to exactly 20 (`TOTAL_SCORE_MISMATCH`). In a `1.0.0` package it is only compared with the sum of the question scores and a disagreement is a warning (`SCORE_TOTAL_MISMATCH`), with the stated total kept exactly. An unusable value is dropped with a warning, never guessed |
| `assetCount` | optional | count of **referenced** assets; mismatch → warning |
| `questionTypes` | optional | informational |
| `extraction.provider`, `extraction.model`, `extraction.promptVersion` | optional | recorded for audit only |
| `integrity.questionsSha256` | optional | SHA-256 of the raw `questions.json` bytes; mismatch → **package rejected** (`INTEGRITY_MISMATCH`) |

## 4. `questions.json`

```json
{
  "format": "classmanager-cmq",
  "schemaVersion": "1.1.0",
  "questions": [
    {
      "id": "q-001",
      "number": "1",
      "type": "single_choice",
      "text": "حاصل ۲+۲ چند است؟",
      "options": [
        { "id": "a", "text": "۳" },
        { "id": "b", "text": "۴" },
        { "id": "c", "text": "۵" },
        { "id": "d", "text": "۶" }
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
| `options` | for choice types | array of strings or `{id, text}`; none empty. A 3.0 package: exactly 4 for `single_choice`, exactly 4 or 5 for `multiple_select` (§5.1). A `1.0.0` package keeps the wider 2–8 rule |
| `statements` | for a grouped `true_false` | array of `{id, text, answer, score}`; each statement carries its own `true`/`false` answer and its own mark, and the marks add up to the question's `score` (§5.2) |
| `answer.value` | when known or reliably inferred | shape depends on the type (§5); `null` only when genuinely unknown; conversion mode requires a valid non-null answer. A grouped `true_false` question states its answers on `statements` and leaves `answer.value` `null` |
| `answer.provenance` | recommended | `explicit`, `inferred`, `teacher_confirmed`, `unknown`; missing → `unknown` + warning |
| `score` | recommended | number `0.25 ≤ score ≤ 100` in whole quarters (`0.25`, `0.5`, `0.75`, `1`, …). A value between two quarters (`1.1`, `0.78`) is **refused, never rounded** (`SCORE_INVALID`); missing/invalid stays unset and blocks approval until the teacher supplies a valid score |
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
| `true_false` | `true` / `false`, or one answer per statement in `statements` | `tf` (gradable; a grouped question awards partial credit per statement) |
| `essay` | `null` | `essay` (manual grading) |
| `fill_blank` | string or array of accepted strings | `fill` |
| `matching` | array of `{left, right}` | `matching` (gradable; proportional credit per correct pair) |
| `numeric` | number | `short` with the number as accepted answer |
| `short_answer` | string or array of accepted strings | `short` |

All seven non-essay types are supported by the current question engine and automatic grader. `multiple_select` maps to `multi` and is scored all-or-nothing; `matching` is scored proportionally per correct pair. `essay` remains manual-grading only. The conversion-only review accepts exactly the six types the grader scores by itself — `single_choice`, `multiple_select`, `true_false`, `fill_blank`, `matching`, `numeric`; `short_answer` and `essay` are refused. The shared review rule (`CM.CMQ.isAutoGradableDraft`) and the server gate (`assertAutoGradeOnlyDraft`, backed by `autoGradeAnswerTraceable`) both refuse any other type **and** an answer whose provenance is `unknown`. Every question still requires explicit teacher approval.

### 5.1 The authoritative option rules (3.0)

| Type | Options | Correct answers | Distractors |
| --- | --- | --- | --- |
| `single_choice` → `mcq` | exactly **4** | exactly **1** | **3** plausible distractors |
| `multiple_select` → `multi` | **4 or 5** | **at least 2** | **at least 1** wrong option |

The rule is measured, not trusted: a package that declares `schemaVersion` `1.1.0` or later is
checked by `CM.CMQ.structureIssues` and any violation is a **package error**
(`MCQ_OPTION_COUNT`, `MCQ_ANSWER_INVALID`, `MULTI_OPTION_COUNT`, `MULTI_ANSWER_COUNT`,
`MULTI_ANSWER_INVALID`, `MULTI_NO_INCORRECT`, `OPTION_DUPLICATE`). The same validator is the
approval gate, the auto-grade gate and the review state, so the prompt can never ask for a
shape the import does not enforce.

A `1.0.0` package (and a question written by hand in the exam builder) keeps the wider 2–8
option rule and stays readable and approvable as before. Each draft records which contract it
was reviewed under (`cmq.contract`: `3.0` or `1.0`), so the server applies the same rule the
browser showed the teacher.

«همه موارد» and «هیچکدام» are usable options when the source itself expresses them, but they
are never assumed correct and never inferred: the key must name them like any other option.
The strict contract refuses the two shapes that make a key ambiguous — both meta options in one
question (`OPTION_META_CONFLICT`) and a meta option inside a `multiple_select` answer key
(`MULTI_META_ANSWER`, which would collapse a multi-answer question into a single-answer one).

### 5.2 Grouped true/false

Under the CMQ 3.0 contract (`schemaVersion` `1.1.0` or later) a `true_false` question is
**always** a grouped question: it states its claims as a **list of statements** and never as one
boolean. A `1.1.0` package that carries a single-claim `true_false` is refused
(`STATEMENT_GROUP_REQUIRED`); a `1.0.0` package keeps the single boolean it was written with,
so old packages and old bank questions stay readable without a migration. The prompt states the
same rule once, in the block both of its generation modes include
(`src/core/cmq-prompt.js` → `groupedTrueFalseSection`), and reads the 3–6 bound from
`STATEMENT_LIMITS`:

```json
{
  "id": "q-007",
  "type": "true_false",
  "text": "هر گزاره را درست یا نادرست بخوانید.",
  "score": 2,
  "answer": { "value": null, "provenance": "explicit" },
  "statements": [
    { "id": "s-1", "text": "آب در ۱۰۰ درجه می‌جوشد.", "answer": true, "score": 0.5 },
    { "id": "s-2", "text": "زمین گرد است.", "answer": true, "score": 0.5 },
    { "id": "s-3", "text": "خورشید به دور زمین می‌گردد.", "answer": false, "score": 0.5 },
    { "id": "s-4", "text": "یخ سنگین‌تر از آب است.", "answer": false, "score": 0.5 }
  ]
}
```

| Rule | Behaviour |
| --- | --- |
| `count` | **three to six** statements per question (`STATEMENT_COUNT`). The bound is one constant — `STATEMENT_LIMITS` in `src/core/schema.js` — and every surface reads it: the question bank (`validateQuestionDraft` → `statementIssues`, which the server's question routes run before a row is stored), the exam attach route (`backend/src/modules/exams/exams.controller.ts`), the CMQ package reader and the offline review draft's approval gate (the structural check in `src/core/cmq.js`), and the prompt. A package, a draft or a bank question outside the bound is refused, never trimmed to fit |
| `id` | stable statement id (`stmt-1` when the package omits one); a student's answer map and the grading snapshot refer to it, never to display order. An edit — in the review card, the bank form or the exam builder — keeps the id, so a stored answer still points at the same claim |
| `text` | required, non-empty, unique within the question (`STATEMENT_TEXT_MISSING`, `STATEMENT_DUPLICATE`) |
| `answer` | `true` / `false` per statement (`STATEMENT_ANSWER_MISSING` when absent). `correct`, `value` and `درست`/`نادرست` are accepted spellings on input; a `1.1.0` package must state a real boolean, and a string or a `0`/`1` is refused (`STATEMENT_ANSWER_NOT_BOOLEAN`) |
| `score` | each statement's own mark, a whole quarter (`STATEMENT_SCORE_INVALID` otherwise) |
| total | the statement marks must add up to the question's `score` (`STATEMENT_SCORE_TOTAL`) |
| question `answer.value` | absent (a `null` placeholder is tolerated): a grouped question is never one boolean claim, and a `1.1.0` package that carries a non-null value is refused (`STATEMENT_ANSWER_AT_QUESTION_LEVEL`) |
| question `answer.provenance` | required at the question level: `explicit` when every statement answer is written in the source, `inferred` when at least one was inferred from the same source. A `1.1.0` package that states neither (`unknown` or missing) gets `STATEMENT_PROVENANCE_REQUIRED` on the question, so it can not be approved; provenance is never defaulted to make a package pass |
| grading | each statement is graded on its own and the question earns the sum of its statements — a blank statement earns nothing and never removes another statement's credit |
| storage | the statements travel in the review draft, the approval hash, the exam snapshot and the attempt result, so import, delivery and grading see the same statements |
| evidence | every statement is matched against the source document **on its own** (`sourceEvidence.statements[]`): an invented statement is `CONTENT_STATEMENT_NOT_IN_SOURCE`, a partial match `CONTENT_STATEMENT_PARTIAL`, a statement with no matchable content word `CONTENT_STATEMENT_UNMATCHABLE`. The question's instruction line never stands in as the statements' evidence |
| label | a question that carries statements is shown as «درست و نادرست (چندعبارتی)», so the teacher and the student can tell it from a single-claim true/false |
| editing | statements are authored **and edited** through one component, `src/ui/statement-editor.js`, rendered by the CMQ review card, the question-bank form and the exam builder. Every row's text, its درست/نادرست answer and its mark are editable, rows can be added or removed inside the 3–6 bound, and changing the question's own mark re-spreads them. The bank form posts exactly the rows the teacher edited, ids included, so opening and saving a grouped question never flattens it. The exam builder opens the same editor with the exam's own mark (`alignToPoints`), so the rows it shows already add up to the mark that exam scores |
| re-spread | when the question's mark — or the exam's own mark for the same question — changes, `rescaleStatements` re-spreads the statement marks over the new total: every statement keeps its share (one worth twice another stays worth twice as much), every mark lands on a whole quarter, no statement is left without a mark, and a list that already adds up is left exactly as the teacher wrote it. A total too small to give every statement one quarter is left unchanged for validation to refuse, never repaired silently |
| ceiling | the question's own mark is the ceiling of a grouped question's score: a fully correct answer earns the statements' full marks, and neither the automatic grader nor a teacher adjustment can go past the question's mark (§15.1, §15.2). When an exam states a mark the statements cannot be re-spread over (a value that is not a whole quarter), the statements keep their own marks and their sum is the question's maximum — the snapshot never invents a mark to close the gap |

### 5.3 Fill in the blank

A `fill_blank` question is a **sentence of the source with the removed part replaced by one
blank**, and its key is **exactly that removed part** — not the rest of the sentence. The prompt
states this once, in the block both generation modes include
(`src/core/cmq-prompt.js` → `fillBlankSection`):

- the question text is the incomplete sentence (`مسجد شیخ لطف‌الله به فرمان ______ ساخته شد.`),
  never a complete question with its answer written on the next line;
- the answer is the shortest complete phrase that fills the blank — no continuation of the
  sentence, no explanation, cause, result, example or neighbouring text, and never the words
  already standing on either side of the blank;
- the boundary comes from the sentence's own structure: the first complete phrase that completes
  the blank ends the answer, and adjacency alone never extends it;
- a **insertion test** runs before the question is finalized: the answer is put back in the
  blank, the completed sentence must read grammatically, contain no duplicated word, and match
  the sentence in the PDF. A key that fails the test is shortened, or the question is dropped and
  reported;
- in **automatic grading mode**, the exact answer is **one or two words only**; a key of three
  words or more is not a `fill_blank` candidate and the extractor must choose another supported
  automatic type or omit that source question and report why;
- one source question creates at most **one** fill-in-the-blank question. If several short
  omissions are possible, keep only the one that best preserves the source question's learning
  objective — never split one source question into multiple blank questions;
- when the source can not yield a natural incomplete sentence, the question is **not forced**
  into `fill_blank`: a better type is chosen, or the question is dropped and reported.

The reader measures the same rules instead of trusting the extractor (`fillAnswerFindings` in
`src/core/cmq.js`). Under the CMQ 3.0 contract (`schemaVersion` `1.1.0` or later) these are
question errors, so the question can not be approved as-is:

| Code | Refused shape |
| --- | --- |
| `FILL_BLANK_MARKER_MISSING` | the text has no blank — it is a complete question, not a sentence with a gap |
| `FILL_BLANK_MULTIPLE` | several blanks behind one answer; each blank is its own question |
| `FILL_ANSWER_PARAGRAPH` | the key is more than one sentence — the continuation of the source sentence was copied in |
| `FILL_ANSWER_REPEATS_CONTEXT` | inserting the key repeats the words already beside the blank, so the completed sentence reads twice |

The blank itself is a run of underscores. An ellipsis counts as a blank only when the question
carries no underscore blank, so a sentence that ends with «…» has one blank, not two.

The two-word cap is specific to conversion-only/automatic-grading sessions. The shared
client gate (`autoGradeConversionIssues` → `isAutoGradableDraft`) and the server approval/import
gate (`assertAutoGradeOnlyDraft`) both enforce it; a copied prompt or direct API request cannot
approve a three-word fill key in automatic mode. The keep-original-types/manual path retains its
existing answer-length behavior, and no existing bank question or legacy package is rewritten.

In the keep-original-types/manual path, a key that is merely **long** is not refused on its word count: `FILL_ANSWER_TOO_LONG` is a
review finding (more than 12 words, or a sentence-final mark on a phrase of more than four
words). It keeps the question out of the clean `high` state and the content verdict becomes
`needs_review`
(`CONTENT_FILL_ANSWER_TOO_LONG`), so the boundary is the teacher's decision — the answer stays
editable and the fixed question verifies normally.

The content verdict adds the one check the structure can not make: the key has to appear in the
uploaded document **as that phrase**, not as its words scattered over the page. A key that shares
most of its words with the source — the phrase plus an explanation, say — stays `needs_review`
(`CONTENT_FILL_ANSWER_NOT_EXACT`) instead of being reported as a clean extraction. A contiguous
phrase that runs on into the next clause of the same sentence can not be told apart from a longer
answer by any measurement here, so the prompt's insertion test and the teacher's review are what
settle that boundary.

A `1.0.0` package (and a question written by hand in the exam builder) keeps the wider rule it
was written against: the structural fill codes are not applied to it, so old packages stay
readable and no migration is needed. The content finding still applies, so an obviously wrong
key in an old package is reported to the teacher rather than silently verified.

## 6. Answer provenance

The format separates what the document says from what the model guessed:

| Value | Meaning |
| --- | --- |
| `explicit` | the answer is written in the source document |
| `inferred` | the model inferred it; never treated as certain |
| `teacher_confirmed` | a human set or corrected the answer (set by Exam Center after an edit) |
| `unknown` | no answer available in the source; `value` must be `null` |

Inside a package, `teacher_confirmed` is only a **claim**: the package can be written or edited
outside Xdars, so a field in it cannot prove that a teacher reviewed the answer — and a direct
API request can type the same string into `provenance` or `sourceProvenance` just as easily. The
server keeps the claim in `sourceProvenance` and records `teacher_confirmed` in the trusted
`provenance` field only after an authenticated teacher actually reviews the answer in server
mode (see §10). In the conversion-only mode the claim authorizes nothing on its own: it is
accepted only beside the server's own signed answer confirmation for that review session, that
draft and that exact answer (see §10, «Answer confirmation is its own action»).

An `inferred` or `unknown` answer can never produce the «استخراج مطمئن» state. In essay-conversion mode, a model may independently solve a question using reliable, grade-appropriate subject knowledge and mark the result `inferred`; fabricated or uncertain answers are forbidden, and the teacher must review the result. The conversion-only mode refuses `unknown` provenance even when the answer structure is otherwise valid, at every door: the shared review rule (`CM.CMQ.isAutoGradableDraft`, through `hasTraceableAnswerProvenance`) refuses it in the browser and in the offline workspace at approval and at the bank door, and the server applies the same rule at both of its trust boundaries — teacher approval and the final import (`assertAutoGradeOnlyDraft`, backed by `autoGradeAnswerTraceable` in `backend/src/modules/questions/cmq-provenance.ts`), so a direct API request can not approve or import an untraceable answer. The accepted origins are `explicit`, `inferred`, and `teacher_confirmed` **when the server holds its own signed answer confirmation for that draft** — a `teacher_confirmed` claim in the body is never enough, and a request that carries only the claim (or the same claim in `sourceProvenance`, with or without a self-made `confirmation`) is refused with HTTP 422. The browser refuses the same draft until this review session recorded the teacher's confirmation (`hasTraceableAnswerProvenance` reads `answerConfirmed`), and the server keeps a package-supplied confirmation as a claim in `sourceProvenance` and never reports it as the trusted state. Approval of the question's content is always a separate, explicit teacher action, and it never confirms the answer.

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

High confidence is **not** approval: nothing CMQ enters the question bank or an exam without the
teacher's recorded approval (§7.2), which only an authenticated teacher action sets. Editing
any field clears approval and moves the question out of `high` (the extraction confidence no
longer describes the text).

### 7.1 Source grounding (content verdicts — legacy, not a gate)

`CMQ.evaluateContent` decides, per question, whether its content actually exists in a source
document. On the server the same matcher runs as `buildContentEvidence`
(`backend/src/modules/questions/cmq-source-verify.ts`) against the text the **server**
extracted, and the result is stored on the question as
`questions.payload.cmq.sourceEvidence`.

**These verdicts are legacy.** They are still computed and stored — for packages reviewed
while a source document was part of the flow, and for any review that names a document — but
they no longer authorize or block approval. A teacher's approval of a question never depends
on a source document, a PDF, server-side extraction or a match verdict: it is the teacher's
own decision about a complete question (§7.2). The rest of this section describes what the
verdict means, not what a question must pass.

What the matcher still refuses to trust is unchanged:

- A document is known to the server only through `POST /workspaces/:id/cmq-source-documents`,
  which hashes the uploaded bytes (SHA-256) and extracts their pages server-side
  (`backend/src/common/pdf-text.ts`) into `cmq_source_documents`. The row is unique per
  workspace and hash, so re-uploading the same bytes reuses one identity. These routes are
  legacy machinery: the teacher panel no longer uploads or selects a document.
- A review session may name one document when it is opened
  (`cmq_import_reviews.source_document_id`); when it does, the matcher reads that row and
  never a document named by a later request. The current review screen names none, so the
  matcher runs with no source and records `needs_review`.
- **Page text supplied inside the ZIP (`manifest.source.pages`) is not authoritative and is
  never evidence.** The questions and their supposed evidence arrive in the same archive, so a
  package can be perfectly self-consistent and still fabricated. A package's
  `manifest.source.sha256` is only ever *compared* with the uploaded file's hash; a mismatch
  means nothing in the package can be verified against that file.
- The extractor's own claims — `provenance: "explicit"`, a confidence score, a page number
  inside `pageCount` — verify nothing on their own.
- A grouped true/false question is grounded **per statement**: `evaluateContent` matches each
  statement against the document and records it in `evidence.statements` (index, text, state,
  page, excerpt), and the answer evidence is the first statement that did not match. Without
  this, a question whose instruction line exists in the document would report its invented
  statements as grounded.

An extraction is `complete` only when the text of every page was read. An image-only page, a
page clipped at the per-page limit, or a document that exceeds the extraction budget makes the
extraction `partial`; an unreadable file is `unsupported` and a file with no text at all is
`none`. None of those ground anything: the matcher refuses to verify against an extraction it
could not finish, so the question stays `needs_review` — a question that happens to occur after
a silent truncation is never reported as `verified`.

| Verdict | Label in UI | Rule | Effect on approval |
| --- | --- | --- | --- |
| `verified` | مطابق منبع | the question text, **every option**, the correct answer and the explanation were each found in the server-extracted text of the uploaded document, from a `complete` extraction | none — recorded, not enforced |
| `needs_review` | نیازمند بررسی منبع | the document did not settle it, for one of two different kinds of reason — see below | none — recorded, not enforced |
| `rejected` | خارج از منبع | an error-level reason: the question text appears nowhere in the document (`CONTENT_TEXT_NOT_IN_SOURCE`), an option is not in the document (`CONTENT_OPTION_NOT_IN_SOURCE`), the recorded page is beyond the document's page count (`CONTENT_PAGE_OUT_OF_RANGE`), or the draft has no readable content (`CONTENT_EMPTY`) | none — recorded, not enforced |

Two facts are deliberately kept apart, because collapsing them is how a review turns into a
rubber stamp:

1. **what a document settled** — the legacy verdict and its reasons, recorded on
   `cmq.sourceEvidence` and shown for what they are: a measurement about a file, not a
   permission. Nothing reads it to authorize or refuse a question.
2. **the teacher explicitly approved the question** — a server-signed record on the question
   (`cmq.sourceEvidence.approval`, §10), created by an authenticated teacher action for a
   question whose mandatory fields are all present. That record, not the verdict, is what
   makes a question exam-ready.

A `needs_review` verdict carries its reasons, and the reasons fall into two kinds that the
legacy rule `CM.cmq.canApproveContent` still tells apart. That function keeps the distinction
for older packages' stored records, but no server path calls it any more: it is not the
approval gate, the import gate, the exam gate or the publish gate.

- **The source itself is unusable or contradicts the question.** No uploaded document, a
  missing file hash, a hash that does not match the package's claim, a `partial`/`none`/
  `unsupported` extraction, no extractable text, a cited page the document does not have, a page
  beyond the page count, or question text, an option or an explanation that was not found in the
  document (`CONTENT_TEXT_NOT_IN_SOURCE`, `CONTENT_OPTION_NOT_IN_SOURCE`,
  `CONTENT_TEXT_PARTIAL`, `CONTENT_OPTION_*`, `CONTENT_EXPLANATION_NOT_IN_SOURCE`). These
  reasons say the file and the question disagree, and they are recorded and shown; nothing is
  refused because of them. A question reviewed with no document at all simply carries
  `needs_review` with `CONTENT_SOURCE_UNVERIFIED` and is approved like any other complete
  question — a package on its own proves nothing, so the teacher's own review of the question
  is the whole decision.
- **Only the extractor's own reading is uncertain.** The question text, every option and the
  explanation were all found in the uploaded file, but the extractor could not say where the
  question sits (`CONTENT_NO_LOCATION`), found the question's words on a **different page** than
  the one the package recorded (`CONTENT_TEXT_ON_OTHER_PAGE`), or could not read the answer as
  written — it was not found (`CONTENT_ANSWER_NOT_IN_SOURCE`), came with no origin
  (`CONTENT_UNSOURCED_ANSWER`) or was inferred (`CONTENT_INFERRED_ANSWER`). None of these says
  the content is absent: for a page doubt the evidence keeps the page and the excerpt the matcher
  really found, so the teacher sees the document's own wording next to the recorded page. The
  reasons stay on the record and the evidence is never rewritten to hide the difference.

`canApproveContent` returns true for `verified`, false for `rejected`, and for `needs_review`
true only when every reason is one of the five above; a `needs_review` verdict with no recorded
reason claims nothing. It describes the legacy distinction only: approving a question today
depends on the teacher's decision and the mandatory-field rule, and the stored verdict keeps
saying what the document settled rather than being relabelled.

Matching normalizes Persian/Arabic letters and digits, drops diacritics and zero-width marks,
and ignores generic exam phrasing, so a shared «کدام گزینه» never counts as content. A short
field (an option such as «۴») must match completely; a longer one needs at least two shared
content words and 60 % coverage. The evidence — the page and the excerpt that supported each
field — is kept on `content.evidence` in the stored record; the review card shows the question
itself, not the match.

A content verdict never rejects the package, and it never keeps a question out of the import:
it is a mark on the record, and the teacher decides what it is worth. Package-level ZIP
integrity, path and security failures still stop the whole package.

### 7.2 Where approval is enforced

Approval has two ingredients, and both are checked on the server at every path that moves a
question, not only in the review screen:

1. **the question is complete** — `CM.cmq.missingMandatoryFields(draft)` returns nothing: a
   grade (one of the schema grades), a subject, a chapter or a topic, a difficulty, a supported
   type, non-empty text, points greater than zero, and the type's own answer or options
   (§4). No part of this rule mentions a source document, a PDF, extracted text or a match
   verdict, and its absence blocks nothing;
2. **the teacher decided** — the teacher's own approval, recorded as a server-signed record
   (`cmq.sourceEvidence.approval`, §10): an HMAC `signature` over the question's row id, the
   content fingerprint, the verdict, the reviewer and the moment, so any later edit of the
   reviewed content voids it and a copied question never inherits it.

The same two checks run at every server boundary:

| Path | What it enforces |
| --- | --- |
| `POST /workspaces/:id/cmq-reviews/:reviewId/approvals` | the submitted draft is validated in full; the `cmq` block must be present and the mandatory-field rule must pass (`cmqMandatoryBlocker` otherwise), and the approval row stores the SHA-256 of the validated content |
| `POST /workspaces/:id/questions/import` | every question is re-validated; the same block and mandatory-field gates apply again, the approval row is re-read inside the transaction under a lock, and its content hash must still match, so an approval recorded for other content authorizes nothing. The question is then stamped with the teacher's signed approval (§10) |
| `PATCH /questions/:id` | an explicit re-approval (`approveSource: true`) is refused outright while a mandatory field is missing, and recorded only when the server can sign it; the edit opens no document, so the stored evidence is kept as history and only the content fingerprint moves with the content — a stored approval survives only while that fingerprint is unchanged |
| `POST /questions/:id/review` | the bank review decision: `approved` refuses an incomplete question and signs the approval over the row id and fingerprint; `rejected` and `needs_edit` drop any earlier approval and record the decision |
| `POST/PATCH /workspaces/:id/exams`, `POST /exams/:id/duplicate` | each attached question is read under a share lock and must exist, belong to the workspace, be `active`, and — when the registry classifies it `cmq` — pass the CMQ gate: complete, carrying an approval this server signed for exactly this row, over a content fingerprint that still matches the payload, and not carrying the teacher's recorded rejection |
| `POST /exams/:id/publish` | the same checks inside the publishing transaction, before the snapshot is frozen, so a question archived or edited while publishing either waits or is refused |
| `POST /workspaces/:id/shared-exams` | publication to the shared bank runs the same gate (`cmqBankVerdict`) inside the publishing transaction |
| `POST /workspaces/:id/shared-exams/:id/import` | the received copy is evaluated as it is created: the response reports `cmqNeedsSource`, the number of received CMQ questions whose verdict is not `ok` yet — on a fresh copy, every one of them, because a copy never inherits the designer's approval (§7.3) |

A legacy content verdict (`rejected`, `needs_review`, `verified`) is none of these gates. It is
computed and stored for older packages, shown where it was recorded, and read by nothing that
authorizes or refuses a question. What the exam and bank gates do refuse is the teacher's own
recorded decision (`sourceEvidence.review.status`), an incomplete question, a missing or
unprovable approval, and a fingerprint that no longer matches.

**The CMQ routes decide by route and session, never by the payload.** The approval and import
routes exist only to move questions out of a CMQ review, so every draft they receive is a CMQ
draft: the mandatory-field gate is applied unconditionally, and a body whose `cmq` block was
omitted, `null`, empty, of the wrong type or unreadably large is refused with
`CMQ_SOURCE_BLOCK_MISSING_MESSAGE` instead of falling through to the ordinary-question rules.
A real package question always carries its own id (`validatePackage` refuses a package without
one), so a draft with no block can only be a client that removed it. Hand-written questions are
not affected: they are created through `POST /workspaces/:id/questions`, which stores no block
and applies no CMQ policy.

**A question with no `cmq` block at all** (written by hand, or imported before provenance
existed) makes no claim about a source, so the CMQ gate reads nothing from it; its eligibility
is decided by the bank rules alone, and the registry decides whether the gate applies at all
(§14). A question that *does* carry a block must satisfy the gate: a block that is incomplete,
whose content fingerprint no longer matches the stored payload, or whose approval is missing or
unprovable is refused. A question whose stored evidence names a document that is gone is not
refused for that: the document is legacy context, and its absence blocks nothing.

**Approval is recorded, and it is invalidated by a change.** The import writes
`cmq.sourceEvidence.approval = { by, at, verdict, contentFingerprint, signature }` from the
authenticated teacher and the server clock; no request body can supply one, and
`withContentApproval` records it only when the teacher approved, the question is complete, and
the server can sign it over the question's own row id (§10). Any edit that changes the reviewed
content (text, options, the answer, points, the explanation, images) produces a different
fingerprint, so the approval is not carried over and the exam routes refuse the question until
it is approved again. The previous approval record is never rewritten or edited away: the import
it arrived with is audited (`questions.imported`, naming the review session), a re-approval is
its own `cmq.question_approved` event, and the row simply stops claiming the old
approval.
An explicit re-approval is `PATCH /questions/:id` with `approveSource: true`: the teacher's
action and the session's identity — a re-approval of an incomplete question is refused and saves
nothing, and without a usable signing key no approval is recorded and the request is refused
with the approval-unavailable message instead of silently approving nothing.

`contentFingerprint` is the SHA-256 of the reviewed content (text, options, answer, points,
explanation, images) taken when the evidence was computed. It is what stops an edited row from
borrowing an earlier approval: the exam route recomputes it from the stored payload.

An edit to a bank question (`PATCH /questions/:id`, and the moderation route
`PATCH /admin/questions/:id`) opens no document: no file is loaded, extracted or compared with
the content, so there is no new verdict to record. The stored evidence is carried forward exactly
as it stands — the document id, the file hash, the excerpts and the verdict that file settled when
it was read — and only `contentFingerprint` moves with the content. The verdict is therefore never
recomputed by an edit, whatever it says, and it never gates the row; the approval is the part that
matters, and it survives only while the fingerprint is unchanged.

The review screen applies the same rule (`CMQReview.approve`, `CMQReview.isImportable`, both
built on `CM.cmq.missingMandatoryFields`), so the teacher is never offered an action the server
would refuse. That is a convenience, never the boundary: the browser's decision is re-checked on
the server.

### 7.3 CMQ questions through the shared exam bank

A published exam freezes its questions — including their `cmq` block — into a snapshot, and a
receiving workspace gets brand-new question rows from it (`backend/src/modules/shared-exams/copy.ts`).
The copy is a new row with a new id, so the gate is applied to it from scratch: nothing about the
designer's workspace — its approvals, its decisions or its legacy source documents — carries
over, and every approval is bound to a row id, so the designer's approval could not verify on the
copy even if it were copied.

What travels and what does not:

- Publication to the bank is the last re-check, and it happens before anything is frozen:
  `POST /workspaces/:id/shared-exams` reads the exam, its links and every question under share
  locks, recomputes the verdict with each question's own row id (`cmqBankVerdict`), and refuses
  the whole request with `422` when any question is not `ok` or `not_cmq` — a changed
  fingerprint, an approval this server did not sign for that row, a question nobody approved, or
  the teacher's recorded rejection. The snapshot is built from those same locked rows, so the
  content that is checked is the content that is frozen, and a refused publication writes no
  version row and rewrites neither the entry nor its snapshot. One unusable question refuses the
  entire exam: nothing is frozen partially.
- The copy keeps its provenance and its stored evidence, but **never the recorded approval**:
  `carryCmqProvenance` writes the block with `approval: null`, so the CMQ policy still applies to
  the copy — a received question starts `needs_approval` and never becomes an ordinary question.
- Legacy source-document facts (a `documentId`, a file hash, excerpts) are carried as history
  only. They authorize nothing: the receiving workspace's gate never opens a document.
- The import route evaluates the policy as the copy is created and returns `cmqNeedsSource`, the
  number of received CMQ questions whose verdict is not `ok` yet — on a fresh copy, every CMQ
  question in it, because none carries an approval of its own. Nothing breaks silently and no
  question is dropped from the exam behind the teacher's back; the questions simply stay refused
  at publish until this workspace's teacher approves them.
- A received question becomes usable exactly when this workspace's own teacher approves it —
  through the bank review decision (`POST /questions/:id/review`) or an explicit re-approval
  (`PATCH /questions/:id` with `approveSource: true`) — for a question that is complete. The
  approval is then signed over the copy's own row id, and a later edit voids it as with any
  other question.
- Ordinary, non-CMQ questions are untouched by any of this.

## 8. Validation rules and limits

Blocking errors (package rejected, nothing stored):

`ZIP_EMPTY`, `ZIP_INVALID`, `ZIP64_UNSUPPORTED`, `ZIP_ENCRYPTED`, `ZIP_METHOD_UNSUPPORTED`,
`TOO_MANY_ENTRIES`, `ENTRY_TOO_LARGE`, `PACKAGE_TOO_LARGE`, `ZIP_BOMB_SUSPECT`,
`BAD_PATH`, `PATH_TRAVERSAL`, `ABSOLUTE_PATH`, `EXECUTABLE_CONTENT`, `DUPLICATE_ENTRY`,
`MANIFEST_MISSING`, `QUESTIONS_MISSING`, `MANIFEST_INVALID`, `QUESTIONS_INVALID`,
`QUESTIONS_EMPTY`, `TOO_MANY_QUESTIONS`, `FORMAT_UNKNOWN`, `SCHEMA_UNSUPPORTED`,
`DUPLICATE_QUESTION_ID`, `INTEGRITY_MISMATCH`, `BATCH_CONTAINER`, `CMQ_FILENAME_INVALID`.

`BATCH_CONTAINER` is the one blocking error that is not a defect: a multi-PDF batch output
(`exam-batch.zip`, the container the prompt asks the assistant to build) is recognised by its
`packages/*.cmq.zip` entries or its `batch-manifest.json`, and the report names the packages
inside instead of failing with a bare missing manifest. Each inner package imports on its own;
the container itself is not an exam.

Per-question issues (question marked invalid, rest of the package still usable):
`ASSET_MISSING`, `ASSET_PATH_INVALID`, `INVALID_ANSWER`, `OPTIONS_INVALID`,
`QUESTION_TEXT_MISSING`, `TYPE_NOT_GRADABLE`, `STATEMENT_PROVENANCE_REQUIRED`.

CMQ 3.0 contract errors (a `1.1.0`+ package is **rejected**, because these are the
authoritative rules of §5.1/§5.2 and §8.1): `MCQ_OPTION_COUNT`, `MCQ_ANSWER_INVALID`,
`MULTI_OPTION_COUNT`, `MULTI_ANSWER_COUNT`, `MULTI_ANSWER_INVALID`, `MULTI_NO_INCORRECT`,
`OPTION_DUPLICATE`, `STATEMENT_TEXT_MISSING`, `STATEMENT_DUPLICATE`,
`STATEMENT_ANSWER_MISSING`, `STATEMENT_SCORE_INVALID`, `STATEMENT_SCORE_TOTAL`,
`STATEMENT_GROUP_REQUIRED`, `STATEMENT_ANSWER_NOT_BOOLEAN`,
`STATEMENT_ANSWER_AT_QUESTION_LEVEL`, `STATEMENT_COUNT`,
`SCORE_MISSING`, `SCORE_INVALID`, `TOTAL_SCORE_POLICY`, `TOTAL_SCORE_MISMATCH`.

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
| smallest mark | 0.25 (a whole quarter, §8.1) |
| package total | exactly 20 points in a 3.0 package (§8.1) |

### 8.1 Scores: quarters and exactly 20 points

Every mark in a CMQ 3.0 exam is a whole number of quarters — a question's mark, a
sub-question's mark, an automatic or manual grade and the final total. `0.25` is the smallest
permitted value, and a value between two quarters (`1.1`, `0.78`) is **refused**
(`CM.scoring.readScore` → `state: 'invalid'`, `reason: 'QUARTER'`), never rounded to something
the teacher never wrote. A computed credit (a proportional matching mark, a rebalanced score)
is rounded *to the nearest quarter* so the stored value is always valid.

A 3.0 package totals exactly **20 points** (`CM.scoring.DEFAULT_TOTAL`): a package that
declares another total is refused (`TOTAL_SCORE_POLICY`) and one whose question marks do not
add up to 20 is refused (`TOTAL_SCORE_MISMATCH`). This is measured in
`CM.CMQ.packageScoreIssues` and applied whenever the package declares the 3.0 contract or
states a total, so an exam can never quietly be worth a different number of points.

## 9. Security posture of this implementation

The offline import workspace validates **in the browser**, and that pass is a quality gate,
not a security boundary. Server mode therefore re-validates every question it receives: the
image count, per-image and total size limits, the declared MIME type, the `data:` URL shape
and the leading bytes of the decoded image. A payload whose signature contradicts its declared
type is rejected with `422`, and an image that exceeds the budget is returned in the
response's `warnings` list so the teacher is told which file did not travel. Oversized images
are first re-encoded in the browser (WebP/JPEG, downscaled only as far as needed); an image
that still cannot fit keeps an explicit warning instead of disappearing.

The same applies to grounding. A verdict, a document id, a file hash or an excerpt that arrives
in a request body is discarded: `sourceEvidence` is written by the server only, and is read back
from storage. A client can not hand the server its own evidence, name another workspace's
document, or forge the signed approval that makes a question exam-ready.

### 9.1 Offline (browser-only) import

The offline workspace has no server-side extraction, so `CMQ.evaluateContent` finds no
authoritative document and every question carries a legacy `needs_review` verdict with
`CONTENT_SOURCE_UNVERIFIED`. That verdict is recorded, and it gates nothing: the offline review
applies the same approval rule as everywhere else — the teacher approves a question whose
mandatory fields are all present (`CM.cmq.isTeacherApprovable`), and no source document is
involved. The offline workspace is a **package checker and editor** with its own local import
batches (`src/core/import-service.js`), and its approvals live only in the browser's own store:
the legacy browser-only import screen (`src/ui/teacher-import.js`) is not part of the production
bundle, and nothing it approves reaches a server. Server mode is the only path into the
production question bank or an exam, and it always requires an authenticated teacher's signed
approval (§7.2).

### 9.2 Who may use the legacy source-document routes

The source-document endpoints are legacy machinery: nothing in the approval flow calls them,
and the teacher panel never uploads or selects a document. They still exist, and their rules
are unchanged. A source document belongs to the workspace that uploaded it. Uploading it and
reading its extracted text require the `owner` or `teacher` role in that workspace
(`WorkspaceAccess.requireManager`), and every lookup is scoped by the workspace id from the
route — a document of another workspace is indistinguishable from a missing one (`404`). A
collaborator with the `assistant` role can do neither (`403`), and no route returns another
workspace's document text.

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
  "importBatchId": "server-side uuid of the import request",
  "sourceEvidence": {                // the server's own grounding result — see the rules below
    "verdict": "verified",
    "documentId": "…",               // the document the server extracted
    "fileHash": "sha256 of the uploaded file's bytes",
    "extractionStatus": "complete",
    "pages": 12,
    "contentFingerprint": "sha256 of the reviewed content",
    "text": { "state": "found", "page": 4, "excerpt": "…" },
    "options": [ { "index": 0, "text": "…", "state": "found", "page": 4, "excerpt": "…" } ],
    "answer": { "state": "found", "page": 4, "excerpt": "…" },
    "explanation": { "state": "found", "page": 4, "excerpt": "…" },
    "reasons": [ { "code": "CONTENT_NO_LOCATION", "severity": "warn" } ],
    "approval": {
      "by": "teacher uuid",           // the signed-in teacher who approved this content
      "at": "…",                      // server clock
      "verdict": "verified",          // the verdict the approval was recorded for
      "contentFingerprint": "…",      // the exact content the approval covers
      "signature": "…"                // HMAC over row id, fingerprint, verdict, reviewer and moment
    }
  }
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
- **Answer confirmation is its own action (Server Mode review).** A key the teacher rewrites while
  reviewing a CMQ package is confirmed through a route of its own —
  `POST /workspaces/:workspaceId/cmq-reviews/:reviewId/answers/:draftKey/confirm` — never through
  the approval, because approving a question's content says nothing about its answer. The server
  validates the draft with the same pipeline the approval and import use, requires the draft to be a
  rewritten one (`sourceProvenance: "teacher_confirmed"`), and stores one row in
  `cmq_answer_confirmations` per review session and draft: the review id, the workspace, the teacher
  id taken from the session, the draft key, the SHA-256 of the normalized answer key
  (`answerKeyFingerprint`), the SHA-256 of the whole reviewed content (`approvalContentHash`), the
  server clock, and an HMAC `signature` over all of them under the `cmq-answer-confirmation-v1`
  domain label. The row is read from storage at both trust boundaries — teacher approval and final
  import — matched field by field against the draft being submitted and only then signature-checked,
  so a request body can never supply one. Both fingerprints are part of the record, so an answer or a
  content edited after the confirmation no longer matches it, and a record from another session,
  another draft or another teacher proves nothing. Approval is refused (422) until the confirmation
  exists, the import re-checks it independently, and a successful import re-signs the confirmation
  over the new question row (exactly like an answer rewritten on a stored question) before consuming
  the review-time row with the approval. An import never authorizes itself from a confirmation it
  read before it took the session lock: the records are read again inside the import transaction,
  under `pessimistic_write` and under the session lock it already holds, re-validated against the
  locked review and the exact validated payload, and only those records are re-signed onto the new
  rows. A confirmation that a concurrent `confirm` request replaced while the import waited is
  therefore refused (422) instead of used, and the refused import writes no question and consumes
  neither the approval nor the replacement — the reverse order is covered too: a confirmation that
  arrives after the import holds the session lock finds the session closed and changes nothing
  (`backend/src/test/cmq-answer-confirmation-race.test.ts`). The action is audited as
  `cmq.answer_confirmed` on the review session. Offline there is no server to record it against:
  the teacher's own edit in their own workspace sets the local `answerConfirmed` flag, and
  `applyDraftPatch` clears it on any later answer edit in both modes, so a confirmation never
  outlives the key it was given for.
- **The grounding result is the server's own measurement (legacy).** `sourceEvidence` is written by the
  server, from the document it extracted itself when a review named one
  (`backend/src/modules/questions/cmq-source-verify.ts`):
  the document id, the SHA-256 of the exact bytes, the extraction status, the page count, the page
  and excerpt behind the text, every option, the answer and the explanation, the reason codes, and
  the fingerprint of the content it was computed for. A package, a create body or an edit body can
  never supply one — `sanitizeCmqProvenance` reads it back only from storage, and a malformed block
  is dropped rather than partly kept.
- **The fingerprint is what an approval is bound to.** `contentFingerprint` is a SHA-256 over
  everything a teacher can edit (text, options, the answer, points, the explanation, images) and
  nothing about its provenance, so it says nothing about where the question came from and
  everything about *what* was reviewed. It is recomputed from the stored payload before a question
  may join an exam, so a row edited after it was verified no longer matches.
- **Approvable is not approved.** `sourceEvidence.approval` is the teacher's explicit approval of
  exactly that content: who approved it (`by`, from the session), when (the server clock), the
  verdict it was recorded for, the fingerprint it covers, and an HMAC `signature` binding all of
  that to the question's own row id (§10). It is written only when the question is complete
  (`missingMandatoryFields` empty) and the server can sign it — never because a document matched
  or a verdict said so. Three routes write it: the import of a reviewed package, from the
  approval row it has just re-verified against the validated content; an explicit re-approval of
  a stored question (`PATCH /questions/:id` with `approveSource: true`, refused outright while a
  mandatory field is missing); and the bank review decision (`POST /questions/:id/review` with
  `approved`, which refuses an incomplete question the same way). No request body can supply
  one. The audit trail names each one: an import records `questions.imported` with
  `{ count, reviewId }`, so the session the approvals came from is identified; a re-approval
  records `cmq.question_approved` with the teacher's decision and the fingerprint it was given for;
  and a bank review decision records `cmq.question_reviewed` with the decision.
- **An approval does not survive a change.** An edit that rewrites any content field produces a
  different fingerprint, so the approval is not carried onto the stored evidence
  (`carryContentApproval`) and the question has to be approved again; a stored approval whose
  fingerprint does not match the evidence it sits on is dropped on read
  (`normalizeContentApproval`), so it authorizes nothing.
- **The approval is outside the hash that authorized it.** The import approval hash deliberately
  excludes `sourceEvidence.approval` (`hashedEvidence` in
  `backend/src/modules/questions/cmq-import-approval.ts`), so recording the approval at import can
  not change the hash that verified it. Everything else in the evidence — the verdict, the
  document, the file hash, the fingerprint and the reasons — stays covered.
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
- **A backup can not forge an approval.** The teacher's content approval is signed with the same
  server key under its own `cmq-approval-v1` label, over the question's row id, the content
  fingerprint, the verdict, the reviewer and the moment. A workspace restore keeps an approval only
  when that signature verifies against the row it is restored to and the content it names; an
  unsigned, re-signed, hand-edited or re-targeted record is dropped while the verdict, the evidence
  and `sourceProvenance` are preserved — the question restores as *approvable*, not approved, and
  the exam routes refuse it until a teacher approves it again. A genuine export/import round trip
  keeps the approval with its original reviewer and moment, records it in the audit trail as
  `cmq.question_source_approval_restored` (the restoring manager is the actor, the original
  reviewer and fingerprint are in the metadata) inside the same transaction as the insert, and a
  re-import of a row that already exists records nothing. A backup exported before approvals were
  signed therefore needs one re-approval per question: its approval can not be told apart from a
  forged one. A restore never turns a question into an approved one on its own, and a forged
  approval never produces an approval event.
- **The exam gate proves the approval, not just its shape.** Every path that attaches a question to
  an exam — create, update, duplicate, publish and the shared-bank receipt — recomputes the verdict
  with the question's own row id and keeps the approval only when `cmq-approval-v1` verifies against
  it: the row id, the content fingerprint, the verdict, the reviewer and the moment (`approvalProven`
  in `backend/src/modules/exams/exam-question-policy.ts`). An approval whose signature is missing,
  altered, or was issued for another row — a copy, a backup of a different row, a hand-written
  payload — is treated as no approval, so a `needs_review` question stays `needs_approval` and the
  exam request is refused. A copy never inherits the source row's approval (`carryCmqProvenance`),
  so the receiving workspace's teacher approves the received question again.
- **No key, no confirmation.** If no usable signing key is configured (nothing at all, or a
  dedicated key that is present but shorter than 32 characters — which is never silently replaced
  by another secret) the server issues no confirmation: the answer edit is still saved, the answer
  state and `sourceProvenance` stay as they were, no audit event is written, and the response
  carries the `CMQ_CONFIRMATION_UNAVAILABLE` warning. An unsigned `teacher_confirmed` record would
  look verified while proving nothing, so it is never stored. The same key signs content approvals:
  without it an import still stores the question but records no approval and warns
  `CONTENT_APPROVAL_UNSIGNED`, and an explicit re-approval (`approveSource: true`) is refused with
  the approval-unavailable message instead of silently approving nothing.
- **Rotation is safe.** Signatures made before a rotation keep verifying while the old root secret
  is listed in `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS`; new confirmations are always signed with the
  current key. A rotation that drops the old root without that list does not corrupt anything — the
  affected confirmations simply become unprovable and restore as `unknown`. See
  `docs/ENVIRONMENT-VARIABLES.md`.
- **Source facts are immutable.** A teacher editing text, options, answers, points or taxonomy
  carries the block over untouched; the original measurement, the package identity and the import
  moment are never rewritten.
- **Auto-grade mode is the default and is server-bound.** The prompt card's option «تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار» (`autoGradeOnly`) starts enabled, and the review is opened with `autoGradeOnly: true`. The server persists that choice on `cmq_import_reviews.auto_grade_only`; it is not read again from the approval or import request. The allowed package types are exactly the six the live grader scores — `single_choice`, `multiple_select`, `true_false`, `fill_blank`, `matching`, `numeric`; `short_answer` and `essay` are refused. Both the approval endpoint and the final import endpoint enforce it server-side (`assertAutoGradeOnlyDraft`), the shared review rule (`CM.CMQ.isAutoGradableDraft`, `AUTO_GRADABLE_TYPES`) refuses the same two types before the request is sent, and the offline import workspace applies the identical rule at approval (`setApproval`) and at the bank door (`commitApproved`). The gate also refuses an answer whose provenance is `unknown` — or missing, which means the same: `autoGradeAnswerTraceable` accepts only `explicit`, `inferred` and `teacher_confirmed` backed by the server's own signed answer confirmation for that review session, draft, answer and content, decided on the server's sanitized block plus the stored record — never on the claim in the request. A body that carries only `provenance: "teacher_confirmed"` (or the same claim in `sourceProvenance`, with or without a self-made `confirmation`) is refused with HTTP 422 at both endpoints, so neither can be talked past the browser's check. Unchecking the option keeps every source question type — essays and short answers stay for manual marking — and the ordinary review path is preserved for existing sessions and clients (`false`).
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

CMQ 1.0.0 is the original data contract. CMQ 3.0 is the current one: the prompt
(`CM.CMQ_PROMPT.version`, `3.0.7`) produces a package that declares `schemaVersion` `1.1.0`,
and `CM.CMQ.SCHEMA_VERSION` / `CM.CMQ_PROMPT.schemaVersion` are the single source of truth in
code — the prompt reads the package version from the reader's constant, so the two can not
disagree.

| Version | Adds | Consumer behaviour |
| --- | --- | --- |
| `1.0.0` | the base format | read with the wider 2–8 option rule and a single-boolean `true_false` |
| `1.1.0` (CMQ 3.0) | grouped true/false statements, the strict option counts, quarter marks, the exact 20-point total | held to §5.1/§5.2 and §8.1; a violation rejects the package |

## 12. Data integrity, retention and rollback

### 12.1 Relationships (migration `1700000004400-CmqIntegrityConstraints`)

The legacy grounding tables (source documents, review sessions, approval rows) are related by
foreign keys, so an inconsistent state is impossible
rather than merely unlikely:

| Relationship | On delete of the parent |
| --- | --- |
| `cmq_source_documents.workspace_id` → `workspaces` | `RESTRICT` — the page text is the teacher's own uploaded content, so a workspace delete may not destroy it silently; delete or quarantine those documents deliberately first |
| `cmq_source_documents.uploaded_by` → `users` | `RESTRICT` — an uploader is not hard-deleted while their documents exist (the application soft-deletes users) |
| `cmq_import_reviews.workspace_id` → `workspaces` | `CASCADE` |
| `cmq_import_reviews.teacher_id` → `users` | `CASCADE` — a review session is ephemeral (it expires on its own) |
| `cmq_import_reviews.source_document_id` → `cmq_source_documents` | `SET NULL` — the session stays readable and grounds nothing, which is the honest state |
| `cmq_import_approvals.review_id` → `cmq_import_reviews` | `CASCADE` — an approval has no meaning without the session that issued it |
| `cmq_import_approvals.workspace_id` → `workspaces` | `CASCADE` |
| `cmq_import_approvals.teacher_id` → `users` | `CASCADE` |

Rows that would violate a constraint are repaired before it is added, and nothing is deleted
before it is archived:

- **lossless repair.** A review that names a document which no longer exists simply loses that
  reference — its teacher, its approvals and its other facts are untouched. The pass runs before
  the quarantine and again after it, so a session that named a document the quarantine removed is
  not left dangling either, exactly what the `SET NULL` key enforces from then on.
- **quarantine, never a silent delete.** Every other orphan — an approval without its session,
  workspace or teacher; a review without its workspace or teacher; a document without its
  workspace or uploader — is copied whole into `cmq_orphan_archive` and only then deleted. The
  archive row keeps the table name, the row id, a short reason code (`workspace_missing`,
  `teacher_missing`, …), the full row as `jsonb` (including a document's extracted page text) and
  `quarantined_at`. `UNIQUE (table_name, row_id)` with `ON CONFLICT DO NOTHING` means a re-run
  archives nothing twice.
- **no unarchived content is destroyed, and no valid row is touched.** A `RAISE NOTICE` per table
  reports how many rows this run quarantined, and a defensive check before the constraints are
  added stops the migration if any orphan of the seven kinds somehow survived the pass (the
  archive already holds what was quarantined). A row is only quarantined when the parent it
  requires is already gone.

The indexes the migrations create are declared on the entities (`cmq_source_documents_owner_idx`,
`cmq_import_reviews_owner_idx`, `cmq_import_reviews_expiry_idx`,
`cmq_import_reviews_source_document_idx`, `cmq_import_approvals_owner_idx`), so the entity
metadata and the migrated schema describe the same table. The one exception is
`cmq_orphan_archive_table_idx`, which indexes the archive this migration creates: the archive is a
migration-owned table with no entity behind it, and it is retained evidence of what past runs
quarantined.

Rolling back this migration drops the eight foreign keys and nothing else: the archive is never
dropped, and `cmq_import_reviews_source_document_idx` stays because its column belongs to migration
`1700000004300` (which remains applied) and the entity metadata declares the index.

### 12.2 Rolling back the source-document migration (`1700000004300`)

The source-document tables are legacy machinery: nothing in the approval flow writes to them or
reads them, and dropping them would not change what a teacher may approve. They still hold the
only copy of the text the server extracted from files teachers uploaded — a question row does
not contain it, so it can not be rebuilt — and the migration's `down()` therefore still refuses
to run while any document or any review reference exists:

```
Refusing to roll back the CMQ source-document migration: it would permanently delete N uploaded
source document(s) and the extracted page text of M review session(s) …
```

A refused rollback changes nothing (it runs in the migration's own transaction). To roll back
deliberately:

1. **Back up first.**
   `pg_dump --table=cmq_source_documents --table=cmq_import_reviews --data-only <database> > cmq-source-documents-backup.sql`
2. **Acknowledge the loss**, for the session or the database:
   `ALTER DATABASE <database> SET cmq.allow_destructive_rollback = 'on'` (or
   `SET cmq.allow_destructive_rollback = 'on'` on the session that runs the rollback).
3. Run the rollback. Rolling forward again re-creates the schema.
4. **Recovery:** restore the dump into the same schema after re-running the migrations up. Rows
   keep their own uuids, so every document and review returns to its original place.

A database with no CMQ rows (a fresh install, or a throwaway test database) rolls back without
the acknowledgement, exactly as before.

## 13. Where the policy lives (for a reviewer)

| Concern | Code |
| --- | --- |
| mandatory-field rule and the shared approval decision | `src/core/cmq.js` (`missingMandatoryFields`, `isTeacherApprovable`) |
| server extraction, hashing, storage (legacy) | `backend/src/modules/questions/cmq-source-documents.service.ts` |
| verdict computation (legacy, not a gate) | `backend/src/modules/questions/cmq-source-verify.ts` |
| approval content hash and content fingerprint | `backend/src/modules/questions/cmq-import-approval.ts` |
| approval / import enforcement | `backend/src/modules/questions/questions.controller.ts` |
| exam attachment and publishing enforcement | `backend/src/modules/exams/exams.controller.ts`, `backend/src/modules/exams/exam-question-policy.ts` |
| bank publication gate | `backend/src/modules/questions/cmq-bank-gate.ts` |
| shared-bank publication and receipt | `backend/src/modules/shared-exams/shared-exams.controller.ts`, `backend/src/modules/shared-exams/copy.ts` |
| stored evidence shape | `backend/src/modules/questions/cmq-provenance.ts` |
| relationships and rollback | `backend/src/database/migrations/1700000004300-CmqSourceDocuments.ts`, `1700000004400-CmqIntegrityConstraints.ts` |

## 14. The question registry (migration `1700000004500`)

Everything above describes what the server *proves* about a question it imported. This section
describes the record of **what a question is**, which is a different question and used to be
answered the wrong way.

### 14.1 Why the payload is not the authority

Until this migration, "is this question CMQ?" was answered from the question's own payload: a
`cmq` key meant CMQ, and its absence meant ordinary. That is fail-open. The payload is editable
JSON, and every one of these paths could remove the key:

- an edit body (`PATCH /questions/:id`),
- a workspace backup file, which is JSON a workspace manager can write,
- a restore (`POST /workspaces/:id/import`),
- a copy or a shared-bank receipt,
- a moderation or admin path,
- a direct statement.

A single removed key turned a source-grounded question into an ordinary one, and the exam route
then had no reason to apply the CMQ gate at all. Removing one field was the whole attack.

### 14.2 Classification

`cmq_question_registry` holds one row per `(workspace_id, question_id)`. The workspace is part
of the key because a workspace backup keeps the ids it exported, so the same question id can
legitimately arrive in a second workspace as a separate instance.

| Classification | Meaning | Exam attach | Exam publish |
| --- | --- | --- | --- |
| `cmq` | came from a CMQ source | full CMQ gate (§7.2) | full CMQ gate |
| `ordinary` | the server created it through the ordinary path | bank rules only | bank rules only |
| `legacy_unclassified` | no evidence either way | allowed, so a draft can be built | **refused** |

`legacy_unclassified` is what a pre-registry row with no marker, a question restored from an
unsigned backup, or a row written by something other than this server looks like. It is
**not** ordinary, and it is not CMQ: it is unknown, and an unknown question does not become
exam content for students.

### 14.3 Trust order

`effectiveClassification()` in `backend/src/modules/questions/cmq-question-registry.ts` is the
only decision point:

1. a row whose HMAC signature verifies, in this workspace, not tombstoned, is the authority;
2. a signed `ordinary` row whose payload still carries a `cmq` key is a contradiction and
   resolves **against** the row (treated as `cmq`);
3. anything else — no row, an unsigned row, a tombstoned row, another workspace's row — falls
   back to what the payload can justify, which is `cmq` (marker present) or
   `legacy_unclassified` (marker absent). It is never `ordinary`.

Rule 3 is why a hand-written registry row buys nothing: the migration back-fills rows from SQL,
where no signing key is available, so it leaves them unsigned, and the application treats them
exactly like a missing row until a server process signs them.

### 14.4 Signature and canonicalization

The signature is `HMAC-SHA256` over `canonicalJson([...])` of the label `cmq-registry-v1`, the
question id, workspace id, classification, classification source, source document id, source
document hash, content fingerprint, review status and schema version.

- **Canonicalization.** `backend/src/common/canonical-json.ts` is the single canonical form used
  by every CMQ digest — the content fingerprint, the approval content hash, the confirmation
  and content-approval signatures, the registry signature. It is *not* RFC 8785 JCS: numbers
  keep JavaScript's own `JSON.stringify` rendering. It sorts object keys, drops `undefined`
  values and renders array holes as `null`, so key order can never change a digest.
- **Key separation.** The registry key is derived from the deployment's CMQ root secret
  (`CMQ_CONFIRMATION_HMAC_KEY`, falling back to `NATIONAL_CODE_HMAC_KEY`) under the label
  `cmq-registry-v1`. The confirmation key uses `cmq-confirmation-v1` and the content approval
  uses its own `cmq-approval-v1` input label, so no signature is accepted where another is
  expected. `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS` is accepted for verification only, so a
  rotation does not invalidate history.
- **Comparison.** Every candidate key is compared with `crypto.timingSafeEqual` and the loop
  never short-circuits on the match.
- **Fail closed.** With no usable key, `signRegistryRow` returns `null` and `registerQuestion`
  writes no row at all. The question then stays `legacy_unclassified` and is refused at exam
  publish, rather than being silently trusted.

### 14.5 Write paths

| Path | Classification written | Source |
| --- | --- | --- |
| `POST /workspaces/:id/questions` | `cmq` if the request claimed CMQ origin, else `ordinary` | `server_create` |
| `POST /workspaces/:id/questions/import` (CMQ bulk import) | `cmq` | `import` |
| `POST /questions/:id/duplicate` | the source row's classification | `copy` |
| `POST /workspaces/:id/questions/from-shared/:id` | the source row's classification | `copy` |
| shared-exam receipt (`copyExamFromSnapshot`) | `cmq` if the copied payload carries a block, else `ordinary` | `copy` |
| `POST /workspaces/:id/import` (backup restore) | `cmq` if the restored payload carries a block, else `legacy_unclassified` | `restore` |
| `POST /workspaces/:id/questions/classify-legacy` | `ordinary`, only from `legacy_unclassified` | `teacher_classification` |
| migration back-fill | `cmq` if the payload carried the key, else `legacy_unclassified` | `migration_backfill` |

A request that *claims* CMQ origin is registered `cmq` even when its block was unusable. A claim
the server could not read must not be laundered into an ordinary question.

### 14.6 Where the gate reads it

| Decision | Code | Registry-aware |
| --- | --- | --- |
| attach a question to an exam (create/update/duplicate) | `exams.controller.ts` → `validatedRows(..., 'draft')` | yes |
| publish an exam | `exams.controller.ts` → `validatedRows(..., 'publish')` | yes |
| publish a question to the question bank | `questions.controller.ts` → `assertBankPublishable` | yes |
| moderation restore / admin share | the same `assertBankPublishable` | yes |
| publish an exam to the shared exam bank | `shared-exams.controller.ts` | yes |

The classification is read inside the same transaction, under the same row locks, as the write it
authorises, so a concurrent edit can not slip between the decision and the act.

### 14.7 Deletion and tombstones

The registry has **no foreign key to `questions`**, deliberately: `ON DELETE CASCADE` would let
a question delete destroy the only independent record of what it was.

- a `BEFORE DELETE` trigger on `questions` marks the registry row `tombstoned` with the moment
  and `question_deleted` as the reason;
- a guard trigger on `cmq_question_registry` refuses to delete a row that is not tombstoned,
  refuses to change the row's question or workspace identity, and refuses to downgrade a `cmq`
  classification to anything else.

### 14.8 Back-fill and rollback

`up()` back-fills in one statement and deletes nothing: `cmq` where the payload still carries the
key, `legacy_unclassified` everywhere else, `ON CONFLICT DO NOTHING` so a re-run never touches a
row the application has already classified. It then `RAISE NOTICE`s the three counts.

`down()` drops the triggers and the table and does **not** refuse, because the registry is a
*derived* record: re-applying `up()` rebuilds every row from the payloads exactly as the back-fill
would (`cmq` where the marker is still there, `legacy_unclassified` everywhere else), so a rollback
and a re-apply is a safe round trip and loses no security property — an unknown row is refused at
publish either way. What it discards is the *decisions* the application recorded (a teacher's
`classify-legacy` answer, the tombstones of deleted questions); those are in the audit log. Copy
the table first if its exact contents matter:

```
pg_dump --table=cmq_question_registry --data-only <database> > cmq-registry-backup.sql
```

### 14.9 What this does not do

- It does not sign workspace backups. A `cmec-server-backup` file is still unsigned JSON, so
  this work makes a tampered restore **harmless** (the restored question is `legacy_unclassified`
  or `cmq`, never silently ordinary, and is refused at publish) but it does not make a tampered
  restore **detectable**. See `docs/CMQ_THREAT_MODEL.md` §4.
- It does not stop a database owner. See the threat model.

### 14.10 Tests

```
backend/src/test/cmq-question-registry.test.ts   the registry, its signature and the gate
backend/src/test/cmq-exam-policy.test.ts         the CMQ gate at attach, edit, duplicate, publish
backend/src/test/cmq-provenance.test.ts          provenance, confirmations, backup/restore
backend/src/test/cmq-import-approval.test.ts     approval → import
```

## 15. Grading a CMQ 3.0 exam

### 15.1 Automatic grading

| Question | Credit |
| --- | --- |
| `mcq` | the whole mark, or zero |
| `multi` | the whole mark only for the exact set, or zero (all-or-nothing) |
| `tf`, single boolean | the whole mark, or zero |
| `tf`, grouped statements | the sum of the statements answered correctly; a blank statement earns nothing and never removes another statement's credit |
| `matching` | proportional credit per correct pair, rounded to the nearest quarter |
| `numeric` | the whole mark inside the tolerance, or zero |
| `fill` / `short` | the whole mark for an accepted answer, or zero |
| `essay` | never automatic — the teacher marks it |

Every automatic mark is a whole quarter, so a total built from them is one too. A question
with no usable answer key is `requiresManual` instead of being guessed.

A grouped question's mark is the sum of its statements, rounded to a whole quarter and capped
at the question's own mark as the snapshot froze it — so a legacy snapshot whose statement marks
are not quarters still produces a quarter, and no set of statement marks can earn the question
more than it is worth. The server and the offline app run the same engine
(`src/core/grading.js`, loaded by the API through `src/shared/engine.ts`); the pieces around it
— the frozen snapshot and the teacher's adjustment — are compared directly in
`backend/src/test/cmq-grading-parity.unit.test.ts`.

### 15.2 Teacher score adjustment

A teacher may adjust **any** question's mark, an automatically graded one included, as long
as the value is a whole quarter between zero and the question's own mark. The automatic result
is never overwritten: it stays on `autoEarned`, the adjustment is stored in `teacherScore`,
and `earned` (the mark the attempt totals) follows the adjustment. The adjustment also records
`adjustedAt` / `adjustedBy`, so a released mark can always be told apart from the machine's.

A grouped true/false question is adjusted statement by statement (`statements: { "s-3": 0.25 }`);
its own mark is recomputed from the statements' earned marks, rounded to a whole quarter and
capped at the question's mark, and each statement keeps its automatic mark beside the adjusted
one. An id the question does not have is refused rather than dropped, and a single number for
the whole question is refused too (`این سؤال گزاره‌به‌گزاره تصحیح می‌شود`): a row whose mark
disagreed with the statements it is made of would make the sheet and its statements contradict
each other. The offline app applies the same rules (`src/core/grading.js`), so a teacher sees one
behaviour in both workspaces.

Only a number, or the digits a form sends as text, is a mark: a boolean or an array is refused
instead of being coerced, so a stored mark is always the one the teacher wrote.

A **finalized** sheet is closed to both grading routes. The check runs on the locked row inside
the transaction, so a sheet finalized (and possibly released) a moment earlier cannot be edited
underneath its published result; the teacher reopens it first (§15.5).

Routes (`backend/src/modules/attempts/grading.controller.ts`):

```
PATCH /submissions/:attemptId/grade                        whole-sheet batch (existing)
PATCH /submissions/:attemptId/questions/:questionId/score  one question: { score } or { statements }
```

Analytics reads the adjusted mark for a released attempt, so a report and a student's sheet
always agree.

### 15.3 Transaction, locking and the audit trail

Every answer-sheet write goes through `writeSheet()` in
`backend/src/modules/attempts/attempts.service.ts`; `grade`, `adjustQuestionScore`, `finalize`
and `reopen` all use it and nothing else writes a mark:

- one database transaction reads the grading record `FOR UPDATE`
  (`setLock('pessimistic_write')`), and the callback sees **the locked row**, not the row the
  request read before taking the lock;
- the mark and its audit row are written in that same transaction, through
  `AuditService.record(input, tx)`. If the audit insert fails, the whole transaction rolls back
  and the stored mark is exactly what it was — a mark that commits always has its history, and
  a save whose history cannot be written leaves no mark behind;
- two saves of the same sheet serialise on the row lock, so the second one starts from the
  first one's marks instead of a stale copy: no lost update on the same question, and two
  statement adjustments of one grouped question both survive;
- `finalize` and `reopen` decide on the locked row's status, so a second, simultaneous
  `finalize` (or `reopen`) is a no-op instead of a second transition;
- automatic grading of a submitted attempt (`gradeAttempt`) claims the attempt with a
  conditional `UPDATE ... WHERE status = 'in_progress'`, so only one concurrent submit grades,
  and the grading record is written in that same transaction.

What the trail carries for a mark: `previousEarned`, `earned` and `teacherScore` on the row,
and `previousEarned`/`earned` per statement that moved. The teacher is the event's
`actor_user_id` and the moment its `created_at`; nothing is taken from the request body.
Whole-sheet saves record `grading.saved`, one-question saves `grading.question_adjusted`, a
note-only save `grading.feedback_saved`, and the state changes `grading.finalized`,
`grading.reopened` and `result.released`.

No other route changes a mark. `release` copies a finalized sheet's marks into the published
payload and writes its own audit event; it does not edit the sheet, so it stays outside
`writeSheet`. It is therefore not serialised against a `reopen` that runs in the same instant:
the teacher flow finalizes and then releases, and a `release` on a sheet that is no longer
finalized is refused by the status check it makes before publishing.

### 15.4 The teacher's note (feedback)

- **Text only.** A note is a string; a number, boolean, array or object is refused instead of
  being turned into a note.
- **2 000 characters**, enforced by the API and by the grading dialog with the same rule: a
  longer note is refused, never silently cut short. Both sides count JavaScript `.length`, so
  they agree on Persian half-space (ZWNJ, one unit) and on emoji (two units).
- **Audited, without its text.** Creating, editing and clearing a note are each recorded with
  the operation (`created` / `updated` / `cleared`), the previous length and the new length.
  The note's text is never copied into the audit trail: a note is a teacher's remark about a
  named student's work, and duplicating it into a second table spreads personal data for no
  audit value.
- **Not disclosed before release.** The note lives on the sheet's rows and reaches the student
  only inside a released result payload; the student routes read only a non-withdrawn published
  result (§15.5).
- **Safe to display.** Every surface renders it as text (`text:` / notice body), never as
  markup, so a note cannot inject HTML or script.

### 15.5 What the student sees, and when

After release the result sheet carries the score, the total, the percentage, each question's
earned mark and points, the student's own answer, the answer key (when `releaseAnswers` allows
it), the explanation (when `releaseExplanation` allows it), the teacher's note, and — for a
grouped true/false question — every statement with its text, the student's answer, whether it
was right and the mark it earned on its own, so the question's total is readable from its
parts.

Before release the student route answers `released: false` with no score, no key and no note.
Reopening a finalized sheet **withdraws** the published result (`withdrawn_at`) rather than
deleting it, so the student stops seeing the old marks while the teacher edits; finalizing and
releasing again refreshes the same row in place.

### 15.6 Review drafts: what is and is not saved

Review edits in the CMQ workspace live in the page's memory only. There is **no** server-side
draft store and no local storage, so nothing survives a reload:

- while the session differs from the saved state, the card shows an unsaved badge and the
  session summary counts the unsaved questions;
- leaving with unsaved edits — an in-app navigation, a panel switch, a reload or a tab close —
  raises a warning first; the warning does not save anything, and continuing discards the edits;
- a question counts as approved only when the **server** returns the approved state with the
  content hash it stored; a local draft is never treated as approved.

Durable draft recovery would need a server-side draft table scoped to the workspace and the
teacher, storing the same content hashes the approval uses. It is **not** implemented in 3.0
and is proposed as separate future work; no temporary or unsecured local storage is used in its
place.

### 15.7 Tests for this contract

```
tests/cmq-3.0-contract.test.js                   option rules, grouped statements, quarters, 20 points
tests/cmq-statements-policy.test.js              the 3–6 bound, re-spreading, stable ids, grading parity
tests/cmq-import-statements.test.js              grouped statements through the offline import path
tests/cmq-import-grouped-tf-strict.test.js       the grouped rule measured on a 1.1.0 package: 3–6,
                                                 boolean answers, question-level provenance, no
                                                 question-level answer.value, and 1.0.0 compatibility
tests/cmq-package-paths.test.js                  ZIP paths, and the exam-batch container report
tests/cmq-prompt.test.js                         both prompt modes, the shared grouped rule, the batch
                                                 contract and the prompt version
tests/statement-editor-ui.test.js                the bank form and the exam builder: create, save, reopen,
                                                 edit text/answer/mark, save again, reopen again
tests/scoring.test.js, tests/cmq-score-allocation.test.js   quarter marks and rebalancing
tests/grading.test.js                            automatic grading, partial credit, adjustments
backend/src/test/cmq-grading-parity.unit.test.ts one input set through the server path and the
                                                 offline engine: snapshots, automatic marks, adjustments
backend/src/test/cmq-dedup-statements.unit.test.ts, backend/src/test/dedup.test.ts
                                                 the content hash includes statements; the scan keeps
                                                 different grouped questions apart
tests/e2e/manual-score-adjustment.test.js        real HTTP: quarters, statements, concurrent saves,
                                                 finalized-sheet lock, audit-failure rollback
tests/e2e/grading-feedback.test.js               note bounds, audit without text, release visibility,
                                                 statement-level result
```
