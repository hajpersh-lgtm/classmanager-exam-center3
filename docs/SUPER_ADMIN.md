# Super Admin (مدیر کل سامانه)

This document describes the platform-owner role added in version 1.5.0 and the
secure one-time process that creates the first account. It is the operational
reference for deployments and for the future central management panel.

## 1. Roles

| Role | Stored where | Scope | How it is created |
| --- | --- | --- | --- |
| `super_admin` | `users.is_platform_admin = true` | Whole Xdars installation; **independent of workspace membership** | Only the secret-protected bootstrap endpoint |
| `teacher` | `users` + `workspace_memberships` | Own workspace only | Public teacher registration |
| `student` | `students` + `student_credentials` | Own account, assigned exams and own results | Teacher-created account |

The role is resolved from the database on every request (`SessionGuard` and
`PermissionsGuard`). A role, header or body value sent by the browser is never
used as a source of authority. Public registration always stores
`is_platform_admin = false`; there is no API that lets a user change their own
role.

## 2. Permission catalog

Permissions are defined in `backend/src/modules/admin/permissions.ts`:

| Permission | Intended future capability |
| --- | --- |
| `admin.overview.view` | Central overview / platform status |
| `admin.users.view` | Read platform-wide user information |
| `admin.teachers.manage` | Suspend / reactivate teacher accounts |
| `admin.students.manage` | Suspend / reactivate student accounts |
| `admin.workspaces.manage` | Manage workspaces and schools |
| `admin.content.manage` | Publish / reject / restore shared content |
| `admin.reports.manage` | Review question reports and moderation queues |
| `admin.settings.manage` | Manage global taxonomy and platform settings |
| `admin.health.view` | Read the operational health centre and its incident history |

`super_admin` currently holds all of them; teachers and students hold none.
`GET /api/v1/auth/me` returns `role`, `permissions` and `mustChangePassword` for
the signed-in account, so a future panel can render only what the server grants.
Adding a new admin route means adding a permission constant and applying
`@RequirePermissions(...)` (or `PlatformAdminService.requirePermission`) — the
authentication system does not need to change.

## 3. Creating the first super admin

The bootstrap endpoint is:

```
POST /api/v1/admin/bootstrap
X-Super-Admin-Bootstrap-Secret: <the configured secret>
Content-Type: application/json

{ "name": "مدیر کل", "email": "admin@example.com", "password": "<at least 12 characters>" }
```

Security properties:

- The endpoint is **disabled** unless `SUPER_ADMIN_BOOTSTRAP_SECRET` is set to a
  value of at least 16 characters on the server.
- The secret is compared in constant time and is never returned, logged or
  written to the repository.
- The password is hashed with the project's scrypt helper; the clear value is
  never stored, returned or logged.
- The first successful call creates exactly one platform admin. Any later call
  returns `409`, even with the correct secret, so the process cannot mint a
  second initial account.
- A PostgreSQL advisory lock closes the race between two concurrent calls.
- The account is created with `must_change_password = true`; the UI forces a
  password change on first sign-in. Until that change is done, the server
  refuses **every** admin operation (see §4), so the rule does not depend on the
  browser. The current session is kept and every other session for that account
  is revoked.
- `POST /api/v1/auth/password` enforces a **12-character minimum for the
  platform administrator**, for the first change and for every later one. The
  server rejects a shorter value regardless of what the screen allows; ordinary
  teacher and student accounts keep their existing 8-character policy.
- No workspace or membership is created.
- The action is written to `audit_events` as `admin.bootstrap.created` without
  the password or the secret.
- If the email already belongs to a user (for example a teacher), bootstrap
  refuses instead of promoting or overwriting that account.
- Migrations never create an admin account; running migrations alone is safe.

### Configuration

1. Generate a long random value, for example:
   `openssl rand -base64 48`
2. Store it in the deployment's secret store as `SUPER_ADMIN_BOOTSTRAP_SECRET`.
   Do not put it in `.env.production`, the repository, the frontend or an HTML
   file.
3. Restart the API so the value is present in the process environment.
4. Call the endpoint once with the chosen email and password.
5. After success, **remove or rotate** the secret and restart the API. The
   endpoint is then disabled; the existing account is unaffected.

On Base44 the value belongs in the app's encrypted secret store (Secrets page),
which is delivered to the container through `/run/base44/app.env`.

### First sign-in

The super admin signs in through the normal teacher sign-in form with the email
and initial password. The server returns `role: "super_admin"`; the UI opens the
forced password-change screen, then the read-only admin landing page. The admin
does not need a workspace.

## 4. Server-side enforcement

- `POST /api/v1/admin/bootstrap` — public, secret-gated, one-time.
- `GET /api/v1/admin/overview` — `SessionGuard` + `PermissionsGuard`
  (`admin.overview.view`).
