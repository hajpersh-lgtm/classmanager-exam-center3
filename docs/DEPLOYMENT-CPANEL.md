# Deployment on TNTcloud cPanel (LiteSpeed, Node.js 24)

A Docker-free deployment of Xdars Exam Center on `exam.xdars.ir`, for a host with
cPanel, Node.js 24, PostgreSQL and a LiteSpeed web server. It changes no product
behaviour and weakens no security control: the page and the API are served from
**one origin**, exactly like the shipped image.

This runbook was written against commit `e4fb806` (main, after PRs #26 and #27). It
describes what the code in this repository actually does. Everything that can only be
confirmed on the host itself is listed in [§14](#14-what-must-still-be-verified-on-the-host)
and is **not** claimed as verified.

## 1. Architecture

### Chosen: one Node.js application, one origin

```
browser ──https──> LiteSpeed (TLS) ──> Passenger ──> node deploy/cpanel/server.js
                                                     ├── /              built page (public/)
                                                     ├── /api/v1/…      NestJS API
                                                     └── /health        liveness
                                                     └── PostgreSQL (direct TCP)
```

`deploy/cpanel/server.js` starts the compiled API with `CMEC_STATIC_ROOT` set to the
built `public/` directory. `backend/src/common/static-frontend.ts` then serves the page
from the same process, in front of the API middleware stack, with the same policy the
nginx config sends. Because page and API share an origin:

- session cookies stay **first-party** and **host-only** (no `Domain` attribute),
- `CSRF` double-submit works without cross-origin exceptions,
- the page CSP stays `connect-src 'self'`,
- `APP_ORIGIN=https://exam.xdars.ir` is the only allowed origin.

This is the layout the code already supports and the one the test suite exercises.

### Why not a separate API subdomain

`https://api.exam.xdars.ir` is supported by the code (`CMEC_API_ORIGIN` / `CMEC_API_BASE`,
`APP_ORIGIN` may list two origins), and it is safe *if* both are configured — two
subdomains of one registrable domain are the same site, so `SameSite=Lax` still applies.
It is not the default here because it adds moving parts on this host with no benefit:
a second cPanel application, a second TLS certificate, a second CSP value to keep in
sync, and a cookie that is first-party on a different host than the page. Use it only if
`exam.xdars.ir` must be served by something other than this application.

### Why not "static in the document root, app at `/api`"

cPanel can attach a Node.js application to a sub-path of a domain, but whether Passenger
passes the request URI to the application with or without that base path is not something
this repository can verify. A NestJS global prefix (`api/v1`) that receives a stripped
path answers 404 on every call, and the failure looks like a broken login. The
single-application layout above does not depend on that behaviour at all.

## 2. Host requirements

| Requirement | Value |
| --- | --- |
| Node.js | 24.x (the project targets Node 22+; 24 is what TNTcloud provides) |
| Package manager | `npm` (the repository ships `package-lock.json` for root and backend) |
| PostgreSQL | 16 or newer, reachable over TCP from the application |
| Web server | LiteSpeed with Passenger (cPanel "Setup Node.js App") |
| PHP/other | not used |
| OS binaries | none: the API reads `src/core/*.js` from disk and stores game packages in PostgreSQL (`bytea`), so there is no upload directory to make writable |

There is no Docker, nginx, or container-only path in this deployment. `pnpm` is not
required; `npm` is used everywhere, matching the lockfiles.

## 3. Upload layout

The application root must live **outside** the domain's document root, so a
misconfigured `.htaccess` or a disabled application can never expose source files:

```
/home/<CPANEL_USER>/xdars/                 <- application root (NOT public_html)
├── index.html                             source page (build input)
├── package.json  package-lock.json
├── src/                                   core + ui + styles (build input; also read at runtime)
├── backend/
│   ├── package.json  package-lock.json
│   ├── dist/                              compiled API (generated)
│   └── node_modules/                      production dependencies (generated)
├── deploy/                                csp.js, nginx.conf, cpanel/*
├── tools/                                 build-frontend.mjs
└── public/                                the served page (generated)
    ├── index.html
    ├── assets/app.js
    └── src/{styles,assets}/
```

`/home/<CPANEL_USER>/public_html` stays empty apart from the `.htaccess` cPanel writes for
the application. `src/` must be present at runtime: `backend/src/shared/engine.ts` loads
`src/core/{util,scoring,schema,taxonomy,grading,game-engine,html5-package,html5-prompt}.js`
from `CMEC_REPO_ROOT`. A build that uploads only `backend/dist` fails at boot with
`Shared exam engine not found`.

## 4. Build

On the host (Terminal) or locally before upload:

```sh
cd /home/<CPANEL_USER>/xdars
deploy/cpanel/build.sh
```

The script runs, in order:

1. `npm ci` at the root — installs `terser`, the only frontend build dependency;
2. `node tools/build-frontend.mjs` — writes `public/index.html` + the single minified
   `public/assets/app.js`, copies `src/styles` and `src/assets`, and publishes **no**
   source maps and **no** source modules;
3. `npm ci` in `backend/`, `npm run build` (TypeScript → `backend/dist`), then
   `npm prune --omit=dev` so the running application has production dependencies only.

It fails loudly if `public/index.html` or `backend/dist/main.js` is missing.

Leave `CMEC_API_ORIGIN` and `CMEC_API_BASE` **empty** for this deployment. They exist for a
two-host layout; with them empty the page calls `/api/v1` on its own origin, which is what
this architecture provides.

## 5. cPanel application setup

1. **Setup Node.js App → Create Application**
   - Node.js version: **24**
   - Application mode: **Production**
   - Application root: `xdars` (the directory from §3)
   - Application URL: `exam.xdars.ir` (no sub-path)
   - Application startup file: `deploy/cpanel/server.js`
2. **Add the environment variables** from §6 in the same screen (or in the
   `.htaccess`/environment block cPanel manages). Do not put them in a file inside the
   repository.
3. **Run NPM Install** only if you did not run `deploy/cpanel/build.sh` on the host.
4. **Restart** the application, then check `https://exam.xdars.ir/api/v1/health/ready`.

If a cPanel build refuses a startup file in a subdirectory, create `app.js` in the
application root containing exactly `require('./deploy/cpanel/server.js');` and select
`app.js` as the startup file.

## 6. Environment variables

Names and required values only — no secret is ever committed or copied into the
repository. Set them in cPanel's environment for the application.

| Variable | Required | Value for this deployment |
| --- | --- | --- |
| `NODE_ENV` | yes | `production` (the startup file defaults it to this; Secure cookies and the key guard depend on it) |
| `DATABASE_URL` | yes | `postgres://USER:PASSWORD@127.0.0.1:5432/DBNAME` — the dedicated Exam Center database |
| `APP_ORIGIN` | yes | `https://exam.xdars.ir` (exact origin: scheme + host, no path, no trailing slash) |
| `CMEC_STATIC_ROOT` | yes | `/home/<CPANEL_USER>/xdars/public` (the startup file sets it when unset) |
| `CMEC_REPO_ROOT` | yes | `/home/<CPANEL_USER>/xdars` (the startup file sets it when unset) |
| `NATIONAL_CODE_HMAC_KEY` | yes | at least 32 characters, `openssl rand -base64 48`. Boot fails without it. Never rotate after students register unless you plan the re-keying in `docs/STUDENT-IDENTITY.md` |
| `NATIONAL_CODE_ENC_KEY` | yes | at least 32 characters, `openssl rand -base64 48`, different from the HMAC key. Boot fails without it |
| `TRUST_PROXY` | yes | `1` — LiteSpeed is in front of the application; without it rate limiting keys every request to the proxy IP and HSTS is not sent |
| `PORT` | no | leave empty. Passenger supplies the socket in `PORT`; the API listens on it |
| `CMEC_API_ORIGIN` | no | leave **empty** (single origin) |
| `CMEC_API_BASE` | no | leave **empty** (single origin) |
| `COOKIE_SAMESITE` | no | leave unset (`lax`) |
| `ACCESS_TOKEN_MINUTES` / `REFRESH_TOKEN_DAYS` | no | `30` / `30` |
| `GAME_CONTENT_TOKEN_CLEANUP_MINUTES` | no | `15` |
| `SUPER_ADMIN_BOOTSTRAP_SECRET` | one time | long random value; remove it once the platform admin exists (`docs/SUPER_ADMIN.md`) |
| `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, `AI_PROVIDER_SETTINGS`, `AI_DAILY_REQUEST_LIMIT` | no | leave **empty/unset**. AI stays disabled, exactly as in the current release |
| `STUDENT_LEGACY_LOGIN` | no | `0` (national-code sign-in only) |

`APP_ORIGIN` is validated at boot: a missing value, a `*`, a non-https origin or a path
stops the process with an explanatory message instead of serving with a weakened policy.

## 7. PostgreSQL: database and least-privilege user

```sql
-- as the PostgreSQL superuser (cPanel → PostgreSQL Databases, or psql)
CREATE DATABASE xdars_exam ENCODING 'UTF8' TEMPLATE template0;
CREATE ROLE xdars_app LOGIN PASSWORD '<STRONG_PASSWORD>';

\connect xdars_exam
-- The initial migration creates pgcrypto; on a managed PostgreSQL it is already
-- available. The owner needs schema rights for the migrations.
GRANT CONNECT ON DATABASE xdars_exam TO xdars_app;
GRANT USAGE, CREATE ON SCHEMA public TO xdars_app;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO xdars_app;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO xdars_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO xdars_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO xdars_app;
ALTER DATABASE xdars_exam OWNER TO xdars_app;   -- simplest and sufficient for a dedicated DB
```

The application is the only client of this database. Do not point it at the Blitz
database, and do not run migrations against any database that is not the dedicated
Exam Center one.

`DATABASE_URL` may carry `?sslmode=require` when the database is reached over a network;
for a local socket/TCP database on the same host TLS is optional.

## 8. Migration runbook

The application **never** migrates on startup — `deploy/cpanel/server.js` starts only the
API. Migrations are one explicit operation per release, from `docs/MIGRATION.md`:

1. **Freeze writes.** Stop the cPanel application (Setup Node.js App → Stop).
2. **Backup.** `pg_dump -Fc "$DATABASE_URL" > pre-release-$(date +%F).dump` and verify it
   with `pg_restore --list pre-release-*.dump`.
3. **Check the PostgreSQL version.** `psql "$DATABASE_URL" -c 'SHOW server_version;'` —
   16 or newer.
4. **Pre-flight SQL.** `docs/MIGRATION.md` §1.3 stage **A** (before 1200), stage **B**
   (only between 1200 and 1300) and stage **C** (after 1300). On a brand-new empty
   database there is no `migrations` table yet, so stage A5 does not apply.
5. **Run the official runner once:**
   ```sh
   export DATABASE_URL='postgres://xdars_app:PASSWORD@127.0.0.1:5432/xdars_exam'
   deploy/cpanel/migrate.sh --yes
   ```
   It refuses to run without `--yes`, refuses an unset `DATABASE_URL`, and prints
   `Applied N migration(s).` or `Database is up to date.`
6. **Post-migration verification.** Stage C of `docs/MIGRATION.md` §1.3, plus
   `psql "$DATABASE_URL" -c 'SELECT name FROM migrations ORDER BY id;'` — fourteen rows on a
   fresh database, `AccountsAndIdentity1700000001200` and
   `EnrollmentDecision1700000001300` last.
7. **Start the application** and check `https://exam.xdars.ir/api/v1/health/ready`
   (expect `{"status":"ok","database":"connected"}`) and `/api/v1/health/db`
   (migration count).

Each migration runs in its own transaction (`transaction: 'each'`): a failed run stops at
the failing migration and leaves the earlier ones applied. That is not an atomic rollback —
inspect the log and the schema before retrying.

**Recovery after a failed migration:** stop the application, keep the dump, inspect the
error. Re-running the runner is safe for migrations that are already recorded. If the
schema is inconsistent, restore the dump from step 2 into an empty database, verify with
stage A/C, then start the previous release. `docs/ROLLBACK.md` explains why a down-migration
is an operator-written procedure and not a shipped command.

## 9. Health and readiness

| Path | Meaning |
| --- | --- |
| `/api/v1/health` | liveness — the API process answers |
| `/api/v1/health/ready` | readiness — `200` only while PostgreSQL answers `SELECT 1` |
| `/api/v1/health/db` | detail — database status and the number of applied migrations |
| `/health` | unversioned liveness |

Point an uptime monitor at `/api/v1/health/ready`. Crash handling is cPanel's: the
application mode is Production and Passenger restarts the process; a crash loop is visible
in `~/logs` and in the application's stderr log. Set `NODE_ENV=production` so an
unexpected exit is a startup configuration error (missing key, bad `APP_ORIGIN`) rather
than a silent half-working instance.

Logging: the API writes to stdout/stderr only. It never logs request bodies, tokens,
national codes or the two national-code keys; a startup configuration error names the
missing variable, never a value.

## 10. Backup and restore

```sh
# backup (application stopped or during a quiet window)
pg_dump -Fc "$DATABASE_URL" > xdars-$(date +%F-%H%M).dump
pg_restore --list xdars-*.dump | head          # verify the archive opens

# restore into an empty database
createdb -h 127.0.0.1 -U postgres xdars_exam_restore
pg_restore -d postgres://postgres@127.0.0.1:5432/xdars_exam_restore --clean --if-exists xdars-*.dump
```

Game packages live in PostgreSQL (`bytea`), so a database dump is a complete backup of the
application data. There is no upload directory and no local file store to back up. The
repository itself (code, `deploy/`, `docs/`) is in Git; `public/` and `backend/dist/` are
generated and are rebuilt by `deploy/cpanel/build.sh`.

Compatibility rules between releases are in `docs/BACKUP-COMPATIBILITY.md`.

## 11. Updating a release

```sh
cd /home/<CPANEL_USER>/xdars
git fetch --tags && git checkout <new-tag-or-commit>   # or upload the new tree
deploy/cpanel/build.sh                                 # rebuild page + API
# cPanel → Setup Node.js App → Stop
deploy/cpanel/migrate.sh --yes                         # only after the backup and pre-flight
# cPanel → Setup Node.js App → Restart
```

Never copy a new `backend/dist` over a running release without restarting the application:
Passenger keeps the old process until it is restarted.

## 12. Rollback

Application rollback: check out the previous release, run `deploy/cpanel/build.sh`, restart.
The schema stays as it is — see `docs/ROLLBACK.md` for which older release can read the
new schema. Database rollback is the verified `pg_dump` restore from §10; there is no
down-migration command in this repository.

## 13. Security controls preserved

Nothing in this deployment disables or loosens an existing control:

| Control | Where it lives | Status here |
| --- | --- | --- |
| Session cookies | `backend/src/modules/auth` + `config.cookiePolicy` | `HttpOnly`, `Secure` (`NODE_ENV=production`), `SameSite=Lax`, host-only — unchanged |
| CSRF double submit | `X-CSRF-Token` + `cmec_csrf` cookie | unchanged, same origin |
| CORS | `backend/src/common/cors.ts` | only `APP_ORIGIN`, no wildcard, credentials only with an explicit list |
| Origin guard | `originGuard()` on POST/PUT/PATCH/DELETE in production | active, `APP_ORIGIN=https://exam.xdars.ir` |
| Page CSP | `deploy/csp.js` → nginx in the image, `static-frontend.ts` here | identical directives; `connect-src 'self'` |
| API CSP | helmet in `backend/src/main.ts` | unchanged (`default-src 'none'`, no framing) |
| HSTS | nginx map in the image, `static-frontend.ts` here | sent only over TLS (`TRUST_PROXY=1` makes `req.secure` see LiteSpeed's `X-Forwarded-Proto`) |
| Rate limiting | `backend/src/modules/auth/rate-limit.ts` | keys on the client IP; `TRUST_PROXY=1` is required |
| Student national ID | `national-code.ts` (HMAC lookup + AES-256-GCM at rest) | unchanged; both keys must be set before first boot |
| Upload validation | `game-packages.service.ts` + `html5-package.js` | unchanged; files stay in PostgreSQL |
| Source exposure | nginx `location ^~ /src/ { return 404; }` in the image, `classifyStaticPath()` here | `/src/…` other than `/src/styles/` and `/src/assets/` answers 404 |

No secret value is stored in this repository. The two national-code keys and the database
password are set in cPanel's environment only.

## 14. What must still be verified on the host

The following were **not** executed in this environment and are not claimed as working:

1. **LiteSpeed + Passenger integration.** No cPanel or LiteSpeed instance exists here.
   The first check on the host is that `https://exam.xdars.ir/` returns the page and
   `https://exam.xdars.ir/api/v1/health` returns JSON from the same process.
2. **The `PORT` socket handoff.** Passenger passes a Unix socket path in `PORT`; the API
   listens on it when `PORT` is not numeric (`backend/src/main.ts`). Both branches were
   exercised locally (numeric port here, socket path in a smoke test), but not under
   Passenger itself.
3. **`X-Forwarded-Proto` from LiteSpeed.** With `TRUST_PROXY=1`, confirm the response to
   `curl -sI https://exam.xdars.ir/` carries `Strict-Transport-Security`. If it does not,
   LiteSpeed is not sending the header and the application is correctly refusing to send
   HSTS over a connection it cannot prove is TLS.
4. **Node.js 24 on the host.** The build and the API are exercised on Node 24 in the test
   run recorded for this branch; the host's own Node 24 build is cPanel's.
5. **`class.xdars.ir` and the Blitz deployment.** Untouched by this change; the Blitz
   container path (`Dockerfile`, `deploy/start.sh`, `deploy/nginx.conf`) is unchanged.

## 15. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Shared exam engine not found (src/core/grading.js)` | `CMEC_REPO_ROOT` wrong, or `src/` not uploaded | point it at the application root |
| `CMEC_STATIC_ROOT does not contain index.html` | the page was not built | run `deploy/cpanel/build.sh` |
| `DATABASE_URL is not configured` | environment not set for the application | add it in cPanel and restart |
| `APP_ORIGIN must list the application origin in production` | missing/incorrect origin | set exactly `https://exam.xdars.ir` |
| `NATIONAL_CODE_HMAC_KEY must be set to at least 32 characters` | key missing or too short | generate with `openssl rand -base64 48` |
| Page loads, every API call 403 | a reverse proxy added an `Origin` that is not `APP_ORIGIN` | fix `APP_ORIGIN`; never disable the guard |
| Sign-in succeeds but the next request is 401 | cookies not `Secure`, or `NODE_ENV` is not `production` | set `NODE_ENV=production` |
| All clients rate-limited at once | `TRUST_PROXY` unset | set `TRUST_PROXY=1` |
| `/api/v1/health/ready` returns 503 | PostgreSQL unreachable | check `DATABASE_URL`, the database service, and `pg_hba.conf` |
