# Environment variables — Xdars 3.0.0

Every deployment-specific value comes from the environment. Nothing secret is read from the
repository, the browser bundle or the standalone HTML build. This page describes each variable
as the code actually reads it (`backend/src/config.ts`), what happens when it is missing, and
how to produce a safe value.

Legend: **Required** — the API refuses to serve without it. **Production** — required only
when `NODE_ENV=production`. **Optional** — the feature degrades in a stated way.

## Core

| Variable | Required | Format | Purpose / behaviour when missing |
| --- | --- | --- | --- |
| `NODE_ENV` | no (default `development`) | `production` \| `development` | Enables production behaviour: `Secure` session cookies and the startup key guard. Any other value keeps development behaviour. |
| `DATABASE_URL` | **yes** | `postgres://user:pass@host:5432/db` or `postgresql://…` (add `?sslmode=require` for a managed database); over a Unix socket `postgresql://user:URL_ENCODED_PASSWORD@/db?host=%2Fvar%2Frun%2Fpostgresql&port=5432` | The only database connection. Missing → the process exits with `DATABASE_URL is not configured`. Any other scheme (a copied `mysql://`/`mongodb://` URL) → the process exits with `DATABASE_URL must be a postgres:// or postgresql:// connection string`. PostgreSQL 16 and 18 are the tested versions; 13 is the floor. The socket form is what the cPanel/LiteSpeed host uses: the empty host plus the `host` query parameter reach the `pg` driver unchanged, the password and the socket path are percent-encoded, and the value must be quoted in the shell because it contains `&`. |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | alternative to `DATABASE_URL` | — | Used to build a connection string when `DATABASE_URL` is absent, so a password can stay out of a URL. `PGHOST`, `PGUSER` and `PGDATABASE` are all needed. `PGHOST` is a TCP host only; a Unix socket needs the `DATABASE_URL` form with `?host=%2F…`, which these variables cannot express. |
| `PORT` | no (default `4000`) | integer `1`–`65535`, or an **absolute** Unix socket path (starting with `/`) | Port the API listens on. The production image forces `4000` internally (nginx proxies to it); do not set it to the public port. A Passenger/cPanel application supplies a socket path here and the API listens on it instead of a TCP port. Anything else (`0`, `65536`, `4000x`, a relative path) stops the boot with a message naming `PORT`. |
| `APP_ORIGIN` | **Production** | comma-separated HTTPS origins, e.g. `https://exam.xdars.ir` | CORS allowlist and the Origin check on state-changing requests. In production the API refuses to start when it is missing, contains `*`, is not `https`, carries a path/trailing slash, or carries the default port `:443` (a browser never sends it, so the entry could never match a real request). Outside production it defaults to `http://localhost:3000`. |
| `CMEC_API_ORIGIN` | no (default: empty) | comma-separated HTTPS origins, e.g. `https://api.exam.xdars.ir` | The API origin added to the page's `connect-src` CSP. Empty renders `connect-src 'self'`, the single-origin policy. Only `https` origins are accepted (`http` only for loopback); a wildcard, path, query, credentials or an explicit default port is refused and the container does not start. |
| `CMEC_API_BASE` | no (default: empty → `/api/v1`) | `https://api.exam.xdars.ir/api/v1` or a relative path | The API base the page uses (`data-api-base`). The frontend build bakes it into the page and the container start re-validates it: its origin must be listed in `CMEC_API_ORIGIN` and it must equal the value the image was built with. Empty keeps the client on `/api/v1` (same origin). |
| `COOKIE_SAMESITE` | no (default `lax`) | `lax` \| `strict` \| `none` | Session-cookie SameSite policy. Keep `lax` for the shipped same-origin deployment (page and API behind one nginx) **and** for the two-subdomain layout (`https://exam.xdars.ir` for the page, `https://api.exam.xdars.ir` for the API): two subdomains of one registrable domain are the *same site*, so a `Lax` cookie is still sent on the API request. `none` is only for a genuinely cross-site page/API pair; it always ships with `Secure` (the API forces it) and weakens the CSRF posture, so never set it merely because the two hosts are different subdomains. Cookies are host-only (no `Domain` attribute), `HttpOnly` on the tokens, and `Secure` in production. |
| `ACCESS_TOKEN_MINUTES` | no (default `30`) | integer | Access-token lifetime. |
| `REFRESH_TOKEN_DAYS` | no (default `30`) | integer | Refresh-token lifetime. |
| `TRUST_PROXY` | no (default off) | `1` \| anything else | Set to `1` only behind a reverse proxy/load balancer that sets `X-Forwarded-For`. Otherwise rate limiting would key every request to the proxy's IP, and HSTS would never be sent. A production boot without it logs `[security] TRUST_PROXY is not 1`; the cPanel/LiteSpeed deployment requires `1`. |
| `CMEC_ENV` | no (inferred) | `production` \| `staging` \| `development` \| `test` | The deployment's own identity, independent of the Node runtime. `production` and `staging` turn on the production controls (Secure cookies, cross-origin write guard, national-code key assertions) even when `NODE_ENV` was forgotten; `development`/`test` switch them off and log that override. Unset is inferred from deployment signals (an https-only `APP_ORIGIN` with `TRUST_PROXY=1`). Any other value refuses to boot instead of being guessed around. Release tooling reads the same variable to bind a signed release state to its host. |
| `DB_POOL_MAX` | no (default `10`) | integer `1`–`100` | Maximum PostgreSQL connections per process (API, test harness, migration runner). The pool also fails a request after 10 s instead of queueing it forever, and releases idle connections after 30 s. An out-of-range or non-numeric value falls back to 10. |
| `AUTH_BEARER_TOKENS` | no (default on) | `1`/`true`/`on`/`yes` \| `0`/`false`/`off`/`no` | Whether a sign-in/refresh response still carries `accessToken`/`refreshToken` in its JSON body. The shipped client authenticates with the httpOnly cookies only, so `AUTH_BEARER_TOKENS=0` removes the tokens from every response body and proxy log; leave it unset while a Bearer client is still in use. A non-boolean value is reported and the default (tokens in the body) is kept. |
| `CMEC_MIGRATE_CONFIRM` | only for `npm run migrate` on a real database | `yes` | The raw migration runner refuses a target whose database name is not an exact `*_test` / `*_ci` name unless this variable is `yes`. `NODE_ENV`/`CMEC_ENV` never bypass the gate; an unparseable `DATABASE_URL` is refused too. `deploy/cpanel/migrate.sh --yes` sets it for you. Without it the runner exits with code 2 before connecting. See `docs/MIGRATION.md` §1.3.1. |
| `AUTH_DELAY_AFTER` | no | integer ≥ 1 (default `4`) | Failures on one address+account before sign-in starts adding a delay. |
| `AUTH_DELAY_STEP_MS` | no | integer 0–5000 (default `250`) | Growth per failure beyond `AUTH_DELAY_AFTER`. `0` disables the delay entirely. |
| `AUTH_DELAY_MAX_MS` | no | integer 0–10000 (default `2000`) | Hard ceiling on the sign-in delay, so a victim of a distributed attempt is slowed but never blocked. |
| `AUTH_ACCOUNT_SOFT_LIMIT` | no | integer ≥ 1 (default `30`) | Account-wide failures (across all addresses) that add one extra delay step. This is **not** a lock: the account-wide budget never refuses a sign-in (R10-M2). |
| `CMEC_REPO_ROOT` | no (default: process cwd) | absolute path | Where `src/core/*.js` (the shared grading engine) and `deploy/csp.js` are read from. The image sets `/app`; only change it if the working directory changes. |
| `CMEC_STATIC_ROOT` | no (default: empty) | absolute path to the built page, e.g. `/home/user/xdars/public` | Makes this process serve the built page in front of the API, for a host without a reverse proxy (cPanel/LiteSpeed + Passenger). Empty keeps the process API-only, as in the image where nginx serves the page. See `docs/DEPLOYMENT-CPANEL.md`. |
| `GAME_CONTENT_TOKEN_CLEANUP_MINUTES` | no (default `15`) | integer, `0` disables | Interval of the expired game-content-token sweep. |

