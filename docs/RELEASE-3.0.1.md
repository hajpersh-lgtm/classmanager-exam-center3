# Xdars 3.0.1 — patch release candidate

Patch release candidate prepared for review. **Nothing in this release has been deployed, no GitHub Release has been
published, no migration has been run against a production database and no host has been changed.**

## Base

- Repository: `hajpersh-lgtm/classmanager-exam-center3`
- Approved release-source commit: `e4dde1b43dd89c80c359738a002eb44455cb4857` — the verified merge commit of PR #111 on `main`.
- The 3.0.1 HTML and ZIP are committed at this exact tree; their hashes are pinned below and in `docs/RELEASE-3.0.1-SHA256SUMS`.
- The merged main commit passed frontend, backend on PostgreSQL 16 and 18, cPanel build, Docker image / persistent-volume checks, and the main-branch release guard.

## Version decision

`3.0.0 → 3.0.1`.

3.0.0 is published: its standalone HTML, its ZIP and `docs/RELEASE-3.0.0-SHA256SUMS` are
immutable, and re-hashing them after a code change would silently invalidate a hash an operator
may already have recorded. The matching fixes and the server-side photo pipeline therefore ship
as a new artifact pair under a new patch version, and the published 3.0.0 files are not touched.

This is a patch, not a minor: no API route is added or removed, no migration is added, no
environment variable is added, and the account model is unchanged. The one visible contract change
is the photo upload body (below), which the server keeps compatible with the older client shape.

## What changed

### Fixed

- **Exam matching never discloses the pairing.** Each right-column item carries its own
  `rightId`, independent of the pair id, and the frozen snapshot always ships the right column in
  an order in which no item sits next to the left row it answers — including when `shuffleRight`
  is off. Grading accepts only a valid right-column id, so an answer that echoes pair ids scores
  nothing. Attempts and snapshots stored before the change keep grading by pair id.
- **Game matching uses its own right ids.** A game snapshot gives every pair a unique opaque
  `rightId` that is never a pair id; the student snapshot exposes the right column keyed by that
  id only, so neither the payload nor its order reveals the answer. Older snapshots without a
  `rightId` stay compatible.
- **The offline exam warns before it starts.** Starting an offline attempt first shows a dialog
  that names the graded question types and states that the answer key is readable in the browser
  and in `localStorage`. Declining creates no attempt; confirming starts exactly one. Resuming an
  existing attempt is unaffected.
- **A removed membership stays removed.** The legacy single-workspace pointer no longer
  re-activates a `removed` membership, the student's account and their memberships in other
  workspaces survive the removal, and `docs/BACKUP-RECOVERY.md` describes what a historical
  restore does to a removed membership exactly as the import implements it.

### Added

- **The photo pipeline runs on the server.** An upload is validated from its real bytes and then
  decoded and re-encoded: a 512×512 WebP square for the profile, the student list and the mobile
  avatar, plus a bounded (≤1600 px) full-frame reference copy. EXIF, GPS, XMP and ICC blocks are
  dropped, the EXIF orientation is applied to the pixels first, the aspect ratio is preserved, and
  both stored files are capped at 512 KB — so a 24-megapixel phone photo never reaches the
  database. A file that passes the header check but cannot be decoded is refused and nothing is
  stored. (`backend/src/modules/workspaces/student-photo-codec.ts`)
- **The student profile reports its own states.** The profile dialog shows a skeleton while it
  loads, an error with a retry action when it fails, a dashed placeholder when there is no photo,
  and a state line under the preview that names what is stored; the photo dialog keeps the chosen
  image visible when a save fails so the teacher can retry. (`src/ui/server-teacher.js`,
  `src/styles/app.css`)

### Security

- **The local offline preview is not part of the production bundle.** `index.html` marks the
  client-only workspace and its browser-local data layer with `data-local-preview`;
  `tools/build-frontend.mjs` leaves every marked module out of `public/assets/app.js` and then
  inspects the published asset, refusing to build if any of its API names survives. The served
  page therefore has no workspace renderer, no browser store, no demo control and no starter to
  call — a removed DOM attribute or a console call reaches nothing. The module that owns the
  workspace (`src/ui/local-preview.js`) also owns its two entry points, so `server.js` carries no
  demo wording at all. The standalone offline artifact still inlines every module and keeps the
  workspace it exists for. (`tools/production-bundle.mjs`, `tools/build-frontend.mjs`,
  `build.mjs`, `src/ui/local-preview.js`, `src/ui/app.js`, `src/ui/server.js`, `index.html`)
