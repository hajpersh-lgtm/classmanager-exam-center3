# Deployment on TNTcloud cPanel (LiteSpeed, Node.js 24)

A Docker-free deployment of Xdars Exam Center on `exam.xdars.ir`, for a host with
cPanel, Node.js 24, PostgreSQL and a LiteSpeed web server. It changes no product
behaviour and weakens no security control: the page and the API are served from
**one origin**, exactly like the shipped image.

This runbook was written against main after PR #28 (`250e26c`). It
describes what the code in this repository actually does. Everything that can only be
confirmed on the host itself is listed in [§15](#15-what-must-still-be-verified-on-the-host)
and is **not** claimed as verified.

Releases are published separately, over FTPS, by the approved workflow described in
[APPROVED-PUBLISHING.md](APPROVED-PUBLISHING.md) and [FTPS-CRON-RELEASE.md](FTPS-CRON-RELEASE.md);
this runbook covers the host itself.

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
| Node.js | 24.x (the project targets Node 22+; 24 is what TNTcloud provides). `deploy/cpanel/build.sh` refuses anything older than 22 with an explicit message |
| Package manager | `npm` (the repository ships `package-lock.json` for root and backend) |
| PostgreSQL | **16 or 18** are the tested targets (CI runs the full backend suite on both); 13+ still works (see §7 for the evidence). TNTcloud reports **18.7**, which the operator confirms with `SHOW server_version` (§8 step 3) |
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
    ├── assets/app.<16-hex-fingerprint>.js
    └── src/{styles,assets}/
```

`/home/<CPANEL_USER>/public_html` stays empty apart from the `.htaccess` cPanel writes for
the application. `src/` must be present at runtime: `backend/src/shared/engine.ts` loads
`src/core/{util,scoring,schema,taxonomy,grading,game-engine,html5-package,html5-prompt}.js`
from `CMEC_REPO_ROOT`. A build that uploads only `backend/dist` fails at boot with
`Shared exam engine not found`.

### Static-asset cache policy

The current TNTcloud deployment has a host-specific LiteSpeed mapping for the
published files under `/home/xdars/xdars/public`. Although this directory is
outside the domain's `public_html/exam` document root, an HTTP probe confirmed
that a response for `/assets/<fingerprinted-file>` reads the
`/home/xdars/xdars/public/.htaccess` file: a temporary marker header placed
there appeared on the real asset response. The same probe was not affected by
`/home/xdars/public_html/exam/.htaccess`. Treat this observed mapping as the
source of truth for the current TNTcloud host; do not assume it applies to
another hosting layout without testing.

The frontend build therefore generates `public/.htaccess` every time it
recreates the `public/` tree, and the cPanel release package ships and validates
that file. Its rules:

- un-fingerprinted static files (CSS, JS, images and fonts): `Cache-Control: no-cache`;
- 16-hex fingerprinted static assets: `Cache-Control: public, max-age=31536000, immutable`.

The fingerprinted rule follows the general static rule and overrides it for
content-addressed filenames. The two real responses were checked with
`curl`: the app JS returned the immutable one-year policy, while the
un-fingerprinted stylesheet returned `no-cache`.

HTML and SPA fallback responses continue to use `no-cache`; API responses
continue to use `no-store`. Both were independently confirmed on Production.
Do not place the asset rules in `public_html/exam/.htaccess`: the actual static
asset response did not inherit them. Do not remove the generated
`public/.htaccess` from the build or release package, or the successful
Production cache behavior will be lost on the next release.

#### Manual check against a deployed host

Run these from any machine with `curl` (replace the host; nothing is changed on
the server):

```sh
BASE=https://exam.example.ir
APP=$(curl -fsS "$BASE/" | sed -n 's#.*<script src="/assets/\(app\.[a-f0-9]\{16\}\.js\)"></script>.*#\1#p')

# fingerprinted JS: 200 + immutable one-year cache (GET and HEAD)
curl -sSI "$BASE/assets/$APP" | grep -iE '^(HTTP/|cache-control|etag|last-modified|x-powered-by)'
curl -sS -D - -o /dev/null -H 'Range: bytes=0-15' "$BASE/assets/$APP" | grep -iE '^(HTTP/|content-range|cache-control)'

# query string does not bypass the policy
curl -sSI "$BASE/assets/$APP?v=1" | grep -i '^cache-control'

# un-fingerprinted stylesheet: no immutable
curl -sSI "$BASE/src/styles/app.css" | grep -i '^cache-control'

# HTML: no-cache
curl -sSI "$BASE/" | grep -i '^cache-control'

# missing asset: 404 text/plain, not the SPA page
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' "$BASE/assets/does-not-exist.0123456789abcdef.js"

# sensitive API: no-store
curl -sSI "$BASE/api/v1/auth/me" | grep -i '^cache-control'
```

#### Lighthouse (mobile and desktop)

Lighthouse needs a real Chrome/Chromium; it was **not** run in the build
environment (no Chrome is installed there), so no score is claimed here. Run it
on a machine with Chrome against the deployed host (or a local production
build). The product target is above 98 in all four categories, measured without
disabling audits or editing the scores:

```sh
BASE=https://exam.example.ir
CHROME_PATH=$(command -v google-chrome || command -v chromium || command -v chromium-browser)

# mobile (Lighthouse's default mobile emulation and throttling)
npx --yes lighthouse "$BASE/" \
  --only-categories=performance,accessibility,best-practices,seo \
  --chrome-path="$CHROME_PATH" --output=json --output-path=./lh-mobile.json --quiet

# desktop
npx --yes lighthouse "$BASE/" \
  --preset=desktop \
  --only-categories=performance,accessibility,best-practices,seo \
  --chrome-path="$CHROME_PATH" --output=json --output-path=./lh-desktop.json --quiet
```

The sign-in page is the only screen reachable without a session; screens behind
the sign-in (teacher dashboard, exam runner) need a manual authenticated run
with `--extra-headers` or Chrome's user-data-dir after signing in. Note that
the `noindex, nofollow` policy intentionally caps the SEO category's
indexability audit; do not remove it to raise the score.

## 4. Build

Run the build script — never the npm steps by hand — from any directory:

```sh
/home/<CPANEL_USER>/xdars/deploy/cpanel/build.sh
```

### Why not run npm yourself

A cPanel Terminal has a CloudLinux *nodevenv* activated
(`~/nodevenv/<app>/<version>`): `PATH` points into it and the environment exports npm
settings such as `npm_config_prefix`. npm resolves "the project" from the current
directory plus those settings, so a command started in the wrong place builds the
virtualenv instead of the repository. The three failures seen on the host:

| Command | Started in | Error |
| --- | --- | --- |
| `npm ci` | a directory without a lockfile (e.g. `$HOME`) | `EUSAGE: npm ci can only install with an existing package-lock.json` |
| `npm install` | `~/nodevenv/<app>/<version>/lib` | `ENOENT: … /nodevenv/<app>/<version>/lib/package.json` |
| `npm ci` | anywhere, with `npm_config_global=true` exported | `ECIGLOBAL: npm ci does not work for global packages` |

`deploy/cpanel/build.sh` removes both sources of ambiguity:

- the project root comes from the script's own path (`deploy/cpanel/../..`), never `$PWD`;
- npm is the CLI that belongs to the running `node`
  (`<node dir>/../lib/node_modules/npm/bin/npm-cli.js`), executed directly rather than
  through a `PATH` shim (`CMEC_NODE_BIN` / `CMEC_NPM_CLI` override both);
- inherited `npm_config_prefix`, `npm_config_global`, `npm_config_globalconfig`,
  `npm_config_local_prefix`, `npm_config_production` (and their uppercase forms) are
  dropped for every command, and `NODE_ENV` is pinned to `development` while building;
- every command names its project explicitly: `--prefix <dir> --location=project`.

Before any of that, the script reads the version the resolved binary reports and refuses
**Node.js older than 22** with the version it found:

```
build failed: Node.js v20.11.1 is too old: the build needs Node.js 22 or newer
(Node.js 24 on the cPanel host). Activate a newer Node.js version in cPanel's
Node.js Selector, or point CMEC_NODE_BIN at one.
```

That is the failure a stale nodevenv produces; without the guard it surfaces much later
as an unrelated `tsc`/`terser` error. Nothing is installed or built before the guard runs.

### Steps

1. `npm ci --include=dev` at the root — installs `terser`, the only frontend build
   dependency. `--include=dev` is explicit because cPanel's *Production* application mode
   exports `NODE_ENV=production`, which would otherwise skip it.
2. `node tools/build-frontend.mjs` — writes `public/index.html`, the fingerprinted
   app/recovery/brand assets; copies `src/styles` and `src/assets`; and publishes
   **no** source maps and **no** source modules.
3. `rm -rf node_modules` at the root: the root package exists only to build the page, and
   the served tree must not carry it.
4. `npm ci --include=dev` in `backend/`, `npm run build` (TypeScript → `backend/dist`),
   then `npm prune --omit=dev` so the running application has production dependencies only.
5. A runtime-tree check, before the script reports success: `public/index.html`,
   `public/assets/app.<fingerprint>.js`, `public/src/{styles,assets}`, `backend/dist/main.js`,
   `backend/dist/database/run-migrations.js`, `deploy/csp.js`, `deploy/cpanel/server.js`,
   the eight `src/core/*` modules the API loads at run time, `backend/node_modules/@nestjs/core`
   and `backend/node_modules/typeorm` must exist — and `backend/node_modules/typescript`
   and the root `node_modules` must be gone. A release that ships only `backend/dist`
   fails this check instead of failing at boot.

`npm ci` is never replaced by `npm install`: a failing `ci` means `package.json` and the
lockfile disagree **in the repository**, which is fixed in the repository, not worked
around on the host.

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
| `DATABASE_URL` | yes | `postgresql://USER:URL_ENCODED_PASSWORD@/DBNAME?host=%2Fvar%2Frun%2Fpostgresql&port=5432` — the dedicated Exam Center database `xdars_exam`, owned by the least-privilege role `xdars_exam_app` (§7.2). Only a `postgres://` or `postgresql://` string is accepted; anything else stops the boot. TNTcloud reaches PostgreSQL over the Unix socket only — TCP loopback is not usable for this role (§7.3) |
| `APP_ORIGIN` | yes | `https://exam.xdars.ir` (exact origin: scheme + host, no path, no trailing slash, **no `:443`** — a browser never sends the default port, so such an entry could never match) |
| `CMEC_STATIC_ROOT` | yes | `/home/<CPANEL_USER>/xdars/public` (the startup file sets it when unset) |
| `CMEC_REPO_ROOT` | yes | `/home/<CPANEL_USER>/xdars` (the startup file sets it when unset) |
| `NATIONAL_CODE_HMAC_KEY` | yes | at least 32 characters, `openssl rand -base64 48`. Boot fails without it. Never rotate after students register unless you plan the re-keying in `docs/STUDENT-IDENTITY.md` |
| `NATIONAL_CODE_ENC_KEY` | yes | at least 32 characters, `openssl rand -base64 48`, different from the HMAC key. Boot fails without it |
| `TRUST_PROXY` | yes | `1` — LiteSpeed is in front of the application; without it rate limiting keys every request to the proxy IP and HSTS is not sent. A production boot without it logs `[security] TRUST_PROXY is not 1` |
| `PORT` | no | leave empty. Passenger supplies the socket in `PORT`; the API listens on it. A value that is neither a port 1–65535 nor an absolute socket path (starting with `/`) stops the boot |
| `CMEC_API_ORIGIN` | no | leave **empty** (single origin) |
| `CMEC_API_BASE` | no | leave **empty** (single origin) |
| `COOKIE_SAMESITE` | no | leave unset (`lax`) |
| `ACCESS_TOKEN_MINUTES` / `REFRESH_TOKEN_DAYS` | no | `30` / `30` |
| `GAME_CONTENT_TOKEN_CLEANUP_MINUTES` | no | `15` |
| `SUPER_ADMIN_BOOTSTRAP_SECRET` | one time | long random value; remove it once the platform admin exists (`docs/SUPER_ADMIN.md`) |
| `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, `AI_PROVIDER_SETTINGS`, `AI_DAILY_REQUEST_LIMIT` | no | leave **empty/unset**. AI stays disabled, exactly as in the current release |

`APP_ORIGIN` is validated at boot: a missing value, a `*`, a non-https origin or a path
stops the process with an explanatory message instead of serving with a weakened policy.

## 7. PostgreSQL: database and least-privilege user

### 7.1 Supported versions: 16 and 18 tested, 13 is the floor

The schema and the runtime queries were measured against real servers, not assumed:

| Version | Migrations (46) | Full backend suite | Least-privilege owner (non-superuser) |
| --- | --- | --- | --- |
| 12 | — | — | **not supported**: `gen_random_uuid()` is a core function only from 13 |
| 13 | applied | 203/203 | **passes** |
| 14 | applied | — | — |
| 16 | applied | 215/215 | **passes** |
| 18 | applied | 215/215 (18.7) | **passes** |

**16 and 18 are the tested targets.** CI runs the whole backend suite — including
`migrations.postgres.test.ts`, which builds a schema from an empty database, re-runs the
chain to prove idempotency and drops the database again — twice, once per major
(`Backend tests (PostgreSQL 16, Node.js 24)` and `… 18 …`). The TNTcloud host reports
**18.7**; that is the operator's report from `SHOW server_version` (§8 step 3), not
something this repository can confirm from here.

No migration requires a contrib extension, and none needs a superuser.
`1700000000000` used to run `CREATE EXTENSION IF NOT EXISTS pgcrypto` only to obtain
`gen_random_uuid()`, which has been a core function since PostgreSQL 13; that statement is
gone, so a server whose PostgreSQL ships without the `pgcrypto` package migrates normally.
The TNTcloud host is exactly that case: it answered
`extension "pgcrypto" is not available`, which stopped the 3.0.0 deployment on the first
migration.

The one remaining extension, `pg_trgm` in `1700000000400`, is **optional**. It only adds a
trigram index for the question search, so the migration asks `pg_available_extensions`
first and installs it inside a `SAVEPOINT`: a missing package *or* a role without
extension rights skips the index instead of aborting the migration, and the plain btree
`questions_search_idx` always exists. **13 is the floor** (core `gen_random_uuid()`). No
other statement needs a newer server: there are no generated columns,
`NULLS NOT DISTINCT` indexes, `MERGE` or other 14/15+ syntax.

No statement in the migrations needs a server newer than 13. **The host's actual version
is still a prerequisite to check, not something this repository can confirm** (§8 step 3):
if `SHOW server_version` answers below 13, the deployment is not supported.

### 7.2 Database and least-privilege user

```sql
-- as the PostgreSQL superuser (cPanel → PostgreSQL Databases, or psql)
CREATE DATABASE xdars_exam ENCODING 'UTF8' TEMPLATE template0;
CREATE ROLE xdars_exam_app LOGIN PASSWORD '<STRONG_PASSWORD>';

\connect xdars_exam
-- No migration creates an extension the server may not have, so the owner only
-- needs the schema rights below; no superuser step is required.
GRANT CONNECT ON DATABASE xdars_exam TO xdars_exam_app;
GRANT USAGE, CREATE ON SCHEMA public TO xdars_exam_app;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO xdars_exam_app;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO xdars_exam_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO xdars_exam_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO xdars_exam_app;
ALTER DATABASE xdars_exam OWNER TO xdars_exam_app;   -- simplest and sufficient for a dedicated DB
```

The application is the only client of this database. Do not run migrations against
any database that is not the dedicated Exam Center one.

**No superuser step is required for the migrations.** They create no extension the server
has to provide: `gen_random_uuid()` is core, and `pg_trgm` is optional — installed when the
server ships it *and* the role may create it, skipped otherwise. If a host does ship
`pg_trgm` and you want the trigram index, the database owner creates it; if PostgreSQL
answers `extension "pg_trgm" is not available` or `permission denied to create extension`,
the migration logs nothing and completes without the index. Never grant superuser to the
application role to change that.

On PostgreSQL 15+ the `public` schema grants no `CREATE` to ordinary roles by default;
the `GRANT USAGE, CREATE ON SCHEMA public` above is what keeps the migrations working
there. A database created by the same role that runs the migrations (the common cPanel
case) already owns its schema and needs no extra step.

`DATABASE_URL` may carry `?sslmode=require` when the database is reached over a network;
for a local socket database on the same host TLS does not apply.

### 7.3 Connecting over the Unix socket (TNTcloud)

Only the Unix socket works for the application role on this host; TCP loopback is not
available to it. The verified connection string puts the database name after an empty host
and passes the socket directory and port as query parameters:

```
postgresql://xdars_exam_app:URL_ENCODED_PASSWORD@/xdars_exam?host=%2Fvar%2Frun%2Fpostgresql&port=5432
```

- `@/xdars_exam` — no host before the `/`; the socket directory comes from `host`;
- `host=%2Fvar%2Frun%2Fpostgresql` — `/var/run/postgresql`, percent-encoded;
- `URL_ENCODED_PASSWORD` — the password percent-encoded (`@`, `:`, `/`, `#`, `%`, `&`
  must be encoded);
- quote the whole value in the shell, because the URL contains `&`.

`psql "$DATABASE_URL" -c 'select current_user, current_database()'`,
`deploy/cpanel/migrate.sh --yes` and the API all read the same value: the API requires the
string to start with `postgres://` or `postgresql://`. The migration gate parses the same
value and accepts this socket form because the `host` parameter names an **absolute** socket
directory (`/var/run/postgresql`); the database name is still read from the path, so
`xdars_exam` needs the same `CMEC_MIGRATE_CONFIRM=yes` decision as any other real database.
A URL with an empty host and no absolute `host` parameter — or a relative one, which the
driver would read as a TCP host name — is refused with exit code 2 before any connection is
opened, exactly like a URL that does not parse (`docs/MIGRATION.md` §1.3.1).
A socket connection never leaves the host, so no `sslmode` is needed.

## 8. Migration runbook

The application **never** migrates on startup — `deploy/cpanel/server.js` starts only the
API. Production code publishing remains the GitHub Actions → explicit FTPS → host release-agent
flow; this section is only about the separate database operation. The publish workflow and
host agent do not execute migrations. A migration-bearing release must not be dispatched until
the target compiled runner has been executed against the host database and verified. The
workflow input `migration_preapproved` is an attestation of completed work, not an executor.

**The migration must run before the new release starts — and on this host that means before the
release is published.** The API reads the schema during bootstrap, not only while serving
requests: `backend/src/main.ts` calls `signUnsignedRegistryRows()` before the HTTP listener exists,
and that function reads `cmq_question_registry`, created by
`1700000004500-CmqQuestionRegistry`. A process started against a database that has not been
migrated throws `42P01: relation "cmq_question_registry" does not exist` and exits without
answering anything. The release agent copies the files, writes `.deployed-sha`, touches
`tmp/restart.txt` and probes health in one run within one cron tick, so there is no window between
"the new files are on disk" and "Passenger starts the new code" in which the migration could still
be applied — and the agent never runs SQL. Apply the migration first (§8 steps 1–5, or
`docs/MIGRATION-ARTIFACT.md` §5), then publish. `docs/MIGRATION.md` §1.4.1 states the same rule
from the database side.

If the order is inverted, the release does not half-work: the new process never reaches the
listener, so `/health`, `/api/v1/health` and `/api/v1/health/ready` are answered by the web server
for an application that is not serving, the agent keeps the answer as `startupError` in its report,
and the run is recorded `rolled_back` with the previous files restored and the previous commit
proven serving again (§10). That rollback does not touch the database — see §13.

1. **Schedule a maintenance window** and prevent writes while the schema changes. The
   application is managed by cPanel Node.js/Passenger; this is not a Docker deployment.
2. **Backup.** `pg_dump -Fc "$DATABASE_URL" > pre-release-$(date +%F).dump` and verify it
   with `pg_restore --list pre-release-$(date +%F).dump`.
3. **Check the PostgreSQL version and schema baseline.**
   `psql "$DATABASE_URL" -c 'SHOW server_version;'` and
   `psql "$DATABASE_URL" -c 'SELECT name FROM migrations ORDER BY id DESC LIMIT 1;'`.
   For the Content Studio branch based on the deployed 3.0.1 commit, the expected current
   migration is `CmqImportApproval1700000003400`. Stop if the actual baseline differs.
4. **Run the official one-shot runner** only after the target build is present on the host:
   `deploy/cpanel/migrate.sh --yes`. It requires the direct host `DATABASE_URL` in the
   process environment and a built `backend/dist/database/run-migrations.js`; it refuses
   an unset URL and requires explicit confirmation for a real database. Never commit or
   print database credentials.
5. **Verify** the migration ledger. A fresh database has 46 registered migrations. When
   upgrading from the `CmqImportApproval1700000003400` baseline, verify all eleven subsequent
   migrations: the seven Content Studio migrations ending at
   `ContentStudioProviderCredentials1700000004100`, followed by the four CMQ migrations
   `CmqAutoGradeOnlyReviewMode1700000004200`, `CmqSourceDocuments1700000004300`,
   `CmqIntegrityConstraints1700000004400` and `CmqQuestionRegistry1700000004500`.
   See §1 of `docs/MIGRATION.md` for the complete registry and order.
6. **Restart and verify** the application only after schema verification. Check
   `https://exam.xdars.ir/api/v1/health/ready` and `/api/v1/health`. Health proves the
   running commit, not that the database schema is current.

Each migration runs in its own transaction (`transaction: 'each'`): a failed run stops at
the failing migration and rolls that migration back completely, while earlier committed
migrations stay applied. The chain is resumable after the cause is understood.

**Important for the current FTPS-only release path:** the workflow uploads and applies a
release automatically, but has no remote command channel to place a not-yet-published compiled
migration runner on the host and execute it before application restart. Therefore the
Content Studio migration release remains blocked until a separately reviewed host-side
execution mechanism is implemented. Do not mark `migration_preapproved` just to bypass this
gap.
## 9. Creating the first super admin (one time)

Migrations never create an account: a fresh database has no user at all. The platform
administrator is created once, through the secret-gated bootstrap endpoint, **after** the
migrations in §8 and **before** the system is handed over. Full security model:
`docs/SUPER_ADMIN.md`.

### 9.1 Set the one-time secret

Generate a long random value and put it in the application's environment (cPanel →
Setup Node.js App → Environment Variables) as `SUPER_ADMIN_BOOTSTRAP_SECRET`:

```sh
openssl rand -base64 48      # copy the value into cPanel, never into a file in the repo
```

Restart the application. The endpoint is **disabled** while the variable is unset or
shorter than 16 characters.

### 9.2 Create the account

Run this from any machine that can reach the site (the initial password must be at least
12 characters — it is the administrator's temporary password):

```sh
curl -sS -X POST https://exam.xdars.ir/api/v1/admin/bootstrap \
  -H 'Content-Type: application/json' \
  -H "X-Super-Admin-Bootstrap-Secret: $SUPER_ADMIN_BOOTSTRAP_SECRET" \
  -d '{"name":"مدیر کل","email":"admin@exam.xdars.ir","password":"<A-STRONG-TEMPORARY-PASSWORD>"}'
```

Expected: `{"ok":true,"user":{... "role":"super_admin" ...}}`. The response never contains
a password hash, the password or the secret.

What the server guarantees (each enforced in code, not only in the UI):

- a second call returns `409`, even with the correct secret — there is exactly one
  platform admin, also enforced by the partial unique index `users_single_platform_admin_uq`;
- a wrong or missing secret returns `403`; ten attempts per IP per 15 minutes are allowed;
- an email that already belongs to another account is refused instead of promoted;
- the account is created with `must_change_password = true`;
- the action is written to `audit_events` as `admin.bootstrap.created`.

### 9.3 First sign-in and the forced password change

1. Sign in at `https://exam.xdars.ir/` through the normal sign-in form (role **معلم**) with
   the email and temporary password from §9.2.
2. The server reports `mustChangePassword: true` and the page opens the password-change
   screen. Until the password is changed, **every** admin route answers `403` — this is
   server-side, not a UI hint.
3. Choose a new password of at least 12 characters. `POST /api/v1/auth/password` enforces
   the same 12-character floor for the platform administrator on every later change.

### 9.4 Close the bootstrap door

Delete `SUPER_ADMIN_BOOTSTRAP_SECRET` from the cPanel environment and restart the
application. The endpoint then answers `403` for everyone; the existing administrator is
unaffected. Keep the secret out of Git, the document root, logs and screenshots.

### 9.5 If the bootstrap is refused

| Answer | Cause |
| --- | --- |
| `403` `راه‌اندازی مدیر کل روی این سرور فعال نیست` | `SUPER_ADMIN_BOOTSTRAP_SECRET` unset or shorter than 16 characters, or the process was not restarted |
| `403` `کلید راه‌اندازی مدیر کل معتبر نیست` | the header does not match the configured secret |
| `409` `حساب مدیر کل از قبل ایجاد شده است` | an admin already exists — sign in instead; do not try to mint a second one |
| `409` `این ایمیل قبلاً ثبت شده است` | the email belongs to an existing teacher/student account; use another address |
| `429` | ten failed bootstrap attempts from this IP; wait 15 minutes |

## 10. Health and readiness

| Path | Meaning |
| --- | --- |
| `/api/v1/health` | liveness plus release identity (`version`, `deployedCommit`) — the deploy agent's commit probe; no diagnostics |
| `/api/v1/health/live` | liveness only — `{"status":"ok"}`, no dependency is touched |
| `/api/v1/health/ready` | readiness — `200` with `{"status":"ok"}` only while PostgreSQL answers `SELECT 1`, `503` otherwise |
| `/api/v1/health/db` | compatibility alias of readiness — the same `200`/`503` contract, no diagnostics |
| `/health` | unversioned liveness (`{"status":"ok","version":"…"}`) |

`/api/v1/health` is the only public route that returns metadata, and only because
`apply-release.mjs` requires `deployedCommit` to equal the release commit it just
wrote. It exposes no secret, host name, database detail or diagnostic. Both probes
are honest: `/ready` and `/db` answer `503` while `SELECT 1` fails, so a monitor
cannot read a dead database as healthy. Point an uptime monitor at
`/api/v1/health/ready` and alert on a non-`200`. Crash handling is cPanel's: the
application mode is Production and Passenger restarts the process; a crash loop is visible
in `~/logs` and in the application's stderr log. Set `NODE_ENV=production` so an
unexpected exit is a startup configuration error (missing key, bad `APP_ORIGIN`) rather
than a silent half-working instance.

**A release that fails during bootstrap answers none of these paths**, and that is the one failure
the probes cannot describe. `backend/src/main.ts` reads the schema before the listener exists, so a
process started against an unmigrated database — or with a missing key or a bad `APP_ORIGIN` —
exits instead of serving: LiteSpeed answers every route above itself, with a plain-text/HTML `5xx`
or `404` rather than the API's JSON, and no `deployedCommit` is reported at all. The reason is in
the application's stderr log (`~/logs`, the text Passenger puts on its "could not be started"
page) and, for a release applied by the agent, in the `startupError` field of `report.json`. The
agent reads the missing `200` as a failed release: it restores the files it replaced, proves the
previous commit serving again and reports `rolled_back` (§13).

Logging: the API writes to stdout/stderr only. It never logs request bodies, tokens,
national codes or the two national-code keys; a startup configuration error names the
missing variable, never a value.

## 11. Backup and restore

```sh
# backup (application stopped or during a quiet window)
pg_dump -Fc "$DATABASE_URL" > xdars-$(date +%F-%H%M).dump
pg_restore --list xdars-*.dump | head          # verify the archive opens

# restore into an empty database, over the Unix socket (TCP loopback is not available)
createdb -h /var/run/postgresql -U postgres xdars_exam_restore
pg_restore -d 'postgresql://postgres@/xdars_exam_restore?host=%2Fvar%2Frun%2Fpostgresql&port=5432' \
  --clean --if-exists xdars-*.dump
```

Game packages live in PostgreSQL (`bytea`), so a database dump is a complete backup of the
application data. There is no upload directory and no local file store to back up. The
repository itself (code, `deploy/`, `docs/`) is in Git; `public/` and `backend/dist/` are
generated and are rebuilt by `deploy/cpanel/build.sh`.

Compatibility rules between releases are in `docs/BACKUP-COMPATIBILITY.md`.

## 12. Updating a release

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

## 13. Rollback

Application rollback: check out the previous release, run `deploy/cpanel/build.sh`, restart.
This is a host operation, not the publish workflow: `publish.yml` publishes only the head of `main`
and treats an older commit as High Risk (see `docs/APPROVED-PUBLISHING.md`).
The schema stays as it is — see `docs/ROLLBACK.md` for which older release can read the
new schema. Database rollback is the verified `pg_dump` restore from §11; there is no
down-migration command in this repository.

**An application rollback does not roll the database migration back.** The agent's automatic
rollback after a failed health check restores the files it replaced, puts the previous
`.release-manifest.json` and `.deployed-sha` back and proves the previous commit serving again
(`docs/FTPS-CRON-RELEASE.md` §*Applying, verifying, rolling back*); a manual rollback checks out
the previous release and rebuilds. Neither path runs SQL, drops a table or un-applies a migration:
the schema stays where the last migration run left it, and an older release is served against it.
That is deliberate: the migrations add tables and columns rather than rewriting the ones a running
release reads, and they never delete data (`docs/MIGRATION.md` §2), so the previous release keeps
working against the newer schema. It also means the way out of a failed release is *forward*:
apply the migration that is still pending, fix the cause, and publish again. The runner is
idempotent and the chain is resumable, so it continues at the first unapplied migration
(`docs/MIGRATION.md` §1.4). If the
schema itself has to go back, stop the application and restore the verified dump from §11; the
`down()` methods in the migrations are for the test suite, not a release step (§1.5 of
`docs/MIGRATION.md`).

## 14. Security controls preserved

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

## 15. What must still be verified on the host

The following were **not** executed in this environment and are not claimed as working:

1. **The host's PostgreSQL version.** 16 and 18 were verified with the full suite here
   (§7.1), and CI repeats it for both majors; the host is reported as 18.7, but that is
   confirmed only by
   `psql "$DATABASE_URL" -c 'SHOW server_version;'` on the host. Below 13 the deployment
   is not supported.
2. **The first bootstrap on the host.** The bootstrap flow was exercised end to end in a
   production-mode run (§9), but never against the TNTcloud database. Treat §9 as the
   checklist: `403` without the secret, one `200`, `409` on the second call, then a forced
   password change.
3. **LiteSpeed + Passenger integration.** No cPanel or LiteSpeed instance exists here.
   The first check on the host is that `https://exam.xdars.ir/` returns the page and
   `https://exam.xdars.ir/api/v1/health` returns JSON from the same process.
4. **The `PORT` socket handoff.** Passenger passes a Unix socket path in `PORT`; the API
   listens on it when `PORT` is not numeric (`backend/src/main.ts`). Both branches were
   exercised locally (numeric port here, socket path in a smoke test), but not under
   Passenger itself.
5. **`X-Forwarded-Proto` from LiteSpeed.** With `TRUST_PROXY=1`, confirm the response to
   `curl -sI https://exam.xdars.ir/` carries `Strict-Transport-Security`. If it does not,
   LiteSpeed is not sending the header and the application is correctly refusing to send
   HSTS over a connection it cannot prove is TLS.
6. **Node.js 24 on the host.** CI runs `deploy/cpanel/build.sh` itself on Node.js 24 (job
   *cPanel build (Node.js 24)*) and asserts the release tree, but the host's own Node 24
   build is cPanel's, with its nodevenv and its npm.

## 16. Troubleshooting

### The sharp native binding (student photos)

sharp ships its native binding as a prebuilt `.node` file inside
`@img/sharp-linux-x64`, and the API loads it with `dlopen`. Measured on the release
toolchain (Node.js 24.24.0, sharp 0.35.6, libvips 8.18.8, linux-x64):

- the published tarball stores the binding as `0644`, and npm extracts every tarball entry
  with its stored mode masked by the installing process's umask — `npm ci` produces `0644`
  under umask `022` and `0600` under a hardened umask `077`;
- `dlopen` needs **read** permission only: `0644` loads for any user, `0600` fails with
  `ERR_DLOPEN_FAILED … Permission denied`, and `0755` loads exactly like `0644` — the exec
  bit is never what makes the difference;
- a `chmod 755` on the binding therefore only ever helps by restoring the read bits, and a
  recursive `chmod -R` is never needed.

`deploy/cpanel/build.sh` pins `umask 022` for its installs, then runs
`deploy/cpanel/verify-sharp-native.js`, which adds the read bits to the binding files sharp
actually ships (never an exec or write bit, never recursively), loads sharp and encodes a
1×1 WebP. A host that cannot use the binding fails the build with the file, its mode, its
owner and the directory modes, instead of failing at the first photo upload.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `ENOENT … /nodevenv/<app>/<version>/lib/package.json` | npm was run by hand inside the cPanel nodevenv | run `deploy/cpanel/build.sh`; never run `npm install` in a cPanel Terminal (§4) |
| `EUSAGE: npm ci can only install with an existing package-lock.json` | npm ran outside the project directory | run `deploy/cpanel/build.sh` (§4) |
| `ECIGLOBAL: npm ci does not work for global packages` | `npm_config_global` exported by the nodevenv | run `deploy/cpanel/build.sh`; it drops the setting (§4) |
| `build failed: … the build did not produce: …` | a step did not run or `src/core`/`deploy/` is missing | read the line above; rebuild from a complete checkout |
| `Could not load the "sharp" module … ERR_DLOPEN_FAILED … Permission denied` | npm extracted sharp's `.node` binding without its read bits — an install under a hardened umask (e.g. `077`), or by a user other than the one running the app | run `deploy/cpanel/build.sh`; it pins `umask 022`, and the binding check repairs only that file (§16) |
| `sharp native binding check failed: … this is not a mode problem …` | the binding is readable but the host cannot load it (glibc below 2.28, missing SSE4.2, wrong architecture) | use a supported host and Node.js version; no permission change fixes this |
| `Shared exam engine not found (src/core/grading.js)` | `CMEC_REPO_ROOT` wrong, or `src/` not uploaded | point it at the application root |
| `CMEC_STATIC_ROOT does not contain index.html` | the page was not built | run `deploy/cpanel/build.sh` |
| `DATABASE_URL is not configured` | environment not set for the application | add it in cPanel and restart |
| `APP_ORIGIN must list the application origin in production` | missing/incorrect origin | set exactly `https://exam.xdars.ir` |
| `NATIONAL_CODE_HMAC_KEY must be set to at least 32 characters` | key missing or too short | generate with `openssl rand -base64 48` |
| Page loads, every API call 403 | a reverse proxy added an `Origin` that is not `APP_ORIGIN` | fix `APP_ORIGIN`; never disable the guard |
| Sign-in succeeds but the next request is 401 | cookies not `Secure`, or `NODE_ENV` is not `production` | set `NODE_ENV=production` |
| All clients rate-limited at once | `TRUST_PROXY` unset | set `TRUST_PROXY=1` |
| `/api/v1/health/ready` or `/api/v1/health/db` returns 503 | PostgreSQL unreachable (both probes report `503` while `SELECT 1` fails) | check `DATABASE_URL`, the database service, and `pg_hba.conf` |
| Migration: `extension "pgcrypto" is not available` | release 3.0.0 ran `CREATE EXTENSION pgcrypto` on a server without that package | update to a release with the fixed `1700000000000` (§7.1) and re-run; the failed migration left nothing behind, so the run resumes (§8) |
| Migration: `extension "pg_trgm" is not available`, or `permission denied to create extension` | the server ships no contrib package, or the role may not create extensions | nothing to do — the optional trigram index is skipped and the migration completes (§7.1) |
| Bootstrap answers `409` | an administrator already exists | sign in; there is exactly one platform admin by design (§9.5) |

## 17. Release checklist

In order, on the host:

1. Application root outside `public_html`, tree uploaded (§3).
2. `deploy/cpanel/build.sh` finishes; its runtime-tree check passes, so `public/index.html`,
   `backend/dist/main.js` and the `src/core/*` modules the API loads are in place (§4).
3. cPanel Node.js application created with Node 24, startup file `deploy/cpanel/server.js` (§5).
4. Environment variables set: `DATABASE_URL`, `APP_ORIGIN`, the two national-code keys,
   `TRUST_PROXY=1`, and `SUPER_ADMIN_BOOTSTRAP_SECRET` for the first run only (§6).
5. `psql "$DATABASE_URL" -c 'SHOW server_version;'` reports 16 or 18 (the host reports 18.7; 13 is the floor, §7.1).
6. Backup taken and verified, then `deploy/cpanel/migrate.sh --yes` — all pending migrations (46 total on a fresh database; eleven after the `CmqImportApproval1700000003400` baseline: seven Content Studio and four CMQ migrations) (§8).
7. Application started; `/api/v1/health/ready` is `200` and `/api/v1/health` reports the released commit (§10).
8. First super admin created with the bootstrap secret; second call returns `409` (§9).
9. First sign-in forces the password change; `GET /api/v1/admin/overview` then answers `200` (§9.3).
10. `SUPER_ADMIN_BOOTSTRAP_SECRET` removed and the application restarted (§9.4).
11. `curl -sI https://exam.xdars.ir/` carries `Strict-Transport-Security`, and the page
    policy carries `connect-src 'self'` (§15).