## Student identity (required for sign-in)

| Variable | Required | Format | Purpose / behaviour when missing |
| --- | --- | --- | --- |
| `NATIONAL_CODE_HMAC_KEY` | **Production** (≥ 32 chars) | high-entropy secret | Keyed HMAC-SHA256 of the normalized national code. It is the lookup key, the uniqueness key and the rate-limit bucket key. Missing in production → the API refuses to start. Missing outside production → the first national-code call fails with `NATIONAL_CODE_HMAC_KEY is not configured`. |
| `NATIONAL_CODE_ENC_KEY` | **Production** (≥ 32 chars) | high-entropy secret | AES-256-GCM key (derived to 32 bytes with SHA-256) for the displayable ciphertext of the national code. Missing → same behaviour as above. |
| `SUPER_ADMIN_BOOTSTRAP_SECRET` | no | high-entropy secret | Enables the one-time super-admin bootstrap route (`X-Super-Admin-Bootstrap-Secret` header). Empty → the route answers 403 and no super admin can be created this way. Remove/rotate it once the first super admin exists. |

Student sign-in is national code + password **only**, and it has no environment variable: the
older username+password and workspace+code+PIN paths are removed from the code, so there is
nothing to switch on.

### Two-subdomain deployment (page and API on separate hosts)