- **The student-photo route is guarded before its body is buffered.** `PUT /students/{id}/photo`
  accepts 14 MB of JSON, and the body parser has to run before `SessionGuard`; a new ingress guard
  (`backend/src/common/photo-ingress.ts`) is mounted ahead of the parsers and decides on cheap
  facts first: a per-address budget (60/min, `PHOTO_INGRESS_PER_MINUTE`), credential presence
  (session cookie or bearer), and a two-upload in-flight window (`PHOTO_INGRESS_CONCURRENT`) that
  also bounds Sharp's memory. An anonymous 15 MB upload is answered 401 without reading the body;
  an authenticated one still gets 413 at the route's own limit.
- **Every other large-body route is guarded before its body is buffered too.** The shared guard
  moved to `backend/src/common/ingress.ts`, and `backend/src/common/bulk-ingress.ts` mounts two
  more instances ahead of the parsers: one for `POST /support/tickets`,
  `POST /support/tickets/{id}/messages` and `POST /admin/support/tickets/{id}/messages` (24 MB
  each; 60/min, three in flight, `SUPPORT_INGRESS_PER_MINUTE` / `SUPPORT_INGRESS_CONCURRENT`) and
  one for `POST /workspaces/{id}/game-packages` (26 MB raw; 30/min, two in flight,
  `GAME_INGRESS_PER_MINUTE` / `GAME_INGRESS_CONCURRENT`). Each family has its own budget, the
  route limits themselves are unchanged, and both guards are scoped to `POST` so a read of the
  same path neither needs a credential nor spends the upload budget. An anonymous oversized body
  is answered 401 without being read; with a credential it still gets 413. The photo guard's
  behaviour and tests are unchanged.
- **`file-type` is overridden to a patched release.** `@nestjs/common@10.4.22` pins
  `file-type@20.4.1`, which carries two moderate advisories. `backend/package.json` now overrides
  `file-type` to `^21.3.4` and the lockfile was refreshed; `npm audit --omit=dev` drops from five
  moderate findings to three (the `@nestjs/core` SSE advisory and its two chain entries, not
  reachable in this REST application — see `docs/SECURITY-3.0.1.md`).

### Changed

- The photo upload contract is now `PUT /students/{id}/photo` with `{ original: { data } }` only:
  the browser no longer fabricates a "standardized" copy with a canvas, because the server would
  have to trust it. A `standardized` part from an older client is accepted and ignored.
  (`docs/API-CONTRACTS.md`)
- Version 3.0.1 in `package.json`, `package-lock.json`, `backend/package.json`,
  `backend/package-lock.json`, `backend/src/version.ts` and `src/core/version.js`.
- `tools/package-release.mjs` no longer packs the current release's own SHA-256 manifest into the
  ZIP: a manifest inside the archive could only carry a stale hash of that archive. The external
  `docs/RELEASE-3.0.1-SHA256SUMS` records both artifact hashes and
  `tests/release-hashes-3.0.1.test.js` pins the rule.
- `tools/github-release.mjs` keeps the 3.0.0 record unchanged and adds an explicit 3.0.1 approval bound to the exact merged commit and the two hashes in this manifest. Publishing the GitHub Release remains a separate owner-approved step.
- The frontend CI job installs the root devDependency before running the suite.
  `tests/production-bundle.test.js` minifies with `terser` — the same package `tools/build-frontend.mjs`
  uses — and the job never installed it, so in a clean checkout the file failed to load
  (`Cannot find module 'terser'`) and the check reported a failure that was not a product defect.
  The job now runs `npm ci --include=dev`, exactly the install `deploy/cpanel/build.sh` performs.
- The Docker build stage copies `tools/production-bundle.mjs`, which `tools/build-frontend.mjs`
  imports. The stage copied only the entry point, so `RUN node tools/build-frontend.mjs` failed
  with `ERR_MODULE_NOT_FOUND` and the image could not be built; `docker build -t xdars:ci .` now
  completes.
- `deploy/cpanel/build.sh` pins `umask 022` for its installs and runs
  `deploy/cpanel/verify-sharp-native.js` after the prune, so the sharp native binding cannot be
  installed without its read bits and a host that cannot load it fails the build (§16 of
  `docs/DEPLOYMENT-CPANEL.md`). No runtime code changed.

## Artifacts

