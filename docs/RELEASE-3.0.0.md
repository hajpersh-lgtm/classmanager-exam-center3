# Xdars 3.0.0 — release candidate

Release candidate prepared for review. **Nothing in this release was deployed, and no migration
was run against a production database.**

## Base

- Repository: `hajpersh-lgtm/classmanager-exam-center3`
- Base commit (main, squash of PR #20): `33389159f9b89ea9ca9c8f65f02050e13950e332`
- PR #20 and PR #21 are both merged into `main`; this branch builds on top of that commit.
- Release branch: `audit-pr-status` (the session's working branch), PR opened against `main`.

## Version decision

`2.2.1 → 3.0.0`.

The repository's own history bumps the major version for a change of identity or product shape
(2.0.0 was the Xdars rebrand) and the minor version for added features. 3.0.0 is a major
because the release changes the account model itself, and because an upgrade is not a
drop-in restart:

- a student becomes one global identity with memberships in several workspaces instead of one
  row per teacher (two required migrations and a backfill);
- a production instance now refuses to boot without `NATIONAL_CODE_HMAC_KEY` and
  `NATIONAL_CODE_ENC_KEY`;
- the standalone artifact and the server artifact diverge further: national-code sign-in,
  enrollments, the super admin panel and version 2 backups exist only on the server.

## Artifacts

| Artifact | Size | Built from |
| --- | --- | --- |
| `dist/Xdars_v3.0.0.html` | 2881 KB, 87 inlined modules | `node build.mjs` on this commit |
| `dist/xdars-3.0.0.zip` | 573 files | `node tools/package-release.mjs` on this commit |

Both are produced from the same checkout and were rebuilt together for the global
student, class and relationship management change, so the ZIP carries the same
standalone HTML as `dist/`. `build.mjs` and `package-release.mjs` refuse to run
when `package.json` and `src/core/version.js` disagree; `tests/version.test.js` enforces the
remaining mirrors (`backend/package.json`, `backend/package-lock.json`, `backend/src/version.ts`).
The ZIP refuses any `Xdars_v*.html` that is not the current version.

The incorrect `Xdars_v2.2.1.html` / `xdars-2.2.1.zip` artifacts were removed: they predate the
version 2 backup logic and are superseded by 3.0.0. The older `Xdars_v2.0.0.html`,
`Xdars_v2.2.0.html` and `xdars-2.0.0.zip` remain untouched as history; none of them is a
release candidate.

Checks on the package:

- the ZIP contains the current backend (`data.controller.ts`, both new migrations, the
  national-code and identity modules) and every new document;
- no `.env` with a value, no key material (`*.pem`, `*.key`, `*.p12`) and no `node_modules` or
  `.git` directory is included; the committed `*.example` templates carry placeholders only;
- the packager refuses, by explicit rule rather than by `.gitignore`, every environment file
  except the `*.example` templates, private keys and credential stores, database dumps, backup
  archives, logs and temporary files, and every symlink (file or directory) — so a link can
  never pull a file from outside the checkout into the package. `tests/package-release-security.test.js`
  proves each rule on a throwaway fixture, in both directions;
- the standalone HTML contains no key name (`NATIONAL_CODE_*`), no provider token and no
  server-only backup code;
- SHA-256 of seven representative files (the standalone HTML, `config.ts`, `national-code.ts`,
  `data.controller.ts`, `version.js`, `package.json`, `MIGRATION.md`) extracted from the ZIP
  equals the file in the source tree.

### Verifying the published artifacts

`docs/RELEASE-3.0.0-SHA256SUMS` is the committed manifest for the two 3.0.0 artifacts. From the
repository root:

```sh
sha256sum -c docs/RELEASE-3.0.0-SHA256SUMS
```

Both lines must report `OK`. Rebuilding an artifact changes its hash; a mismatch means the file
is not the reviewed release candidate.

## Verification actually executed

| Check | Command | Result |
| --- | --- | --- |
| Frontend / shared engine | `node --test tests/*.test.js` | **842 passed, 0 failed** |
| Release packaging security | `node --test tests/package-release-security.test.js` | **5 passed, 0 failed** (4 of them fail on the pre-hardening packager) |
| Backend unit + integration | `npm test` in `backend/` against a real PostgreSQL 16 test database, and again against PostgreSQL 18 | **702 passed, 0 failed** on both |
| Backup version 2 | integration cases 41–43 | **passed**: membership-only students are exported, no national-code secret travels, restore is idempotent, an old backup cannot reintroduce secrets, a failed import rolls back |
| Migration cycle | up → down → up of 1200 + 1300 on an isolated database with sample workspaces, students, exams, attempts and results | **26/26 checks passed** |
| Docker image | `docker build -t xdars:3.0.0 .` | **built** (manifest list `sha256:4bc61703…`) |
| Boot guard | compiled image, `NODE_ENV=production` | **refuses** to start without the keys; **starts** with two 40-character keys |
| Secrets in artifacts | scan of the ZIP listing and the standalone HTML | no secret, no key name, no real data |

### What the migration cycle proved

- 1200 and 1300 apply in order on a database that already holds the 12 previous migrations.
- Every existing student gets exactly one membership, with its workspace, class and local code
  preserved; an `inactive` student becomes a `removed` membership.
- Student names, exams, attempts (with their snapshot) and published results are unchanged.
- `pending` becomes a valid user status; a second platform admin is refused by the index.
- `rejected` becomes a valid enrollment status.
- `down` of 1300 converts `rejected` to `removed`.
- `down` of 1200 **refuses** while a `pending` user exists, and the failed run leaves the
  schema intact — the documented precondition is real.
- After resolving that row, `down` of 1200 succeeds, drops the membership table and the
  national-code columns, and keeps every student row. The legacy `workspace_id`/`code` columns
  stay nullable (documented deviation).
- Re-applying 1200 + 1300 rebuilds the memberships from the legacy columns.

## Security review of this release

| Item | Finding |
| --- | --- |
| Student sign-in | National code + password only; an invalid code and a wrong password answer with the same message. |
| Code existence disclosure | No response distinguishes "unknown code" from "wrong password". |
| Raw national code storage | Not stored. HMAC (lookup/uniqueness) + AES-256-GCM ciphertext + last four digits only. |
| Raw national code in logs | No log statement carries a national code; the only identity in a log or limiter key is its HMAC. |
| Rate limiting | 10 attempts / 15 minutes per client IP **and** identity, in shared PostgreSQL storage. The key is the HMAC of the normalized code, so Persian, Arabic and ASCII digits, spaces and separators cannot multiply attempts. |
| Privilege escalation via API | Role and `is_platform_admin` come from the session's stored user; a teacher cannot promote itself. A second platform admin is refused by a partial unique index. |
| Unapproved teacher access | `pending`/`rejected`/`suspended` accounts are refused at sign-in and by the admin guard; sessions are revoked on status change. |
| Cross-workspace access | Every controller scopes through the principal; covered by the integration suite (another teacher's exam, answers, grades and question bank are unreachable). |
| Backup and export | Never contains a password hash, a national code, a key or another workspace's rows. Import is whitelisted, transactional and cannot restore identity secrets or a shared question state. |
| Missing keys | Production refuses to boot; outside production the first national-code call fails loudly instead of hashing unkeyed. |
| Default keys in source | None. Both keys are read from the environment on every access. |

## Operator actions still required (not done here, by design)

1. **Set `NATIONAL_CODE_HMAC_KEY` and `NATIONAL_CODE_ENC_KEY`** in the production secret store
   (`openssl rand -base64 48` each, different from every other environment). Without them the
   new image will not start.
2. **Take a verified `pg_dump`** of the production database before the upgrade.
3. **Run the two migrations** on production as a separate one-shot operation
   (`node backend/dist/database/run-migrations.js`; the image no longer applies them at
   startup) — see `docs/MIGRATION.md` §1.4.
   This release does not run them.
4. **Run the pre-flight SQL** in `docs/MIGRATION.md` §1.3, above all the platform-admin count.
5. **Create the first super admin** through the bootstrap route and remove
   `SUPER_ADMIN_BOOTSTRAP_SECRET` afterwards.
6. **Confirm student sign-in is national-code only.** The username and workspace+code+PIN student
   sign-in paths are removed from the code; no setting re-enables them. Any student account
   without a national code gets one attached by its teacher (`PATCH /api/v1/students/:id` with
   `nationalCode`) before the student can sign in.
7. **Publish the release** — no deployment was performed.

## Not automatically verified in this release

- **Signed-in UI on a real deployment.** The preview browser is an anonymous visitor, so the
  teacher panel, super admin panel and student panel were not exercised end to end here. The
  anonymous sign-in screens were checked at desktop and mobile widths. Sign in as a teacher and
  as a student on the candidate deployment before opening it to users.
- **A production migration run.** The cycle was executed on an isolated database with sample
  data, never on production.
- **Key rotation.** There is no re-keying tool (see `docs/KNOWN-LIMITATIONS.md`); the documented
  procedure is manual.
- **Multi-instance behaviour.** Sign-in throttling is shared through PostgreSQL, but the
  per-teacher AI burst guard is process-local and was tested on one instance only.
- **A real AI provider call.** The gateway stays disabled (`AI_PROVIDER` empty) by design.
