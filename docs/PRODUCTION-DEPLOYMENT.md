# Production deployment — Xdars 3.0.0

A release-candidate runbook for the single-container image built by `Dockerfile`.

## What ships

| Artifact | Built by | Contents |
| --- | --- | --- |
| `dist/Xdars_v3.0.0.html` | `node build.mjs` | The offline standalone app: one file, every module and font inlined. No backend, no network. |
| `dist/xdars-3.0.0.zip` | `node tools/package-release.mjs` | The source release: repository plus standalone HTML. |
| Docker image | `docker build -t xdars:3.0.0 .` | nginx (frontend + API proxy) and the compiled NestJS API. |
| `compose.production.yaml` | Docker Compose v2 | Production app service with a dedicated persistent backup volume. PostgreSQL remains externally managed. |

Both HTML and ZIP are produced from the same checkout and refuse to build when
`package.json`, `src/core/version.js` and `backend/src/version.ts` disagree.

## 1. Before the first deploy

1. **Provision PostgreSQL 16** (or newer) and note the direct, non-pooled connection string
   for migrations.
2. **Create `.env.production`** in the repository root. Keep it out of Git (it is ignored).
   Add at least `DATABASE_URL`, `APP_ORIGIN`, `NATIONAL_CODE_HMAC_KEY`,
   `NATIONAL_CODE_ENC_KEY`, `SUPER_ADMIN_BOOTSTRAP_SECRET`, and `BACKUP_ENCRYPTION_KEY`.
   Use unique high-entropy secrets per environment; see `docs/ENVIRONMENT-VARIABLES.md`.
3. **Back up the database** if this is an upgrade (`pg_dump -Fc`), and verify the dump opens.
4. **Read `docs/MIGRATION.md`** for the migration runbook. Migrations and application rollout
   are separate, explicitly approved operations.

## 2. Build and verify

```sh
node --test tests/*.test.js
cd backend && npm ci && npm test && cd ..
node build.mjs
node tools/package-release.mjs
docker compose -f compose.production.yaml build
docker compose -f compose.production.yaml config -q
```

The Compose file expects `.env.production` to exist. Do not commit it or put secret values in
the Compose YAML.

## 3. Deploy

The production Compose file fixes `BACKUP_DIR=/var/lib/xdars-backups` and mounts the named
volume `xdars-backup-archives` at that exact path. PostgreSQL is not bundled: `DATABASE_URL`
in `.env.production` points to the separately managed database.

Migrations are **not** applied automatically. Run them once, after the database backup and
pre-flight checks, then start the app:

```sh
docker compose -f compose.production.yaml build
docker compose -f compose.production.yaml run --rm app node backend/dist/database/run-migrations.js
docker compose -f compose.production.yaml up -d
```

Check the service:

```sh
docker compose -f compose.production.yaml ps
docker compose -f compose.production.yaml logs --tail=100 app
curl -fsS http://127.0.0.1:3000/api/v1/health/ready
```

**Backup persistence rules:**

- `docker compose down` followed by `up -d` preserves `xdars-backup-archives`.
- Rebuilding or replacing the app container does not delete the named volume.
- **Never** use `docker compose down -v` for routine maintenance; `-v` deletes the backup
  volume and its archives.
- The archive volume is separate from the external PostgreSQL storage. This protects archives
  from ordinary container replacement, but it is not an off-host backup. Copy verified archives
  and the encryption key to separate protected storage according to the recovery policy.
- Keep the service to one running instance while the in-process backup scheduler is enabled.

The image's health check covers nginx → API → PostgreSQL. TLS should terminate at the hosting
edge; set `TRUST_PROXY=1`, set `APP_ORIGIN` to the exact public HTTPS origin, and forward
`X-Forwarded-Proto`. For a separate page/API host pair, follow `docs/DEPLOYMENT.md` and build
with matching `CMEC_API_ORIGIN` / `CMEC_API_BASE` values.

## 4. First-run tasks

1. **Create the single super admin** through the bootstrap route with the
   `X-Super-Admin-Bootstrap-Secret` header (`docs/SUPER_ADMIN.md`).
2. **Sign in as the super admin and change the one-time password.**
3. Remove `SUPER_ADMIN_BOOTSTRAP_SECRET` from the environment and restart.
4. Approve teacher accounts. A newly registered teacher is `pending` until approved.

## 5. Post-deploy verification

- Sign in as an existing teacher and verify their workspace and exam records.
- Sign in as a student by national code and confirm approved memberships.
- Create a backup from Super Admin and confirm its integrity is verified.
- Recreate the app container (not the volume), then verify the same backup remains listed and
  can be verified. Perform restore drills only against an isolated test database.
- Confirm audit events are recorded and no raw national code appears in logs.

## 6. Rollback

See `docs/ROLLBACK.md`. Redeploying the previous image does not require deleting the named
backup volume. Do not run `docker compose down -v`. Database migration rollback is a separate
operation and must follow the documented preconditions; a verified backup and tested recovery
procedure are required before any production restore.