| Artifact | Size | Built from |
| --- | --- | --- |
| `dist/Xdars_v3.0.1.html` | 2957 KB, 91 inlined modules | `node build.mjs` on this commit |
| `dist/xdars-3.0.1.zip` | 4382 KB, 608 files | `node tools/package-release.mjs` on this commit |

Both are produced from the same checkout and rebuilt together after the last code change, so the
ZIP carries the same standalone HTML as `dist/`. The archive was rebuilt once more on the merged
release HEAD (`affcfc8`): the earlier candidate had been packed before `main` was merged in, so it
carried the pre-merge copies of `.github/workflows/ci.yml` and `tests/release-readiness.test.js`
while its own manifest was still self-consistent. The standalone HTML was left exactly as built,
because the merge changed no input to it — `git diff affcfc8^1 affcfc8` touches only those two
files — and the packaged HTML still matches `dist/Xdars_v3.0.1.html` byte for byte. The archive was repacked
once more after the second audit round (the commit-based release-tree check and the
ownership-repair message); the standalone HTML was left untouched again, because neither change is
an input to `build.mjs`. One more repack followed the frontend-bundle work, and it fixed a real
leak: `tools/build-frontend.mjs` writes the production bundle into `public/`, the packager walked
that directory, and the archive therefore carried 31 generated files plus a stale copy of this
file. The commit-based tree check reported it as "the archive carries a file the tree does not
have". `tools/package-release.mjs` now skips `public/` by explicit rule, exactly like `dist/`, and
`tests/package-release-security.test.js` proves that a build directory present in the working tree
never reaches the archive — which is why the file count dropped from 633 to 608 (every tracked file
the release rules ship, plus the standalone build). `build.mjs` and
`package-release.mjs` refuse to run when `package.json` and `src/core/version.js` disagree;
`tests/version.test.js` enforces the remaining mirrors. The ZIP refuses any `Xdars_v*.html` that is
not the current version.

Both artifacts were rebuilt once more after the sign-in screen's visual round. That round changed
`src/ui/auth-screen.js`, `src/ui/server.js` and `src/styles/app.css`, all three of which are inputs
to `build.mjs`, so the standalone HTML and the ZIP were regenerated together and the SHA-256
manifest re-hashed; the module count is unchanged at 91 because no module was added or removed.

Checks on the package:

- the ZIP contains the current backend (`student-photo-codec.ts`, the matching changes, the
  membership fix) and every document of this release, including this file;
- the ZIP does **not** contain the current release's manifest — it ships beside the archive;
- no `.env` with a value, no key material (`*.pem`, `*.key`, `*.p12`), no `node_modules`, no
  `.git` directory and no generated `public/` build output is included; the committed
  `*.example` templates carry placeholders only;
- the packager refuses, by explicit rule rather than by `.gitignore`, every environment file
  except the `*.example` templates, private keys and credential stores, database dumps, backup
  archives, logs and temporary files, and every symlink — so a link can never pull a file from
  outside the checkout into the package (`tests/package-release-security.test.js`);
- the standalone HTML contains no key name (`NATIONAL_CODE_*`), no provider token and no
  server-only backup code (`tests/release-hashes-3.0.1.test.js` plus the shared-engine tests).

### Verifying the published artifacts

`docs/RELEASE-3.0.1-SHA256SUMS` is the committed manifest for the two 3.0.1 artifacts. From the
repository root:

```sh
sha256sum -c docs/RELEASE-3.0.1-SHA256SUMS
```

Both lines must report `OK`. The manifest deliberately records no hash of itself, and it is never
inside the ZIP, so there is no circular dependency: the archive is hashed after it is final.
Rebuilding an artifact changes its hash; a mismatch means the file is not the reviewed release
candidate.

The published 3.0.0 pair stays valid independently:

```sh
sha256sum -c docs/RELEASE-3.0.0-SHA256SUMS
```

## Additional audit before merge (this revision)

Three open items were closed on the release branch, and a second audit round closed two more
defects the first round had left: the release-tree check now reads the commit instead of the
working tree, and a failed binding-mode repair reports the owner and the remedy instead of a raw
`EPERM`. No runtime code changed, and the published 3.0.0 artifacts were not touched.

### Two audit defects fixed in this round

- **The release-tree check depended on the working tree.** It read tracked files from disk, so a
  harmless edit (adding a newline to `README.md`) failed the "release ZIP matches the Git tree"
  test even though the commit was unchanged. It now reads `git ls-tree HEAD` and the blob objects,
  so the verdict describes the commit; `tests/release-tree-3.0.1.test.js` gained a regression test
  that resolves a path present in the commit but absent on disk.
