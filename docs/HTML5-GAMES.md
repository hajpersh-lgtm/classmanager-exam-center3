# HTML5 game packages

Xdars 2.2.1 lets a teacher upload a finished HTML5 game (a ZIP bundle or a
single `.html` file), validate it, publish it as a game, assign it to classes or
students, and collect results. This document describes the package format, the
validation rules, the storage model, the sandbox, and the bridge a game uses to
report its result.

The same code runs in both places: `src/core/html5-package.js` (browser and
API) validates packages, and `src/core/html5-prompt.js` builds a copy-ready
prompt for an external AI tool.

## Package formats

| Kind | Accepted when | Notes |
| --- | --- | --- |
| `zip` | filename ends in `.zip` **and** the bytes start with a ZIP signature (`PK\x03\x04` / `PK\x05\x06`) | Entries are read from the central directory. `index.html` at the root (or the shallowest HTML entry) is the entry point. |
| `html` | filename ends in `.html`/`.htm` **and** the first non-whitespace byte is `<` | Stored as a single `index.html`; no relative assets are possible. |

Neither the MIME type nor the client filename alone is trusted: the server
checks the extension **and** the bytes.

### Limits

| Limit | Value |
| --- | --- |
| Package size | 25 MB |
| Entries | 400 |
| Single entry (uncompressed) | 8 MB |
| Total uncompressed | 60 MB |
| Compression ratio | 120× |
| Path length | 240 characters |

Executables and archives are rejected by extension (`.exe`, `.sh`, `.php`,
`.zip`, `.wasm`, …), as are absolute paths, `..` traversal and duplicate paths.

### Validation report

Each check has one of four states:

- `passed` — the check succeeded;
- `warning` — the game may work but the teacher should review it;
- `failed` — publishing is blocked;
- `not_verifiable` — the check needs a real browser, so it is not a security
  guarantee.

Uploading never executes uploaded scripts. JavaScript is only *parsed*
(`new Function`) to catch syntax errors — a static check, not a sandbox.

## Storage

Packages live in the database, not on a filesystem:

- `game_packages` — one row per upload: original name, kind, entry path, total
  size, file count, manifest and the validation report;
- `game_package_files` — one row per file with its `content` as `bytea`.

Keeping the bytes in PostgreSQL means a backup or deployment of the database
keeps games and their results together. A package cannot be deleted while a game
is attached to it.

## API

All routes are under `/api/v1` and require a teacher session unless noted.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `workspaces/:workspaceId/game-packages?resultMode=…` | Upload. The body is the **raw file** (`express.raw`), and the filename travels in the `x-file-name` header (URI-encoded). `resultMode` is `self_reported` or `none`. |
| `GET` | `game-packages/:id` | Package metadata and validation report. |
| `DELETE` | `game-packages/:id` | Delete an unattached package. |
| `POST` | `games/:id/preview-token` | Issue a 30-minute capability token for the teacher preview. |
| `GET` | `game-content/:token/*` | Stream one file of the package. No session: the token is the capability. |
| `GET` | `student/game-attempts/:attemptId` | A student's own attempt, including its `html5` block (`contentUrl`, `nonce`, `resultMode`). |

Creating an HTML5 game (`POST workspaces/:workspaceId/games`) passes the package
id, and publishing freezes the package reference and result mode into the
assignment snapshot, so a later re-upload never changes a running assignment.

## Sandbox

The player mounts the package in an iframe with
`sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads"`:
no `allow-same-origin`, so the game runs on an opaque origin and cannot read the
session cookie, the parent DOM or the app's storage.

Every file response also carries a restrictive CSP
(`sandbox …; connect-src 'none'; object-src 'none'; base-uri 'none';
form-action 'none'; frame-ancestors 'self'`) with `X-Content-Type-Options:
nosniff`, `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

Because the iframe cannot use the session cookie, it reads its files through a
short-lived capability token (`game_content_tokens`): 30 minutes for a teacher
preview, up to 24 hours for a student attempt (capped by the attempt's time
limit).

Expired rows are housekeeping: the API deletes tokens whose `expires_at` has
passed once at startup and then every 15 minutes
(`GAME_CONTENT_TOKEN_CLEANUP_MINUTES`, `0` disables it). Active tokens, packages
and package files are never deleted, a tick that overlaps a running cleanup is
skipped, and a database error is logged without stopping the API.

## Bridge protocol

The game talks to the player with `postMessage`. Channel `xdars-game`, version
`1`, and the `nonce` from the iframe URL must match; the attempt id is also
checked when present. Unknown message types are ignored.

| Type | Payload | Effect |
| --- | --- | --- |
| `game_ready` | — | The game loaded; the player shows «بازی آماده است». |
| `game_started` | — | Play began. |
| `game_progress` | `{ percent, message }` | Updates the progress bar. |
| `game_score` | `{ score, maxScore }` | Reports a score without finishing. |
| `game_completed` | `{ score, maxScore, durationSeconds, summary }` | Finishes the attempt and stores the result. |
| `game_error` | `{ message }` | Shows an error to the student. |

A minimal implementation (also produced by the AI prompt generator):

```js
const params = new URLSearchParams(location.search);
const nonce = params.get('nonce') || '';
const attemptId = params.get('attemptId') || '';
const send = (type, payload) => parent.postMessage(
  { channel: 'xdars-game', version: 1, type, nonce, attemptId, payload: payload || {} }, '*'
);
send('game_ready');
// …when the game ends:
send('game_completed', { score: 7, maxScore: 10 });
```

The player also has a «پایان بازی» button that finishes the attempt even if the
game never reports completion.

## Result modes

| Mode | Stored result | Shown to the student |
| --- | --- | --- |
| `server_verified` | Only for native Xdars games, graded by the shared engine. | Score, after the teacher allows it. |
| `self_reported` | The score the game reported, stored as untrusted. | Score with a warning that the server did not verify it. |
| `none` | Participation only. | «شرکت شما ثبت شد» — no score. |

A self-reported score is never treated as verified: the API marks the trust
level, and the report UI labels it. A game can only report a score in
`self_reported` mode; in `none` mode the reported numbers are discarded.

## Known limits

- Validation is static. A malicious package can still do anything a browser page
  can do inside the sandbox; it cannot reach the app origin, cookies or the
  network (`connect-src 'none'`).
- The package runs in the student's browser, so a technically capable student
  can tamper with the game. That is why `self_reported` scores are labelled
  untrusted and `none` is the safe choice when the score matters.
- Uploaded games need an internet connection (the iframe streams files from the
  API); they are not part of the offline standalone build.
- There is no automatic screenshot or headless play-through of an uploaded
  game; the teacher preview is the review step.
