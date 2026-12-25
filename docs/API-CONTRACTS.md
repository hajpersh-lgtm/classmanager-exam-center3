# API contracts — examination module

The standalone app has no server. These contracts define the HTTP surface the examination
module will expose when it becomes part of ClassManager Next, and the exact shapes the
current domain already produces, so the client can be pointed at a server without rewriting
the views.

## 1. Conventions

- Base path: `/api/v1`. JSON only, `charset=utf-8`.
- Auth: session cookie (`HttpOnly; Secure; SameSite=Lax`) or `Authorization: Bearer <token>`
  for service-to-service calls.
- Every response carries `X-Request-Id`; errors never include stack traces.
- Ids are opaque strings; clients must not parse prefixes.
- Timestamps: ISO-8601 UTC. Numbers are JSON numbers (not Persian-digit strings).
- Optimistic concurrency: mutating requests send `If-Match: <revision>`; a mismatch returns
  `409 CONFLICT`.

### Error envelope

```json
{ "error": { "code": "FORBIDDEN", "message": "این عملیات برای دانش‌آموز دیگری مجاز نیست.",
             "details": null, "requestId": "…" } }
```

Codes: `VALIDATION_FAILED` (HTTP 422), `NOT_FOUND`, `DUPLICATE`, `IN_USE`, `FORBIDDEN`, `UNAUTHORIZED`,
`CONFLICT`, `CONFIRM_REQUIRED`, `INVALID_BACKUP`, `STORAGE_QUOTA`, `RATE_LIMITED`, `INTERNAL`.

## 2. Authentication

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/teacher/login` | Email + password. Sets the session cookies. |
| POST | `/auth/student/login` | National code + password **only**; the retired username and workspace+code+PIN shapes answer `401`. Sets the session cookies. |
| POST | `/auth/logout` | Revokes the session. |
| GET | `/auth/session` | `{ user: { id, role, workspaceIds } }` or `401`. |
| POST | `/auth/refresh` | Rotates the session token. |
| POST | `/auth/password/forgot` | Sends a single-use recovery token. |
| POST | `/auth/password/reset` | Consumes the token, rehashes the password. |

Login responses are rate limited (`429 RATE_LIMITED`) after N failures per account and IP.

## 3. Identity and membership (owned by the platform)

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/workspaces` | Workspaces the caller belongs to. |
| GET | `/workspaces/{id}/memberships` | Members and roles. |
| GET | `/workspaces/{id}/classes` | Classes: `{ id, name, grade, subject, studentCount }`. |
| GET | `/workspaces/{id}/students` | Active members only: `{ id, workspaceId, classId, code, username, fullName, status, nationalCode, nationalCodeMasked, hasNationalCode, enrollmentId, hasPhoto, photoUpdatedAt }`. |
| POST | `/workspaces/{id}/students` | `{ fullName, classId, password, username? \| nationalCode?, code? }`. A class is required; a taken national code (student or teacher) answers `409` without revealing the owner. |
| PATCH | `/students/{id}` | Partial: `fullName, classId?, username?, nationalCode?, status?`. `classId` can never be cleared; `status` is `active`/`inactive`; a national-code change is refused for a shared identity unless the caller owns it. |
| DELETE | `/students/{id}` | Removes only this membership (`removed`); the global account, attempts, answers, grades and games stay. |
| POST | `/students/{id}/credentials/reset` | `{ password }`. Only the workspace that owns the identity; revokes every open student session. |
| PUT | `/students/{id}/photo` | Manager only; `{ original: { data: <base64 or data URL> } }`. The bytes are validated from the container structure, then decoded and re-encoded on the server into a 512×512 WebP profile copy and a bounded (≤1600 px) full-frame reference copy; EXIF/GPS and every other metadata block is dropped. A `standardized` part from an older client is ignored. Refused with 422 when the bytes are not a real JPEG/PNG/WebP image, are corrupt, exceed the size or pixel limits, or cannot be decoded — nothing is stored in that case. |
| GET | `/students/{id}/photo` | Any active member of the workspace; `?variant=standardized` (default) or `?variant=original` (the bounded reference copy); `image/webp`, `Cache-Control: private, no-store`. No public URL. |
| DELETE | `/students/{id}/photo` | Manager only; removes the stored image. |
| GET | `/students/{id}/profile` | Any active member: the student shape plus `className, workspaceName` and `academic: { attempts, submitted, graded, averagePercent, lastAttemptAt }`. |
| GET | `/classes/{id}/students` | Roster for one class. |