- **A failed binding-mode repair was opaque.** When the binding was owned by another user,
  `chmod` failed with `EPERM: operation not permitted, chmod '<path>'`. `repairReadMode` now wraps
  that failure in `ownershipRepairError`, which names the file, its octal mode, the owner uid:gid,
  the build uid and the errno, and states the remedy; `tests/sharp-native-binding.test.js` pins it.
  The successful repair path is unchanged (read bits only, no exec bit).

### The sharp native binding on the host — not a missing exec bit

The host test reported that sharp 0.35.6 (Node.js 24.24.0, libvips 8.18.8) loaded only after the
`.node` binding was changed from `644` to `755`. Reproduced on the release toolchain:

| Observation | Result |
| --- | --- |
| Mode the published `@img/sharp-linux-x64` tarball stores | `0644` (`tar -tvzf`) |
| `npm ci` with umask `022` | binding installed `0644` |
| `npm ci` with umask `077` | binding installed `0600` |
| Load as another user, mode `0644` | loads (sharp 0.35.6, libvips 8.18.8) |
| Load as another user, mode `0600` | `ERR_DLOPEN_FAILED … Permission denied` |
| Load as another user, mode `0755` | loads, exactly like `0644` |

npm extracts every tarball entry with its stored mode masked by the installing process's umask, so
the mode is decided by the umask, not by sharp. `dlopen` needs **read** permission, never execute:
`0644` is the correct mode, `0755` adds nothing, and the host symptom is a binding that lost its
read bits — a hardened umask, or an install owned by another user. The permanent, repeatable fix:

- `deploy/cpanel/build.sh` pins `umask 022`, so its `npm ci` cannot install a `0600` binding;
- `deploy/cpanel/verify-sharp-native.js` runs after the prune, adds the read bits to the binding
  files sharp ships (no exec bit, no write bit, never recursive), then loads sharp and encodes a
  1×1 WebP, and fails the build with the file, its mode, its owner and the directory modes when the
  host still cannot use it.

It works with cPanel/Passenger because it is plain Node.js run by the same node binary `build.sh`
already resolves (no shims, no new dependency), and it is exercised on Linux/Node.js 24 by CI: the
*cPanel build* job runs `build.sh` itself, and `backend/src/test/sharp-native.test.ts` asserts the
installed binding's read bits and a real encode in both *Backend tests* jobs. The host's
glibc/CPU requirement (2.28+, SSE4.2) is unchanged and still needs the one manual pass listed at the
end of this file.

A binding that cannot be repaired because it is owned by another user no longer surfaces a bare
`EPERM: operation not permitted, chmod '<path>'`: the check reports the file, its octal mode, the
owner uid:gid, the build user's uid, the errno and the remedy (run the build as the user that owns
the application files). `tests/sharp-native-binding.test.js` pins that message, so the next operator
sees the cause instead of a raw syscall error.

### The photo path — audited, no defect found

| Requirement | Where it is enforced | Evidence |
| --- | --- | --- |
| Upload only by a manager of the student's workspace | `studentMembership` → `access.requireManager` | `tests/student-photo.test.ts`: 401 anonymous, 403 foreign workspace |
| Read only by a session with a valid workspace membership | `SessionGuard` + `studentReadMembership` → `requireMember` | same suite; no public URL exists for either stored copy |
| Delete and replace are manager-only | `studentMembership` on both routes | same suite |
| Real format, size and dimensions checked before any decode | `student-photo.ts` (PNG CRC/IEND, JPEG SOF/EOI, WebP RIFF) | corrupt, fake, oversized, 20000×20000 and header-only files all refused with 422 |
| Metadata dropped, orientation applied | `student-photo-codec.ts`: `sharp` is never given `withMetadata()`, and `rotate()` applies the orientation first | stored copies report no EXIF and are WebP 512×512 / ≤1600 px (test-asserted) |
| Nothing stored when conversion fails | `optimizeStudentPhoto` throws before `upsert` | a refused upload leaves the previous photo byte-identical |
| No internal detail in API errors | `ApiExceptionFilter`: generic message, internals logged only | an upload failure returns a Persian validation message, never a decoder message |
| Body limit scoped to the route | `common/body-parsers.ts`: `PHOTO_BODY_LIMIT` 14 MB on that path only | the global JSON limit stays 8 MB |