`https://exam.xdars.ir` for the page and `https://api.exam.xdars.ir` for the API is
**same-site**: both are subdomains of `xdars.ir`, so the session cookie needs no weakening.

- `APP_ORIGIN=https://exam.xdars.ir` — the origin the browser sends is the page's, not the API's.
- Leave `COOKIE_SAMESITE` unset (or `lax`); `none` is for genuinely cross-site domains only.
- Point the page at the API with `<html data-api-base="https://api.exam.xdars.ir/api/v1">` (or
  `window.CMEC_API_BASE`). The client already sends `credentials: 'include'` and the
  `X-CSRF-Token` header.
- Extend the page's `connect-src` CSP with the API origin — the shipped policy is
  `connect-src 'self'` (the image serves the page and the API from one origin and proxies
  `/api`), which blocks a cross-subdomain API call until that origin is listed. One pair of
  variables does it, and `deploy/start.sh` refuses to start when the two disagree:

  ```sh
  # build: bakes data-api-base into the page, validated against the allowlist
  docker build \
    --build-arg CMEC_API_ORIGIN=https://api.exam.xdars.ir \
    --build-arg CMEC_API_BASE=https://api.exam.xdars.ir/api/v1 \
    -t xdars:3.0.0 .

  # run: renders the CSP into /etc/nginx/conf.d/default.conf before nginx starts
  docker run -d --name xdars -p 3000:3000 \
    -e CMEC_API_ORIGIN=https://api.exam.xdars.ir \
    -e CMEC_API_BASE=https://api.exam.xdars.ir/api/v1 \
    --env-file /path/to/production.env xdars:3.0.0
  ```

  The rendered page policy becomes
  `connect-src 'self' https://api.exam.xdars.ir`; `script-src`, `object-src 'none'`,
  `base-uri`, `form-action` and `frame-ancestors` are byte-identical to the single-origin
  policy. A wildcard, a non-https origin, a path in `CMEC_API_ORIGIN`, or a base whose origin
  is not listed stops the container instead of serving a page whose own CSP blocks sign-in.
  Leave both variables empty for the single-origin image.

### Generating the national-code keys

```sh
openssl rand -base64 48    # 64 characters, well above the 32-character minimum
```

Generate one value per key, per environment. **Preview and production must use different
keys**; a key must never be shared between environments or committed anywhere.
**The two keys must also differ from each other**: one leaked value must not be both the
lookup key and the decryption key, so a production boot with
`NATIONAL_CODE_HMAC_KEY === NATIONAL_CODE_ENC_KEY` is refused.

### Rotating a national-code key

- **`NATIONAL_CODE_HMAC_KEY` cannot be rotated in place.** It is the only way an existing
  account is found by its national code: after a rotation every student's HMAC no longer
  matches and nobody can sign in by national code until the column is recomputed. Rotate it
  only together with a one-off re-keying procedure (read each row's ciphertext with the old
  `ENC` key, recompute the HMAC with the new key).
- **`NATIONAL_CODE_ENC_KEY`** can be replaced only if every `students.national_code_enc` row is
  decrypted with the old key and re-encrypted with the new one. Without that step the
  ciphertext is unreadable; the masked last four digits keep rendering, so the breakage is
  silent until an authorized display is requested.

