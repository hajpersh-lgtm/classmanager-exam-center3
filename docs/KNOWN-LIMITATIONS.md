# Known limitations — 2.2.1

This release is a complete standalone product for one teacher’s device. The following are
deliberate boundaries, not hidden failures.

## Authentication and security

- **No real authentication.** Teacher mode is open on the device. Student sign-in by school
  code (+ optional PIN) is a classroom convenience to prevent accidental cross-student access;
  it is not production authentication.
- **No server-side authorization.** All checks run in the browser. Anyone with devtools access
  can change local data, scores or timestamps. A future server must re-authorize and re-grade.
- **`localStorage` is not secure storage.** It is readable by anyone with access to the browser
  profile and is not encrypted. Do not store sensitive personal data in the standalone release.
- **No tenant isolation or RLS.** The data model carries `workspaceId`, but isolation is only
  logical in one browser.
- **PIN hashing depends on WebCrypto.** In a browser without `crypto.subtle` (for example a
  non-secure context), PIN setup is refused with a clear message and code-only sign-in remains.

## Data and scale

- Data lives in one browser profile; there is no sync, multi-device access or concurrent
  teacher/student use.
- Browser quota limits apply. The app reports quota errors and never claims a failed write
  succeeded, but very large histories require a backend.
- Backup merge remaps incoming records to the active workspace. Merging two different
  workspaces into one is not offered.
- Only one workspace is exposed in the UI; the model supports more but there is no switcher.

## Examination behavior

- Time limits are enforced while the app is open (countdown) and on the next portal load
  (`syncExpiredAttempts`). A closed browser cannot submit at the exact deadline; the attempt
  is closed/submitted when it is next opened, using the stored `expiresAt`.
- The assignment deadline controls **admission only**: a student admitted before the
  deadline receives the full exam duration even if the deadline passes during the attempt.
  An exam configured without a duration is bounded by the deadline itself.
- Timing runs in the browser, so a technically capable student can still tamper with local
  data (see below). Within the client-side design, each attempt stores `lastSeenAt` and all
  checks use the later of the device clock and that value, so setting the clock backwards
  cannot extend an active attempt; only a server can enforce time reliably.
- The stored attempt snapshot contains the answer key (needed for local grading). The UI
  never shows it before release, but devtools can read it; real exam security needs a
  server-side grader.
- Attempt snapshots are stored in the browser, so a determined student can inspect the stored
  answer key with devtools. The UI never displays it before release; server-side grading is
  required for real exam security.
- Images are referenced by HTTPS URL. There is no local image upload or object storage.
- Question import/export and bulk editing are not implemented. (Adding questions from the bank
  to an exam, one or many, is implemented.)
- Random question selection and question pools are not implemented.

## Games

- The standalone (offline) build stores game metadata only: no gameplay, attempts or scores.
  The playable game system — five game types (multiple-choice, true/false, matching, word,
  timed), builder, publishing, assignments, student gameplay, server-side scoring and
  analytics — runs in the server workspace only.
- Uploaded HTML5 packages (a ZIP bundle or a single `.html` file) run in a
  sandboxed iframe on an opaque origin, with no session cookie and no network
  access (`connect-src 'none'`). See `docs/HTML5-GAMES.md` for the format, the
  validation rules and the bridge protocol.
- HTML5 games need an internet connection: their files stream from the API
  through a short-lived capability token, so they are not available in the
  offline standalone build.
- Package validation is static (extension, magic bytes, paths, entry limits,
  JavaScript syntax). It is not a malware scan and cannot prove a game behaves.
- A score a game reports is `self_reported`: it is stored and labelled as
  untrusted, never as server-verified. Use the `none` result mode when the score
  matters.
- There is no automatic play-through or screenshot of an uploaded game; the
  teacher preview (30-minute token) is the review step.
- Token cleanup is in-process: every API instance prunes expired
  `game_content_tokens` on its own timer. The statement deletes expired rows
  only, so several instances running it at once is safe.

## Online and offline parity

The standalone build keeps everything in `localStorage`; the server workspace keeps it in
PostgreSQL with server-side authorization and grading. Shared exam functionality (question
bank, exam builder, publishing, assignments, student attempts, grading, results, reports,
backup/import) exists in both. These differences are intentional:

| Capability | Server workspace | Standalone (offline) |
| --- | --- | --- |
| Authentication / authorization | Server sessions, workspace isolation, per-role checks | None (single-device convenience) |
| Time enforcement | Server clock (`expiresAt`, `lastSeenAt`) | Device clock with a monotonic guard |
| Grading | Server-side, from the frozen published snapshot | In-browser, from the stored snapshot |
| Question analytics (most-missed / most-correct) | Aggregated from persisted grading records | Not available |
| Educational games (5 types, assignments, gameplay, analytics) | Full system | Metadata-only records |
| Uploaded HTML5 games | Sandboxed iframe, packages in PostgreSQL, results collected | Not available |
| Cross-device / multi-user | Yes | No (one browser profile) |
| CSV export | Yes | Yes |
| PDF / Excel export | Not implemented | Not implemented |

Interruption recovery: online, every answer is stored on the server as the student types
(`PUT .../answers/:questionId`) and the remaining time is recalculated from the server clock,
so a reload, a closed tab or a dropped connection resumes the same attempt with its saved
answers. Offline, the same answers persist in `localStorage` and an attempt whose deadline
passed while the app was closed is closed on the next load.

## Reporting and export

- CSV export is implemented. PDF and Excel exports are not; the report row model is ready for
  them.
- Analytics are descriptive (averages, participation and — in the server workspace — per-question
  performance), not predictive.
- Averages intentionally exclude submissions with pending manual grading; when no submission
  is fully graded, the UI shows “—” instead of a misleading number.

## Platform and UX

- Verified in Chromium at desktop and mobile widths. Safari and Firefox were not exercised in
  this environment; the CSS is standard and the code avoids Chromium-only APIs except
  WebCrypto (with a fallback path for PIN setup).
- No offline install/PWA manifest; the standalone HTML file itself works offline.
- No internationalization beyond Persian (the product is Persian-only by design).
- No printing stylesheet.

## Backup and migration

- Schema version is `1.1.0`; the 0.7.0 legacy format and every 1.1.0+ format are defined.
  Unknown fields from newer files are preserved but not interpreted.
- A forced full reload inside the platform-managed preview browser resets its storage; this is
  a preview automation behavior, not an app behavior. Normal browsers persist `localStorage`.

## Explicitly not claimed

- Production security, GDPR/student-data compliance, or multi-tenant readiness.
- Cloud deployment, database, file storage or a live URL.
- That every possible UI control has been exercised in a browser; the report lists exactly
  what was driven and what was covered by automation.

## Concurrency

- Two tabs of the same browser are guarded by a revision check: a tab that loaded an older
  document is refused with `CONFLICT` instead of overwriting the newer one, and reloads the
  current state. There is still no cross-device or multi-user sync.