Membership lifecycle (`student_enrollments.status`): `pending` (join request, no access),
`active` (the only state that grants access), `rejected` (declined request, may be retried with
a fresh invite), `inactive` (account switched off by a teacher; the row survives so the same
teacher can switch it back on), `removed` (membership cut; only a new invitation brings the
student back).

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/workspaces/{id}/invites` | `{ classId?, expiresInHours?, maxUses? }`. A class is required: the given one, or the only active class; several classes without `classId` answer `422`. |
| POST | `/student/enrollments/redeem` | `{ code }` — creates or revives the `pending` request in the invite's class. |
| POST | `/workspaces/{id}/enrollments/{enrollmentId}/approve` | `{ classId? }`; the class rule is enforced again at approval. |
| POST | `/workspaces/{id}/enrollments/{enrollmentId}/reject` | Declines the request (`rejected`). |
| POST | `/workspaces/{id}/enrollments/{enrollmentId}/remove` | Cuts the membership (`removed`). |

The examination module **consumes** these; it never creates a parallel identity system.
`studentId` is the platform id and is the only student identifier used in exams, attempts
and submissions.

## 4. Examination domain

All paths are scoped to the caller's workspace; authorization is re-checked server-side.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/questions` | Filters: `subject, grade, chapter, topic, type, difficulty, skill, search, page`. |
| POST | `/questions` | Validated by the same rules as `schema.validateQuestionDraft`. |
| PATCH | `/questions/{id}` | Bumps `version`; never mutates exam snapshots. |
| DELETE | `/questions/{id}` | Blocked when referenced? Snapshots survive regardless. |
| GET | `/exams` | Teacher projection (includes key). |
| POST | `/exams`, `PATCH /exams/{id}` | Questions are snapshots; `totalScore` recomputed server-side. |
| POST | `/exams/{id}/publish`, `/archive` | Publish validates questions and score consistency: the total must be exactly 20 in whole 0.25 marks, otherwise 422 with the named issues (§4.3). |
| POST | `/exams/{id}/score-plan` | Read-only: the current total, the issues, and the question marks that would reach 20 (empty when the marks cannot be rescaled). The teacher applies the proposal through the normal exam update, then publishes (§4.3). |
| GET | `/exams/{id}/preview` | **Student projection** (`toStudentExam`). |
| GET | `/assignments` | Filters: `examId, classId, active`. |
| POST | `/assignments`, `PATCH`, `DELETE` | Window, duration and navigation rules: §4.2. Delete deactivates an assignment that was attempted. |
| GET | `/assignments/{id}/stats` | `{ studentCount, started, submitted, graded, pending, completion }`. |
| POST | `/student/assignments/{id}/start` | Student starts or resumes; returns `{ attempt, resumed }`. Refused before `starts_at` and at or after `due_at`. |
| GET | `/attempts/{id}` | Student projection + `remainingSeconds`. |
| PUT | `/attempts/{id}/answers/{questionId}` | Idempotent save; returns `{ savedAt, value }`. |
| POST | `/attempts/{id}/submit` | Idempotent; duplicate returns the same submission. |
| GET | `/student/assignments` | Active assignments for the signed-in student. |
| GET | `/student/results` | Released results only. |
| GET | `/student/submissions/{id}` | Locked until release, then answers + key + explanation. |
| GET | `/submissions/{id}` | Teacher projection (full). |
| PATCH | `/submissions/{id}/grade` | `{ scores, feedback, finalize }`; atomic validation. |
| GET | `/reports` | Filters as `buildReport`; returns `summary`, `participation`, `rows`, `questionStats`. |
| GET | `/reports/export.csv` | Formula-safe CSV (`text/csv; charset=utf-8`, BOM). |
| GET | `/backup` | Full JSON export (`cmec-backup`, `schemaVersion`). |
| POST | `/backup/validate` | Dry run: errors, warnings, counts. |
| POST | `/backup/import` | `{ mode: "merge" \| "replace", confirmReplace, payload }`. |

