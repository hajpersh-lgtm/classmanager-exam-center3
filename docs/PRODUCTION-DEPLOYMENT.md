# Production deployment — Xdars 3.0.0

A release-candidate runbook written against the code in this repository. It describes the
single-container image built by `Dockerfile`, not a hypothetical platform.

## What ships

| Artifact | Built by | Contents |
| --- | --- | --- |
| `dist/Xdars_v3.0.0.html` | `node build.mjs` | The offline standalone app: one file, every module and font inlined. No backend, no network. |
| `dist/xdars-3.0.0.zip` | `node tools/package-release.mjs` | The source release: the repository plus the standalone HTML. No `node_modules`, no `.git`, no build output other than the HTML. |
| Docker image | `docker build -t xdars:3.0.0 .` | nginx (static frontend + `/api/` proxy on port 3000) and the compiled NestJS API (internal port 4000). |

Both HTML and ZIP are produced from the same checkout and refuse to build when
`package.json`, `src/core/version.js` and `backend/src/version.ts` disagree.

## 1. Before the first deploy

1. **Provision PostgreSQL 16** (or newer) and note the direct, non-pooled connection string
   for migrations.
2. **Create the secret values** in the platform secret store:
   - `NATIONAL_CODE_HMAC_KEY` and `NATIONAL_CODE_ENC_KEY` — `openssl rand -base64 48` each,
     different per environment. The image refuses to start in production without both.
   - `SUPER_ADMIN_BOOTSTRAP_SECRET` — a long random value, used once and then rotated out.
   - `DATABASE_URL`, `APP_ORIGIN`, and optionally the AI gateway values.
   See `docs/ENVIRONMENT-VARIABLES.md`.
3. **Back up the database** if this is an upgrade (`pg_dump -Fc`), and verify the dump opens.
4. **Read `docs/MIGRATION.md`** for the 1200/1300 runbook. Migrations are not reversible in
   the middle of a deployment without the stated preconditions.

## 2. Build and verify

```sh
node --test tests/*.test.js                    # frontend / shared-engine suite
cd backend && npm ci && npm test && cd ..      # backend unit + integration (needs a test DB)
node build.mjs                                 # dist/Xdars_v3.0.0.html
node tools/package-release.mjs                 # dist/xdars-3.0.0.zip
docker build -t xdars:3.0.0 .
```

`docker build` runs the same TypeScript compile the API runs, so a type error fails the build.

## 3. Deploy

```sh
docker run -d --name xdars \
  -p 3000:3000 \
  --env-file /path/to/production.env \
  xdars:3.0.0
```

The image is single-origin by default. If the page and the API are on different hosts, build and
run with the same pair — `--build-arg CMEC_API_ORIGIN=… --build-arg CMEC_API_BASE=…` plus the
matching `-e` values — so the page's `connect-src` CSP and its `data-api-base` agree; the
container refuses to start when they do not. See `docs/DEPLOYMENT.md`.

Migrations are **not** applied by the container. Run them once, as a separate operation, before
starting the new image (after the backup and pre-flight checks above):

```sh
docker run --rm --env-file /path/to/production.env xdars:3.0.0 \
  node backend/dist/database/run-migrations.js
```

Then start the image:

```sh
docker run -d --name xdars \
  -p 3000:3000 \
  --env-file /path/to/production.env \
  xdars:3.0.0
```

`deploy/start.sh` starts only the API and nginx; a restart or recreation never changes the
schema. Each migration has its own transaction, so a failed sequence can leave the earlier
migrations applied — verify with `docs/MIGRATION.md` §1.3 before retrying. Migration execution
and application rollout are separately approved steps.

Health checks, in order:

```sh
curl -fsS http://127.0.0.1:3000/health                  # liveness, no database
curl -fsS http://127.0.0.1:3000/api/v1/health            # API
curl -fsS http://127.0.0.1:3000/api/v1/health/ready      # API + database
```

The image's own `HEALTHCHECK` calls `/api/v1/health/ready` through the public origin, so it
covers nginx → API → PostgreSQL.

## 4. First-run tasks

1. **Create the single super admin** through the bootstrap route with the
   `X-Super-Admin-Bootstrap-Secret` header (`docs/SUPER_ADMIN.md`). The database has a partial
   unique index, so a second platform admin is refused at the database level.
2. **Sign in as the super admin and change the one-time password** — the account is created
   with `must_change_password`.
3. **Remove `SUPER_ADMIN_BOOTSTRAP_SECRET`** from the environment and restart.
4. **Approve teacher accounts.** A newly registered teacher is `pending` and cannot sign in
   until the super admin approves it.

## 5. TLS and proxy

TLS terminates at the hosting edge; the container serves plain HTTP on 3000. When a proxy sits
in front:

- set `TRUST_PROXY=1` so rate limiting sees the real client IP;
- set `APP_ORIGIN` to the exact public origin (`https://…`, no trailing slash);
- forward `X-Forwarded-Proto` — nginx preserves it for the API.

`APP_ORIGIN` must match the browser's origin or the API refuses the request.

## 6. Post-deploy verification

- Sign in as a teacher created **before** the upgrade: the account is still `active`, its
  workspace and every exam/answer/grade is intact.
- Sign in as a student by national code and confirm the workspace list shows every approved
  membership.
- Export one workspace and check the file says `"format": "cmec-server-backup"` and
  `"version": 2`.
- Confirm the audit log records `auth.student.login` and `workspace.exported`.
- Confirm no national code appears in the API log (only HMACs exist; nothing logs a raw code).

## 7. Rollback

See `docs/ROLLBACK.md`. The short version: redeploy the previous image first, with its own
backup and approval. The reverse migration path is not shipped and is not test-covered, and a
`1200` down is destructive (it drops memberships and the national-code columns). Treat a
verified `pg_dump` restore as the supported recovery path, and design and test a rollback
project separately before a Production release. Do not claim rollback readiness from this
release.
