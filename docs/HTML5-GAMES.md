# HTML5 game packages

Xdars 3.0.0 lets a teacher upload a finished HTML5 game (a ZIP bundle or a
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

## Game preparation studio

The game bank opens with «استودیوی آماده‌سازی بازی» (`src/ui/game-studio.js`):
three independent paths that all end in this same bank. The native Xdars game
builder keeps its own button («ساخت بازی بومی ایکس‌درس») and is not replaced.

| Path | What it does | What it produces |
| --- | --- | --- |
| ۱. «بازی آماده دارم» | Reads the chosen ZIP/HTML locally, shows the structural report, then asks for optional educational fields. | `CM.html5Prompt.buildConversionPrompt(...)` — a prompt that repairs *the same game*: logic, stages and answers preserved; teacher/school identity, logos and personal data removed; mandatory licences kept; a single standalone `index.html` first and a ZIP only as an explained exception; the real bridge below. |
| ۲. «می‌خواهم بازی جدید بسازم» | Four short steps (educational context, idea and genre, look and feel, scoring and output). | `CM.html5Prompt.buildCreationPrompt(...)` — a complete `<xdars_game_creation_spec version="1.0">` XML document with `role`, `mission`, `educational_context`, `learning_design`, `game_concept`, `game_mechanics`, `content_specification`, `visual_design`, `audio_design`, `mobile_first_requirements`, `accessibility`, `technical_architecture`, `xdars_bridge`, `quality_assurance` and `output_contract`. |
| ۳. «بازی ساخته‌شده را بارگذاری کن» | Validates the file locally, runs it in the sandboxed local preview below, and only after the teacher confirms hands it to the existing upload dialog. | A package uploaded through `POST workspaces/:workspaceId/game-packages` and a draft game, exactly as before. |

Neither generator calls an AI provider: the prompt is built in the browser and
the teacher pastes it into the tool of their choice. In path 1 the file itself
is never sent anywhere — the prompt tells the teacher to attach it themselves.

Both generators use `BRIDGE_SNIPPET` from `src/core/html5-prompt.js` verbatim,
so the channel, version, nonce, attempt id and the six message types are always
the ones the player and the API implement.

### XML generation

Every teacher value goes through `escapeXml()` (`&`, `<`, `>`, `"`, `'` escaped,
control characters XML 1.0 forbids dropped, length bounded), so an answer
containing `<script>` or `&` cannot break the document or inject a directive
element. The bridge snippet is embedded in a CDATA block, which is why the
document stays well formed while carrying real JavaScript.
`tests/game-creation-prompt.test.js` parses the output with a strict reader
rather than pattern-matching it.

### Local preview (before any upload)

`src/ui/game-local-preview.js` runs the teacher's own file without a server:

- the package is read locally (`CM.html5Package.inspect` for the report,
  `readFiles` for the bytes) and the document is assembled in memory;
- local stylesheets and scripts are inlined, local images/audio/fonts become
  data URIs, and every reference that cannot be resolved is reported instead of
  being fetched;
- the document is loaded into an iframe with
  `sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock"` — no
  `allow-same-origin`, no `allow-top-navigation` and no `allow-popups`, so the
  game runs on an opaque origin and cannot reach the app's DOM, cookies or
  storage;
- the document carries its own policy (`default-src 'none'`, `connect-src
  'none'`, `frame-src 'none'`, `form-action 'none'`) injected before the game's
  own scripts. It blocks the network resources the page itself asks for —
  images, styles, fonts, `fetch`, XHR, WebSocket, nested frames and form posts.
  The page policy is unchanged: the preview frame is a `blob:` URL the page
  created, and no application CSP or frame protection is relaxed for it;
- a navigation guard inside the document drops `meta refresh`, blocks clicks on
  links (in-page anchors still work) and neutralises `window.open`;
- the parent accepts a bridge message only from that exact frame and only when
  it carries both this preview's nonce *and* its attempt id. A missing, empty,
  wrong or earlier-preview value is dropped as a forgery. The preview's own
  bridge keeps its place even when the game ships the prompt's bridge, because a
  blob document has no query string for that bridge to read the tokens from;
- a preview result is displayed as status and never stored as an attempt — no
  endpoint is called while previewing;
- closing the preview revokes the object URL, blanks the frame and removes the
  listener.

What the preview does **not** claim: browsers give no page a way to guarantee
that a frame never navigates itself (CSP has no shipped `navigate-to`
directive), so the sandbox, the policy and the guard reduce that risk without
removing it. A script inside the frame can still attempt to set `location`
itself; it lands on an opaque origin with no access to the app, and the teacher
is told so in the preview panel.

This is a different thing from the server preview (`POST games/:id/preview-token`):
that one streams a stored package with a capability token and is the only
preview of a saved game. A package whose structure cannot be previewed is
reported as such — never shown as a successful preview.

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
  can do inside the sandbox; it cannot reach the app origin or the app's cookies,
  and its network requests are blocked by `connect-src 'none'`. It can still
  attempt to navigate the frame itself — the preview drops `meta refresh` and
  blocks link clicks, but no browser feature makes that impossible.
- The package runs in the student's browser, so a technically capable student
  can tamper with the game. That is why `self_reported` scores are labelled
  untrusted and `none` is the safe choice when the score matters.
- Uploaded games need an internet connection (the iframe streams files from the
  API); they are not part of the offline standalone build.
- There is no automatic screenshot or headless play-through of an uploaded
  game; the teacher preview is the review step.
- The local preview is best-effort by design: a package that loads its assets
  from JavaScript at runtime (a `fetch` or a path built in code) is blocked by
  the preview policy and the studio says so. Structure that cannot be assembled
  safely is reported, never previewed as if it worked.
- The local preview shows the game, not the server verdict: the API validation
  (with the teacher's result mode) remains the authoritative check, and a game
  whose score is self-reported still needs the real bridge in its own file.