### 4.1 Teacher lists: pagination, ordering and totals

Every teacher list answers two ways, so an older client keeps working while the
workspace UI pages:

- **no `page`/`pageSize`** — the bare array it always returned, bounded at 1000
  rows (`LEGACY_LIST_MAX_ROWS`). It is a compatibility shape, not a complete list.
- **`?page=` and/or `?pageSize=`** — `{ items, total, page, pageSize, totalPages }`.
  `pageSize` is clamped to 100, junk values fall back to page 1 / the default 25
  instead of answering `400`.

Applies to `GET /workspaces/{id}/{members,classes,students,exams,assignments}` and
`GET /exams/{id}/submissions`. Each order ends in `id` as a tiebreaker, so it is a
total order: concatenating the pages reproduces the list exactly once, even when
many rows share a `created_at`.

`GET /workspaces/{id}/students` orders by the natural **Persian** alphabet, not by
the database's collation (which sorts Persian by code point and puts پ چ ژ ک گ
after ی). The sort key is built in SQL (`backend/src/common/persian-sort.ts`):
diacritics, tatweel and zero-width characters are dropped, ي/ى/ئ→ی, ك→ک, ۀ/ة→ه,
أ/إ/آ→ا are folded, and the 32 letters are mapped to ASCII in alphabet order and
compared under the `"C"` collation. The result is identical on PostgreSQL 16 and
18 and on any host locale, with no migration and no cluster setting to install.

`GET /workspaces/{id}/classes` adds `studentCount` (active + inactive memberships)
to each row, so the class table never needs a second, unpaginated student list.

`GET /exams/{id}/report` computes its statistics — participants, graded sheets,
sheets waiting for a manual score, released results and the average — with SQL
aggregates over **every** attempt of the exam, never over the page the teacher is
looking at. Its `rows` field is kept for older clients but is now the first page
only; `rowsPage`, `rowsPageSize`, `rowsTotal` and `rowsTotalPages` state that
explicitly. The answer-sheet table itself reads `GET /exams/{id}/submissions`
with paging, and the CSV export and "release all" walk every page.

### 4.2 Assignments: window, duration and navigation rules

An assignment carries its own window and rules, so the same exam can be given to
two classes with different opening times, durations and navigation.

`POST /workspaces/{id}/assignments`

```json
{
  "examId": "…",
  "classId": "…",
  "studentId": null,
  "startsAt": "2026-01-05T06:30:00.000Z",
  "dueAt": "2026-01-05T07:15:00.000Z",
  "durationMinutes": 45,
  "settings": { "shuffleQuestions": false, "allowPreviousQuestion": true }
}
```

- `examId` is required and the exam must be `published` in the caller's workspace
  (otherwise `422 VALIDATION_FAILED`). Exactly one target is required: `classId`
  or `studentId`; both are checked against the workspace.
- `startsAt` / `dueAt` are ISO-8601 instants; `null`, `""` or an omitted key means
  "not set". An unparsable value answers `422` (`زمان شروع واردشده معتبر نیست.` /
  `مهلت واردشده معتبر نیست.`). A start that is not strictly before the end
  answers `422` (`زمان شروع باید پیش از زمان پایان باشد.`); the same check runs
  on update against the stored value of the field the patch does not touch, and
  a database `CHECK` backs it.
- `durationMinutes` is a whole number of minutes (floored). Negative or
  non-numeric answers `422` (`مدت آزمون واردشده معتبر نیست.`); `null`/`""` means
  "follow the exam's duration".
- `settings` keeps only `shuffleQuestions` and `allowPreviousQuestion`; every
  other key is dropped instead of stored. `shuffleQuestions` is stored as
  `=== true`, `allowPreviousQuestion` as `!== false`, so both default to the
  permissive value (no shuffle, going back allowed).

`PATCH /assignments/{id}` is partial: an omitted field keeps its stored value, and
an explicit `null` clears `startsAt`, `dueAt` or `durationMinutes`. `active` is a
boolean. `DELETE /assignments/{id}` removes the row when nothing was attempted,
and otherwise only deactivates it (`{ "ok": true, "deactivated": true }`), so a
student's history is never lost; `DELETE /assignments/{id}/permanent` purges the
assignment with its attempts, answers, grading records and results and is limited
to the teacher who created it (or the platform admin).