Both procedures are operator work, not a restart: there is no built-in re-key tool in 3.0.0
(see `docs/KNOWN-LIMITATIONS.md`).

## CMQ answer confirmations

A CMQ question can carry a teacher confirmation — the record that an authenticated teacher
actually reviewed its answer inside Xdars. That record is signed with a server-only HMAC, so a
workspace backup file can never fabricate one (see `docs/CMQ_STANDARD_SPEC.md`).

| Variable | Required | Format | Purpose / behaviour when missing |
| --- | --- | --- | --- |
| `CMQ_CONFIRMATION_HMAC_KEY` | **Production** (recommended; ≥ 32 chars) | high-entropy secret, server-only | Root secret the confirmation key is derived from (HMAC-SHA256 with the `cmq-confirmation-v1` label, so the signing key is never the raw value). Set but **shorter than 32 characters** → it is unusable and is *not* replaced by another secret: signing is disabled, no confirmation is issued, and the boot log says so. Empty or absent → the key is derived from `NATIONAL_CODE_HMAC_KEY` instead. |
| `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS` | no | one or more root secrets, comma- or space-separated | Root secrets a confirmation signed *before* a rotation may still verify against. Verification only: new confirmations always use the current key. Drop an entry once no backup or row can still carry a signature made with it. |

**Behaviour when no usable key exists.** The API still serves, still imports and still saves an
answer edit, but it never writes a `teacher_confirmed` record it can not prove: the answer state
is left as it was, `sourceProvenance` is untouched, no `question.answer_confirmed` event is
audited, and the edit response carries the warning `CMQ_CONFIRMATION_UNAVAILABLE`. That is
deliberate: an unsigned confirmation would look verified while proving nothing.

**Generating the key.** Use one value per environment and never share it between preview and
production:

```sh
openssl rand -base64 48    # 64 characters, well above the 32-character minimum
```

**Keeping it stable.** The key must be identical on every instance (every Passenger worker, every
container replica) and must survive restarts and deployments: set it once in the host's
environment/secret store and never regenerate it on boot. Losing it does not corrupt data, but
every confirmation signed with it becomes unverifiable, so restores of those rows downgrade to
`unknown` (the claim in `sourceProvenance` is preserved). Keep a copy in the same offline secret
store as `BACKUP_ENCRYPTION_KEY`, because restoring a workspace archive on another host needs the
same key to keep its confirmations trusted.

**Verifying which key an instance loaded.** At boot the API logs one line:

```
[security] CMQ confirmation signing key: source=dedicated fingerprint=3f9a1c0b7d24
```

The fingerprint is a truncated SHA-256 of the derived key — it identifies the key without
disclosing it. All instances must print the same fingerprint, and `source` must be `dedicated` in
production. A `[security] ... Teacher answer confirmations will not be recorded` line means the
key is missing or unusable.

**Rotating the key.** Rotations are safe and do not need a data migration:

1. Put the current value in `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS` and the new value in
   `CMQ_CONFIRMATION_HMAC_KEY`, then restart every instance together.
2. Historical confirmations keep verifying (restores still trust them) while new confirmations are
   signed with the new key.
3. After the retention period you accept for old backups — or once you no longer need to restore
   an archive written before the rotation — remove the old value from
   `CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS`.

Do not rotate by editing the value in place without listing the old one: a confirmation whose
signature no longer verifies is downgraded to `unknown` on restore, which is safe but loses the
proof.

## AI gateway (optional)

| Variable | Default | Behaviour when empty |
| --- | --- | --- |
| `AI_PROVIDER` | empty | Empty disables AI: requests answer `AI_NOT_CONFIGURED`. The implemented adapter is `gemini`. |
| `AI_MODEL` | empty | Required by the adapter when `AI_PROVIDER` is set. |
| `AI_API_KEY` | empty | Provider credential, server-side only. |
| `AI_TIMEOUT_MS` | `20000` | Request timeout. |
| `AI_PROVIDER_SETTINGS` | `{}` | JSON object of adapter settings. |
| `AI_DAILY_REQUEST_LIMIT` | `50` | Default daily per-teacher quota; per-teacher overrides live in the database. |

