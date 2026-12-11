# Local preview data for the Super Admin dashboard

These two scripts fill and clear a small, **entirely fictional** dataset so the
operational dashboard can be inspected by eye during development. They are
strictly for a local/compose development database.

## Safety model

- Every preview row uses the fixed UUID prefix `b0000000-0000-4000-8000-`.
- `cleanup-admin-preview.mjs` deletes **only** rows with that prefix, children
  first, so real accounts, classes, students, exams and audit history are never
  touched.
- The seed is idempotent: it clears the prefix before inserting, so re-running
  it does not duplicate rows.
- Both scripts refuse to run unless `PREVIEW_SEED_CONFIRM=yes` is set and the
  database host is local/compose (`db`, `localhost`, `127.0.0.1`, `postgres`).
- No password is stored in the repository. The operator supplies the preview
  admin password via `PREVIEW_ADMIN_PASSWORD`; it is hashed with the project's
  own scrypt helper before insertion.

## What it creates

One `super_admin` (`preview-admin@xdars.local`, no forced password change), six
teachers covering `active` / `pending` / `suspended` / `rejected`, two
workspaces, three classes, seven students, questions in several states, exams,
games, assignments, attempts (submitted and in progress), published results,
open question reports, AI usage events, a reported duplicate pair and a handful
of audit events for the activity feed. Timestamps are spread over the last two
weeks so the trend charts show movement.

## Usage (inside the running `api` service)

```sh
docker compose -f "$BASE44_CONFIG_ROOT/docker-compose.base44.yml" \
  exec -T -w /app/backend api \
  env PREVIEW_SEED_CONFIRM=yes PREVIEW_ADMIN_PASSWORD='<dev-only password>' \
  node /app/tools/preview/seed-admin-preview.mjs

# ... inspect the dashboard ...

docker compose -f "$BASE44_CONFIG_ROOT/docker-compose.base44.yml" \
  exec -T -w /app/backend api \
  env PREVIEW_SEED_CONFIRM=yes \
  node /app/tools/preview/cleanup-admin-preview.mjs
```

Never point these scripts at a production database.