### The ZIP is reconciled with the Git tree

`tests/release-tree-3.0.1.test.js` reads the commit's tree (`git ls-tree HEAD` and the objects from
`git cat-file --batch`, never the index and never the working directory) and compares every path and
every byte with `dist/xdars-3.0.1.zip`: an entry the tree does not have, a tracked file the archive
lost, and a single changed byte all fail; the standalone HTML must equal `dist/Xdars_v3.0.1.html`;
the manifest that names the ZIP may not travel inside it; nothing under a skipped directory or
matching a secret/local-artifact rule may appear; and only the two explicit rules (skipped build
output, the current manifest) may exclude a tracked file. The comparison itself is tested against
synthetic archives, so each failure mode is proven rather than assumed. Reading the commit rather
than the index means a staged or unstaged edit can neither hide a stale archive nor fail the check
for the wrong reason; a regression test proves a path present in the commit but absent on disk still
resolves from the object. It caught a stale `deploy/cpanel/build.sh` before the ZIP was repacked.

Consequence, recorded deliberately: while the 3.0.1 artifacts stay committed, any later change to a
tracked file must be followed by `node tools/package-release.mjs` and a refreshed
`docs/RELEASE-3.0.1-SHA256SUMS`, or the guard fails. That is the cost of keeping a reproducible
archive in the tree; if the artifacts are later removed from the repository, this test goes with
them.

### Third audit round — the four findings

A further audit round produced four findings; the full analysis, evidence and the honest
remaining-work list are in **`docs/SECURITY-3.0.1.md`** (with the raw `npm audit` output in
`docs/SECURITY-3.0.1-AUDIT.txt`).

| Finding | Outcome |
| --- | --- |
| The served page trusted a DOM attribute (`data-runtime="server"`) while the whole local workspace shipped in the bundle | **Fixed structurally**: the marked modules are excluded at build time and the published asset is inspected; the workspace, its store and its demo entry points are no longer in `public/assets/app.js` (90 → 73 modules) |
| `file-type@20.4.1` and `@nestjs/common` moderate advisories, plus five moderate findings in `npm audit --omit=dev` | **Fixed** with an `overrides.file-type: ^21.3.4` and a lock refresh: five moderate findings → three |
| `@nestjs/core` (GHSA-36xv-jgw5-4q75) and its two chain entries | **Accepted risk, not fixed**: the advisory is an SSE-stream injection, this API has no SSE handler, and the only patch is a NestJS major upgrade |
| A 14 MB photo body was buffered before `SessionGuard` | **Fixed** with an ingress guard ahead of the parsers (per-address rate, credential presence, two-upload window) and proven by a test where an anonymous 15 MB upload answers 401 instead of 413 |
| Student-photo consent is only a UI checkbox | **Confirmed**; recording it needs a schema migration and a product decision, so it is documented as remaining work (`docs/SECURITY-3.0.1.md` §۵.۱) |

## Verification actually executed