The view returned by create, update and list:

```json
{
  "id": "…", "workspaceId": "…", "examId": "…", "examTitle": "…",
  "examStatus": "published", "duration": 45,
  "classId": "…", "className": "…", "studentId": null, "studentName": "",
  "type": "graded", "startsAt": "…", "dueAt": "…",
  "durationMinutes": 45, "durationMinutesOverride": 45,
  "settings": { "shuffleQuestions": false, "allowPreviousQuestion": true },
  "active": true, "attemptCount": 0, "canPurge": true, "createdAt": "…"
}
```

`durationMinutes` is the effective value (the assignment's own, or the exam's when
the override is `NULL`); `durationMinutesOverride` is the stored override and is
`null` while the assignment follows the exam. `duration` is always the exam's own
value, unchanged.

**Older assignments and defaults.** The three columns are nullable or defaulted,
so every assignment created before this contract keeps the behaviour it had:
`starts_at IS NULL` means the exam is open as soon as the assignment is active,
`due_at IS NULL` means no deadline, `duration_minutes IS NULL` means "use the
exam's current duration", and an empty `settings` object means "inherit the
exam's controls". On create, an omitted `durationMinutes` copies the exam's
current duration into the assignment (stored as its own value, `NULL` when the
exam's duration is 0), so editing the exam later never silently changes an
existing assignment's length.

**When the rules take effect.** `POST /student/assignments/{id}/start` resolves the
effective controls — the assignment's two keys override the exam's, the rest come
from the exam — and the effective duration (`duration_minutes ?? exam.duration`),
then freezes both on that attempt. A start before `starts_at` is refused, a start
at or after `due_at` is refused, and `due_at` stays a hard stop for a running
attempt (`expiresAt = min(startedAt + duration, dueAt)`). The shuffled order, when
enabled, is computed once at start and stored on the attempt, so a reload or a
resume shows the same order and the teacher's answer sheet keeps the published
order (`sourceOrder`). Answers and scores are keyed by the question id, never by
its position.

### 4.3 Score table, publish gate and `score-plan`

The score table is a server rule, not a form hint: an exam is publishable only
when its question marks are whole quarters (minimum 0.25), each grouped
true/false question's statements add up to its own mark, and the total is exactly
20. Draft create and update do **not** run this gate — a draft may be saved at
any total, which is what lets a teacher fix the table before publishing.

`POST /exams/{id}/publish` re-validates the attached questions and the score table
inside one transaction. A failure answers `422 VALIDATION_FAILED` with the first
issue as `message` and every issue in `details`:

```json
{ "error": { "code": "VALIDATION_FAILED",
             "message": "مجموع بارم آزمون باید دقیقاً ۲۰ باشد (اکنون ۱۸٫۵).",
             "details": { "code": "TOTAL_MISMATCH",
                          "issues": [ { "code": "TOTAL_MISMATCH", "message": "…" } ] } } }
```

Issue codes: `TARGET_INVALID`, `NO_QUESTIONS`, `MARK_NOT_QUARTER`,
`STATEMENT_NOT_QUARTER`, `STATEMENT_TOTAL`, `TOTAL_MISMATCH`. The exam stays a
draft; nothing is written. Publishing an already-published exam that has attempts
answers `409 CONFLICT`.

`POST /exams/{id}/score-plan` is read-only — it never writes. It answers the
current total, the reasons it is not publishable, and, when the marks can be
rescaled, the question points that would make the total exactly 20:

```json
{ "total": 18.5, "target": 20, "issues": [ … ], "ok": true, "message": "",
  "changes": [ { "questionId": "…", "from": 2, "to": 2.25 } ],
  "items": [ { "questionId": "…", "points": 2.25 } ] }
```

`changes` and `items` are empty when the table cannot be rescaled (`ok: false`,
`message` explains why). The teacher applies the proposal through the normal
`PATCH /exams/{id}`, then publishes. A non-draft exam answers `409 CONFLICT`
(the published snapshot never changes), and an exam without questions answers
`422`.

## 5. Projection rules (must hold on the server too)

| Endpoint | Never returns |
| --- | --- |
| `GET /attempts/{id}`, `POST …/submit` | `correct`, `acceptedAnswers`, `explanation`, `examSnapshot`, `earned`, `isCorrect` before release |
| `GET /student/*` | Another student's data, unpublished results, internal notes |
| `GET /exams/{id}/preview` | Any key field |
| `GET /reports*` | Anything for a workspace the caller does not belong to |

## 6. Integration with ClassManager Next

- **Data ownership:** identity, membership and rosters → platform. Exams, questions,
  assignments, attempts, submissions, grading → this module, keyed by `workspaceId`.
- **Auth boundary:** the platform issues the session; the module reads the identity from it
  and never stores credentials.
- **Errors:** the envelope in §1 is the only error shape; the client maps codes to Persian
  messages already present in `util.AppError`.
- **Events (optional):** `exam.published`, `assignment.activated`, `attempt.submitted`,
  `submission.graded`, delivered through the platform's queue; payload = the entity id plus
  `workspaceId`.
- **Migration:** `docs/MIGRATION.md` describes moving existing `localStorage` documents into
  these endpoints.

## 7. Client seam today

`src/core/service.js` exposes exactly the operations in §4 with the same result shapes.
Replacing `CM.Service` with an HTTP client that calls these endpoints (and keeps the same
names) is the intended migration path; no view has to change.

## 8. Teacher profile

Every route acts on the signed-in teacher's own account; no owner id is accepted from the
client. Completion (first name, last name, national code, phone) is what opens the
workspace; every professional field is optional.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/auth/me` | Owner view: identity (national code masked), professional profile, creator-page settings. |
| PATCH | `/auth/me/profile` | Partial update. `firstName, lastName, nationalCode, phone, grade, displayName, username, province, city, schoolName, jobTitle, teachingGrades[], teachingSubjects[], bio, specialties[], supportEmail, supportPhone, contactVisibility, publicEnabled, publicSlug, publicHeadline`. An omitted field keeps its stored value. |
| PATCH | `/auth/me/preferences` | `{ defaultClassId }` — the last class used, for the smart preselection. |
| PUT | `/auth/me/avatar` | `{ data: <base64> }` — the square image the browser already cropped. The server re-reads the real format and dimensions and stores that one copy privately (the original is not kept); 5 MB per file, 8 MB for this route's body. |
| GET | `/auth/me/avatar` | Image bytes, `Cache-Control: private, no-store`. |
| DELETE | `/auth/me/avatar` | Removes the stored avatar. |

`contactVisibility` is `private` by default; `supportEmail`/`supportPhone` reach the public
page only when it is `public`. A `publicSlug` must be unique and URL-safe.

## 9. Public creator page

Deliberately unauthenticated. A missing slug, a disabled page and an unpublished account all
answer the same `404 NOT_FOUND`, so the API never reveals that an account exists but chose
not to publish.

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/public/creators/{slug}` | `{ profile, items }` — curated profile (`slug, displayName, headline, bio, specialties[], grades[], subjects[], hasAvatar, contact`) and the published publications (`kind, title, summary, subject, grade, publishedAt`), newest first, max 100. |
| GET | `/public/creators/{slug}/avatar` | Avatar bytes, `Cache-Control: no-store`; `404` while the page is disabled. |

The public projection never contains a real name, national code, identity phone, private
email, school, city, workspace or student data.

### Creator content (signed-in teacher)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/creator/content` | The caller's own publications, drafts included. |
| POST | `/creator/content` | `{ kind: exam\|game\|note, refId?, title, summary?, subject?, grade? }` — created as a draft. |
| PATCH | `/creator/content/{id}` | Metadata edits; `status` may only move to `draft` or `disabled` (publishing has its own action). |
| POST | `/creator/content/{id}/publish` | Makes the item appear on the public page. |
| POST | `/creator/content/{id}/unpublish` | Returns the item to draft and clears its publication date. |
| DELETE | `/creator/content/{id}` | Removes the item. |

Ownership is re-checked server-side on every mutation; audit events are
`creator.content.published` and `creator.content.unpublished`.
