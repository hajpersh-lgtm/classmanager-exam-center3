# ClassManager integration specification

Status: **architecture prepared, not implemented.** There is no ClassManager API client,
no OAuth flow, no sync button and no fake data anywhere in this repository. This document
defines the contract so the work can be built once the ClassManager Next backend exists.

## 1. Product principle

ClassManager is the source of truth for classes and student identity **when connected**.
Exam Center stays fully usable **when disconnected**. Teachers never re-type a roster that
ClassManager already knows; Exam Center never overwrites ClassManager data.

## 2. Operating modes

| Mode | Status | Behaviour |
| --- | --- | --- |
| Standalone | Implemented | Teachers create classes, add/edit students, upload photos (URL field today), manage membership. No dependency on ClassManager. |
| Connected | Not implemented | Explicit «دریافت اطلاعات از کلاس‌منیجر» action, authenticated through the ClassManager API, preview → confirm → apply. |

Connecting must be an explicit, reversible choice per workspace. Disconnecting must never
delete local classes, students or history.

## 3. Identity mapping

Names are not identity. Every imported record carries stable external identifiers and a
local id; repeated sync updates in place instead of creating duplicates.

| Field (local record) | Purpose |
| --- | --- |
| `id` | Exam Center local id (stable, never reused) |
| `external.source` | `"classmanager"` |
| `external.workspaceId` | ClassManager workspace id |
| `external.classId` | ClassManager class id (classes) |
| `external.studentId` | ClassManager student internal id (students) |
| `external.studentCode` | display/business code, changeable, not identity |
| `external.syncedAt` | last successful sync timestamp (ISO) |
| `external.status` | `active` / `inactive` / `removed` |
| `external.photoRef` | opaque reference resolved through the documented asset endpoint |

Uniqueness rule: `(source, workspaceId, studentId)` identifies a student;
`(source, workspaceId, classId)` identifies a class. `studentCode` is a human attribute.

Exam Center already stores students with `id`, `studentCode`, `fullName`, `classIds`,
`status`, `photo`-like fields and a `workspaceId`; the `external` block is additive and
backup-safe (unknown fields are preserved by the store and the backup sanitizer).

## 4. Synchronization behaviour

1. Teacher opens classes/students and chooses «دریافت اطلاعات از کلاس‌منیجر».
2. Authentication (future): OAuth 2.0 authorization code with PKCE against ClassManager,
   token stored server-side; Exam Center never sees the user's ClassManager password.
3. Teacher selects workspace → class (or several).
4. The server returns a **diff preview**: new classes, new students, changed names/codes,
   changed photos, membership changes, students no longer in the class.
5. Teacher confirms; only then is anything applied.
6. Result: counts, per-record errors, and «آخرین همگام‌سازی موفق: …».

Required capabilities: initial class import, initial student import, rename, code update
(where permitted), photo update, newly enrolled students, membership changes, removal
detection, repeated sync without duplicates, visible last-sync time, per-record errors,
and a preview of significant changes before applying.

## 5. Conflict handling

No automatic destructive resolution. Each case has a safe default and an explicit choice:

| Case | Default | Teacher options |
| --- | --- | --- |
| Student exists in both systems | keep local id, update mapped fields | skip, update, or unlink |
| Name changed in ClassManager | propose new name, keep history | accept / keep local |
| Student removed from a class | mark membership inactive | keep membership, archive student |
| Class renamed | propose new title | accept / keep local |
| Photo changed | propose new reference | accept / keep local |
| Student code changed | propose new code if unused | accept / keep local / resolve clash |
| Local student later appears in ClassManager | offer to link, never auto-merge | link / keep separate |
| Connection drops mid-sync | transaction per record; nothing half-applied | retry (idempotent) |

## 6. Historical record protection

- Attempts, submissions, grades, reports and snapshots reference the **local student id**,
  which is never deleted or reassigned by sync.
- Removing a student from a class only changes membership/status; history stays readable.
- A profile change (name, photo, code) does not rewrite past submissions: those keep the
  name/code captured at exam time (`studentName` in the submission record).
- Sync never deletes a student record. Deletion is a separate, guarded local action that
  already refuses when attempts exist.

## 7. API contract (proposed, versioned)

```
GET  /api/v1/workspaces
GET  /api/v1/workspaces/{workspaceId}/classes
GET  /api/v1/workspaces/{workspaceId}/classes/{classId}/students
GET  /api/v1/workspaces/{workspaceId}/students/{studentId}
GET  /api/v1/workspaces/{workspaceId}/students/{studentId}/photo   (authorized bytes, no public URL)
POST /api/v1/workspaces/{workspaceId}/sync/preview                 (idempotency-key required)
POST /api/v1/workspaces/{workspaceId}/sync/apply                   (idempotency-key required)
```

Rules:

- Bearer access token; scopes: `classes:read`, `students:read`, `students:photo:read`.
- Role + workspace authorization on every call; a teacher only sees their workspaces.
- Stable ids in every payload; no database row shapes leaked — the contract is a DTO.
- Idempotent apply: the same `Idempotency-Key` returns the same result, never duplicates.
- Audit events for connect, preview, apply, unlink and errors.
- Errors: `401` auth, `403` role/workspace, `404`, `409` conflict (with a typed reason),
  `429` rate limit with `Retry-After`, `5xx` retryable with backoff.
- Versioned path (`/v1`), additive changes only within a major version.

Exam Center must not read ClassManager's database directly, and must not share its
internal schema. Compatibility target: ClassManager Next (React + TypeScript + Vite,
NestJS, PostgreSQL/Supabase, modular monolith, server-side authorization, workspace-owned
data). Identity stays one system: Exam Center's `external` mapping points at ClassManager
ids; it does not invent a parallel identity space.

## 8. Profile images

- Stored as an opaque reference, fetched through an authorized endpoint, never assumed to
  be a permanent public URL.
- Cached locally only where the storage budget allows; a failed fetch falls back to initials.
- Photo changes are proposals, never silent overwrites; historical exam records keep the
  identity they were created with.

## 9. What exists today

- Local classes/students with stable ids, class membership, codes, status, PIN hashing.
- Backup/restore that preserves unknown fields (so an `external` block round-trips).
- Submission records that capture the student's name at exam time.
- No network layer, no token storage, no sync UI. Those are backend-dependent and
  intentionally absent.
