# Production deployment

Xdars 3.0.0 ships as one container that serves the frontend and the API
from a **single origin**. nginx listens on port 3000, serves the static app and proxies
`/api/` to the NestJS process on the internal port 4000. Because the browser only talks to
one origin, the API's `HttpOnly` session cookies stay first-party.

```
browser ──> :3000 nginx ──┬── /            static frontend (index.html, src/)
                          └── /api/        reverse proxy -> 127.0.0.1:4000 NestJS -> PostgreSQL
```

A host without Docker or a reverse proxy (cPanel/LiteSpeed with a Passenger Node.js
application) is covered by [`DEPLOYMENT-CPANEL.md`](DEPLOYMENT-CPANEL.md): one process serves
the built page and the API on one origin, using the same page policy.

## Build the image

```sh
docker build -t xdars:3.0.0 .
```

The build stage runs `npm ci` and `npm run build` in `backend/`, so the image always contains
freshly compiled JavaScript. `backend/dist` is generated output: it is not tracked and the
image never copies it. The runtime image also contains `src/core/{util,schema,grading}.js`, which
`backend/src/shared/engine.ts` loads as the single shared grading engine
(`CMEC_REPO_ROOT=/app` is set in the image).

## Configure

Copy the example and fill in real values. Never commit `.env.production`.

```sh
cp .env.production.example .env.production
```

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string; see Neon below |
| `APP_ORIGIN` | Public origin of the app, e.g. `https://exam.example.com` (CORS/origin checks) |
| `CMEC_API_ORIGIN` | API origin allowed in the page CSP `connect-src`, e.g. `https://api.example.com` (empty → `'self'`) |
| `CMEC_API_BASE` | API base the page calls, e.g. `https://api.example.com/api/v1` (baked at build; must match `CMEC_API_ORIGIN`) |
| `NODE_ENV` | Must be `production` for `Secure` session cookies |
| `PORT` | Internal API port (default `4000`; nginx proxies to it) |
| `ACCESS_TOKEN_MINUTES` / `REFRESH_TOKEN_DAYS` | Session lifetimes (defaults `30` / `30`) |
| `TRUST_PROXY` | Set to `1` when a load balancer or proxy sits in front of the container |
| `CMEC_REPO_ROOT` | `/app` in the image; where the shared grading engine lives |
| `GAME_CONTENT_TOKEN_CLEANUP_MINUTES` | Removes expired HTML5 game content tokens every N minutes (default `15`, `0` disables) |

`APP_ORIGIN` must match the browser's origin exactly (scheme and host). For multiple origins,
separate them with commas.

### Two-subdomain deployment (page and API on separate hosts)

The image is single-origin by default: the page calls `/api/v1` and nginx proxies it to the API,
so the page policy is `connect-src 'self'`. When the page and the API are on different hosts —
for example the page on `https://exam.xdars.ir` and the API on `https://api.exam.xdars.ir` — the
page CSP has to name that API origin, otherwise the browser blocks every request. The same pair
of values drives the page and the policy:

```sh
docker build \
  --build-arg CMEC_API_ORIGIN=https://api.exam.xdars.ir \
  --build-arg CMEC_API_BASE=https://api.exam.xdars.ir/api/v1 \
  -t xdars:3.0.0 .

docker run -d --name xdars -p 3000:3000 \
  -e CMEC_API_ORIGIN=https://api.exam.xdars.ir \
  -e CMEC_API_BASE=https://api.exam.xdars.ir/api/v1 \
  --env-file /path/to/production.env xdars:3.0.0
```

- The build writes `data-api-base="<CMEC_API_BASE>"` into the page and fails when that base's
  origin is not listed in `CMEC_API_ORIGIN`.
- At every start `deploy/start.sh` runs `node deploy/csp.js render-nginx`, which validates both
  values, replaces the `__CMEC_CONNECT_SRC__` placeholder in `deploy/nginx.conf` with
  `connect-src 'self' <origins>`, checks the baked `data-api-base` against the allowlist, and
  then runs `nginx -t`. A wildcard, a non-https origin, a path, or a base the policy does not
  cover stops the container instead of serving a page that cannot reach its API.
- Only `connect-src` changes: `script-src 'self'`, `object-src 'none'`, `base-uri`,
  `form-action` and `frame-ancestors` stay exactly as in the single-origin policy.