| Check | Command | Result |
| --- | --- | --- |
| Frontend / shared engine / packaging rules | `node --test tests/*.test.js` (Node.js 22.23.5) | **1005 passed, 1 skipped, 0 failed** (1006 tests; the new ones are the five production-bundle checks, the commit-based tree regression, the ownership-repair message and the generated-`public/` packaging exclusion) |
| Release ZIP against the Git tree | `node --test tests/release-tree-3.0.1.test.js` | **13 passed, 0 failed**: the expectations come from the commit's objects (`git ls-tree HEAD`), not the index or the working tree; the committed ZIP reconciles with every tracked path and byte, each synthetic failure mode (extra, missing, one changed byte, escape) is rejected, a new regression test proves a path present in the commit but absent on disk still resolves from the object, and a generated `public/` build directory present in the working tree is refused by rule (`tests/package-release-security.test.js`) |
| sharp binding on Linux | `node deploy/cpanel/verify-sharp-native.js backend` and `backend/src/test/sharp-native.test.ts` | binding `0644`, sharp 0.35.6 / libvips 8.18.8 loads and encodes 44 bytes; a `0600` install is repaired to `0644` by read bits only and loads |
| sharp binding under a hardened umask | `umask 077; npm ci` in a clean `node:24-bookworm-slim` container, then `verify-sharp-native.js` | `npm ci` installed the binding `0600`; the check repaired it to `0644` (read bits only) and then loaded sharp 0.35.6 / libvips 8.18.8 and encoded 44 bytes |
| Backend unit + integration on PostgreSQL 16 | `npm test` in the API container against `db` (PostgreSQL 16.16) | **759 passed, 0 failed, 0 skipped** (parallel, 144 s; the eight photo-ingress tests and the twenty-one bulk-ingress tests included) |
| Backend unit + integration on PostgreSQL 18 | same suite on PostgreSQL 18.7 | **759 passed, 0 failed, 0 skipped** (130 s) |
| Support and game-package ingress | `backend/src/test/bulk-ingress.test.ts` | **21 passed**: an anonymous 25 MB ticket body answers 401 (not 413) on all three support routes and a 26 MB package answers 401 on the raw route; a forged bearer reaches `SessionGuard` and answers 401; the same oversized bodies with a credential still answer 413; a teacher creates a ticket, replies with an image and uploads a package (201), an admin replies with an image (201); the fifth upload from one address answers 429 while a read from the same address answers 200 and a package upload from it still answers 201 |
| Student-photo ingress | `backend/src/test/photo-ingress.test.ts` | **8 passed**: an anonymous 15 MB upload answers 401 (a parser-first pipeline would answer 413), an authenticated one answers 413, the seventh upload from one address answers 429, and the unit cases cover rate, concurrency and slot release |
| Dependency audit | `npm audit --omit=dev` in `backend/` | **3 moderate, 0 high, 0 critical** (was 5 moderate); `npm ci --dry-run` on the refreshed lock succeeds |
| cPanel production build | `deploy/cpanel/build.sh` on a copy of this tree in a clean `node:24-bookworm-slim` container (x86_64, glibc 2.36) | **built** (exit 0): `public/index.html` carries `data-runtime="server"`, `backend/dist/main.js` is compiled, `backend/node_modules/typescript` is pruned as the script requires, and the new binding step loads sharp 0.35.6 / libvips 8.18.8 from the installed binding (mode `0644`, 44-byte WebP) |
| Production Docker image | `docker build -t xdars:ci .` (the CI docker job's command) | **built** (exit 0): the build stage compiles the API from source and the runtime stage asserts Node.js 24 and installs nginx |
| Artifact integrity | `sha256sum -c docs/RELEASE-3.0.1-SHA256SUMS`, `tests/release-hashes-3.0.1.test.js` | both artifacts match; the ZIP carries the standalone HTML byte for byte; both published 3.0.0 files still match their own manifest |
| Standalone artifact inspection | read of the built `dist/Xdars_v3.0.1.html` | its `<html>` element carries no `data-runtime="server"`, so the offline workspace keeps its entry points, and no `NATIONAL_CODE_` key name appears in the file |

## Operator actions still required (not done here, by design)

1. **Review and merge the release PR into `main`.** Nothing is deployed by merging.
2. **Deploy the new build** with the procedure the host already uses
   (`docs/DEPLOYMENT-CPANEL.md`); the release artifacts in `dist/` are for the standalone offline
   product, the cPanel tree comes from `deploy/cpanel/build.sh`.
3. **Confirm `NATIONAL_CODE_HMAC_KEY` and `NATIONAL_CODE_ENC_KEY` are set** in the production
   secret store before the new API starts — unchanged from 3.0.0, and the API still refuses to
   boot without them.
4. **Re-upload a student photo** if a workspace shows a legacy image: the new pipeline only
   applies to uploads made after the deploy, and the existing files keep serving.
5. **Publish the release** — no deployment, no GitHub Release and no host change was performed
   here.

## Not automatically verified in this release

- **The signed-in teacher profile screen on a real deployment.** The preview browser is an
  anonymous visitor, so the photo and profile dialogs were not exercised end to end here; they
  are covered by the frontend and backend suites and need one manual pass after the deploy.
- **A real cPanel/LiteSpeed/Passenger host.** PostgreSQL 18 and `deploy/cpanel/build.sh` were both
  run in this revision and are recorded in the verification table with their actual outcome, but no
  cPanel or LiteSpeed instance exists here. The sharp binding's host requirement (glibc 2.28+,
  SSE4.2) and the Passenger socket handoff still need the one manual pass on the host.
- **Real photo files from production.** The codec is tested with generated fixtures (including a
  24-megapixel frame and an EXIF-rotated one), not with an operator's real upload.
- **A production migration run.** This release adds no migration; the 3.0.0 migrations are
  already applied on a deployed instance.