- `GET /api/v1/questions/reports` — `admin.reports.manage`.
- `POST /api/v1/questions/:id/moderate` — `admin.content.manage`.
- Global taxonomy writes (`/taxonomy/grades|subjects|chapters`) —
  `admin.settings.manage`.

Teachers and students receive `403` on every admin route. Anonymous requests
receive `401`. Hiding a button in the browser is never treated as access
control.

While `users.must_change_password = true`, every admin operation above returns
`403` with `error.code = "PASSWORD_CHANGE_REQUIRED"`. The check lives in both
`PermissionsGuard` and `PlatformAdminService.requireSuperAdmin`, so a route
cannot be reached by an API client that skips the forced-change screen;
`POST /api/v1/auth/password` stays available so the account can complete the
change. Only the session that performed the change survives it — every other
session of the account (access and refresh token) is revoked.

## 5. UI scope

The panel currently has four real tabs — platform overview, teacher accounts,
the global question bank and the student directory. Every number and action is
served by the API; there is no mock data or placeholder button.

The full audit of what exists, what is partial and what is missing (12 modules),
the security findings and the proposed PR breakdown live in
[`SUPER_ADMIN_AUDIT.md`](./SUPER_ADMIN_AUDIT.md). The role, permission catalog
and server guards described above are the foundation the remaining modules use;
no new admin route may bypass them.

## 6. Teacher password recovery

There is no email or SMS provider in this installation, so a teacher who loses
their password is helped by the super admin directly.

- `POST /api/v1/admin/teachers/:id/recovery` — `SessionGuard` +
  `PermissionsGuard` (`admin.teachers.manage`) **and** a fresh
  `x-admin-reauth` confirmation for the `teacher.recovery` scope. The response
  carries the plaintext token exactly once.
- `POST /api/v1/auth/teacher/recovery/reset` — public and anonymous. The token
  is the only credential; the route validates its hash, purpose, expiry and
  unused state, then writes the new password and spends the token inside one
  transaction, so a concurrent replay cannot also succeed.

Only `sha256(token)` is stored (`teacher_recovery_tokens`). A token is
purpose-bound (`teacher.password_reset`), valid for 30 minutes, single use, and
issuing a new one revokes the previous outstanding token of that account. A
successful reset applies the ordinary teacher password floor (8 characters and
different from the current password), clears `must_change_password` — the
teacher chose the password — and revokes every refresh session of the account.

The public route answers one generic `RECOVERY_INVALID` error for an unknown,
expired, spent or revoked token, so it never discloses whether a token or an
account exists. Issued, reset and rejected attempts are audited as
`admin.teacher.recovery.issued`, `admin.teacher.recovery.reset` /
`auth.teacher.password.reset` and `admin.teacher.recovery.failed`; neither the
token nor the password ever reaches the audit log. The teacher spends the token
on the public `/reset#token=…` page: the token travels in the URL fragment, which
a browser never sends to a server and never puts in a `Referer` header, so it
cannot reach an access log. The page reads the fragment and removes it with
`history.replaceState` before rendering, then sends the token only in the POST
body. Every page response already carries `Referrer-Policy: no-referrer`.

## 7. Health centre (Phase I-2)

Operational monitoring is split from the security audit trail on purpose: an
incident is resolved when a component recovers, while an audit event is
append-only evidence.

- **Public surface** — `/api/v1/health`, `/health/live`, `/health/ready` and the
  compatibility alias `/health/db` answer liveness and readiness only. None of
  them returns a component list, a latency table, a migration count, a host
  name, a database message or a stack trace. `/api/v1/health` is the documented
  exception: it also returns the release identity (`version`, `deployedCommit`,
  `time`) because the cPanel deploy agent proves a release is live from that
  commit value; `/health/live` and `/health/ready` answer `{status}` only.
- **Detailed diagnostics** — `GET /api/v1/admin/health` (`admin.health.view`)
  returns the per-component status (`healthy` / `degraded` / `unavailable`),
  latency, check timestamp, last success, uptime, the migration count and a
  bounded list of recent 5xx errors (route shape, status and code only — never a
  message, a payload or a query string).
- **Caching and limits** — a full evaluation is cached for ten seconds and
  concurrent reads share one probe, so health checking cannot become the load
  that takes the service down. `POST /admin/health/refresh` forces a probe and is
  rate limited per administrator.
- **Incident history** — `GET /admin/health/incidents` filters by component and
  open/resolved and paginates. `health_incidents` allows one open incident per
  component (partial unique index), so repeated probes of the same failure
  increment `occurrences` instead of writing a row each time; recovery sets
  `resolved_at`, and a later failure opens a new episode. Failures observed while
  the database itself is unreachable are buffered in memory and written as a
  closed episode once it answers again.
- **Thresholds** — a database slower than 400 ms or a temporary-file write slower
  than 300 ms is `degraded`; an unreachable dependency is `unavailable`; pending
  or unapplied migrations degrade the schema check.