Leave both variables empty for the single-origin image. `APP_ORIGIN` still lists the **page**
origin (the browser's), never the API origin.

## Neon PostgreSQL

Any standard PostgreSQL provider works. For Neon:

- Use the connection string Neon gives you and keep `sslmode=require`:
  `postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require`.
  TLS is enabled by the `sslmode` parameter (verified against a non-TLS server, which the
  driver refuses); no extra code or `ssl` option is needed.
- Run migrations against the **direct (non-pooled)** host. The application can use either the
  direct or the pooled host; the default pool size (10) is well within Neon's limits.
- No extension and no superuser is required: `gen_random_uuid()` is a core function since
  PostgreSQL 13, and the optional `pg_trgm` index is skipped when the server does not offer
  it.

## Run the migration (one shot)

The image never applies migrations on startup: `deploy/start.sh` starts only the API and nginx,
so a container start, restart or recreation cannot change the schema. TypeORM's own
`migrationsRun` also stays `false`. Migrations are a separate, explicitly approved one-shot
operation run before rolling out a new image:

```sh
docker run --rm --env-file .env.production xdars:3.0.0 \
  node backend/dist/database/run-migrations.js
```

This is the only migration command in the repository (`npm run migrate` in `backend/` runs the
same file). The command applies every pending migration in order, exits `0` on success, and
prints `Database is up to date.` when there is nothing to do. It uses `DATABASE_URL` and fails
with a non-zero exit code if the database is unreachable. Re-running it is safe: applied
migrations are recorded in the `migrations` table.

Each migration runs in its own transaction (`transaction: 'each'`). A failed run therefore
leaves the migrations that already succeeded applied — it is not an atomic rollback of the whole
sequence. Inspect the log and the schema before retrying.

There is no shipped command to preview pending migrations; use the stage-appropriate SQL in
[`MIGRATION.md`](MIGRATION.md) §1.3. A dry-run/status command is a future enhancement, not part
of 3.0.0.

Before the first 3.0.0 start, set `NATIONAL_CODE_HMAC_KEY` and `NATIONAL_CODE_ENC_KEY`: a
production instance refuses to boot without them. The full runbook, including the pre-flight
SQL and the rollback preconditions, is in
[`PRODUCTION-DEPLOYMENT.md`](PRODUCTION-DEPLOYMENT.md) and [`MIGRATION.md`](MIGRATION.md).

## Start the app

```sh
docker run --rm -p 3000:3000 --env-file .env.production xdars:3.0.0
```

Deployment platforms should:

1. run the migration command once as a separate release/pre-deploy step (never from the
   container entrypoint), after the backup and pre-flight checks,
2. start the image and route traffic to container port **3000** — starting it does not migrate,
3. terminate TLS at the platform edge and forward to port 3000,
4. keep `TRUST_PROXY=1` so client IPs (rate limiting) are read from `X-Forwarded-For`.

The migration step and the application rollout are independently controlled and separately
approved.

The container stops if either nginx or the API exits, rather than serving a half-dead app.

## Health checks

| Path | Meaning |
| --- | --- |
| `/api/v1/health` | Liveness: API process is responding, plus version and deployed commit |
| `/api/v1/health/live` | Liveness only: no dependency is touched |
| `/api/v1/health/ready` | Readiness: `200` only while PostgreSQL is reachable, `503` otherwise |
| `/api/v1/health/db` | Compatibility alias of readiness (`200`/`503`, no diagnostics) |
| `/health` | Unversioned liveness endpoint |

None of these public paths returns a diagnostic. `/api/v1/health` is the one
documented exception: besides `status` it returns the release identity
(`application`, `version`, `apiVersion`, `deployedCommit`, `time`) because the
cPanel deploy agent proves a release is live by comparing `deployedCommit` with the
commit it just wrote (see `deploy/cpanel/agent/apply-release.mjs`). It still
exposes no secret, no host name, no database detail and no internal diagnostic, and
`/health/live` and `/health/ready` answer `{status}` only. The per-component report,
latency, uptime, recent operational errors and the incident history live behind
Super Admin authorization at `/api/v1/admin/health` (cached, with an explicit
rate-limited `POST /admin/health/refresh`).

The image's built-in `HEALTHCHECK` calls `/api/v1/health/ready` through nginx, so it verifies
the proxy, the API and the database together. Point platform health checks at the same path.

## Tests

```sh
# frontend (Node 22+, no dependencies)
node --test tests/*.test.js

# backend — needs a disposable PostgreSQL database
cd backend
npm ci
DATABASE_URL_TEST=postgres://USER:PASSWORD@HOST:5432/cmec_test npm test
```

The backend suite compiles the TypeScript first (`npm test` runs `npm run build`) and applies
the migrations to `DATABASE_URL_TEST`; use a throwaway database, not production.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`:

| Job | What it does |
| --- | --- |
| `frontend` | `node --test tests/*.test.js` (no dependencies) |
| `backend` | `npm ci` + `npm test` in `backend/`, against a PostgreSQL 16 service (`DATABASE_URL_TEST`) |
| `docker` | `docker build -t cmec-exam-center:ci .`, after both test jobs pass |

`backend/dist/` is generated output and is not tracked; the backend job and the Docker build
compile it from `backend/src`. Do not commit build output.

## Operational notes

- **Schema changes** are additive migrations only; never enable TypeORM `synchronize`.
- **Rate limiting** is process-local. Run a single API instance, or replace the limiter with a
  shared store before scaling horizontally.
- **Backups** are the database provider's responsibility (Neon supports point-in-time
  restore); the app also offers per-workspace JSON export.
- **Secrets** belong in the platform's secret store or an untracked `.env.production`; the
  repository contains no credentials.