Read `docs/AI-GATEWAY.md` before enabling a provider: the Gemini API is not available in Iran
and its terms restrict apps directed at minors.

## AI provider cost opt-in (optional)

Non-free and unknown-cost providers are denied by default. Allow one provider at a time
by setting its exact, case-sensitive server environment variable to `yes`:

| Provider | Variable |
| --- | --- |
| Groq | `AI_PROVIDER_ALLOW_GROQ` |
| Gemini | `AI_PROVIDER_ALLOW_GEMINI` |
| OpenAI | `AI_PROVIDER_ALLOW_OPENAI` |
| OpenRouter | `AI_PROVIDER_ALLOW_OPENROUTER` |
| DeepSeek | `AI_PROVIDER_ALLOW_DEEPSEEK` |

For example, set only `AI_PROVIDER_ALLOW_GROQ=yes` to allow Groq. This does not
authorize any other provider. The legacy broad `AI_CONTENT_ALLOW_PAID_PROVIDER`
variable is ignored. Restart the application after changing server environment values.
Provider billing and quota still depend on the selected model and the provider account.

## Content Studio credential encryption (optional)

| Variable | Default | Behaviour when empty |
| --- | --- | --- |
| `AI_CONTENT_CREDENTIAL_ENC_KEY` | empty | The dedicated AES-256-GCM key (≥32 characters, `openssl rand -base64 48`) that encrypts provider API keys stored by the Content Studio. Empty keeps the legacy `v1` derivation from `NATIONAL_CODE_ENC_KEY` so existing records stay readable, and logs one warning because new records should use a dedicated key. |
| `AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION` | `v1` | Version label written into the ciphertext (`v<digits>`). Bump it whenever the key material changes, then run the rotation tool. |
| `AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS` | empty | Decryption-only `<version>:<secret>` entries (`v1:<old key>,v2:<key>`), retained until the rotation tool has re-encrypted every record. A version may not repeat the active version. |

Setup, backup, rotation and rollback are described in
`docs/CONTENT-STUDIO-CREDENTIAL-KEYS.md`. A missing key, an unknown version or a
tampered payload fails closed; secrets are never written to a response, an audit
row or a log.

## Backup & Restore (optional)

| Variable | Default | Behaviour when empty |
| --- | --- | --- |
| `BACKUP_ENCRYPTION_KEY` | empty | The AES-256-GCM key for encrypted archives: 64 hex characters, base64 of exactly 32 bytes (`openssl rand -base64 32`), or any secret of ≥32 characters, which is stretched with scrypt. Empty or shorter than that disables the feature: the API still boots and logs one `[security]` warning, and every create/verify/restore request answers `BACKUP_KEY_UNAVAILABLE` (503). The key is read on each use, never logged, never returned by an API, and never written inside an archive — an archive without its key is unreadable, so keep a copy in the host's secret store. |
| `BACKUP_DIR` | `<cwd>/var/backups` | Directory holding the encrypted archives. Created with mode `0700` when missing; a path the process cannot write fails the backup with `STORAGE_DENIED` / `STORAGE_UNAVAILABLE` instead of leaving a partial file. Keep it **outside** the served static root and outside the application source tree. The Docker image sets it to `/var/lib/xdars-backups`, where a named volume belongs (see `docs/SUPER_ADMIN_BACKUP.md`). |
| `BACKUP_SCHEDULER` | enabled | `0` disables the in-process scheduler (the test suite sets it). Run the scheduler on one instance only. |

The key has no rotation path in 3.0.0: changing `BACKUP_ENCRYPTION_KEY` makes every existing
archive unreadable (each record stores a short, non-secret `key_id` fingerprint, so the mismatch
is visible, not silent). Export what you need before rotating, and keep the previous key until
the archives encrypted with it have expired under the retention policy.

## Where the values live

- **Production:** the hosting platform's secret store / environment, injected into the
  container. Never in the image, the repository or a committed `.env`.
- **Base44 preview:** the platform secret store, delivered to the container as
  `/run/base44/app.env` and wired into the API service as its last `env_file` entry.
- `.env.production.example` lists every name with placeholders only; it contains no real value.
