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

Codes: `VALIDATION`, `NOT_FOUND`, `DUPLICATE`, `IN_USE`, `FORBIDDEN`, `UNAUTHORIZED`,
`CONFLICT`, `CONFIRM_REQUIRED`, `INVALID_BACKUP`, `STORAGE_QUOTA`, `RATE_LIMITED`, `INTERNAL`.

## 2. Authentication

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/login` | Email/code + password (or school code + PIN). Sets session cookie. |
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
| GET | `/workspaces/{id}/students` | `{ id, fullName, studentCode, classIds, status }`. |
| GET | `/classes/{id}/students` | Roster for one class. |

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
| POST | `/exams/{id}/publish`, `/archive` | Publish validates questions and score consistency. |
| GET | `/exams/{id}/preview` | **Student projection** (`toStudentExam`). |
| GET | `/assignments` | Filters: `examId, classId, active`. |
| POST | `/assignments`, `PATCH`, `DELETE` | Delete is a soft delete (`deleted: true`). |
| GET | `/assignments/{id}/stats` | `{ studentCount, started, submitted, graded, pending, completion }`. |
| POST | `/assignments/{id}/attempts` | Student starts or resumes; returns `{ attempt, resumed }`. |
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
