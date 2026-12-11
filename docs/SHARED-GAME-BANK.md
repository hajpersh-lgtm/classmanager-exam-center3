# Shared game bank and duplicate detection

Xdars 3.0.0 already had a `visibility = 'shared'` flag on a game, but nothing
froze a published game, nothing let a colleague take an independent copy, and a
newer version of a shared game could not reach the teachers who had already
taken it. This document describes the bank as it works now, the copy and version
model, and the duplicate detection shared by questions, exams and games.

Read it before changing `backend/src/modules/games`, `backend/src/modules/dedup`,
`src/ui/game-bank.js` or the migration `1700000002200-SharedGameBankDedup`.

## What a teacher sees

The teacher **بازی‌ها** view (`src/ui/game-bank.js`) is one list over two
sources: the workspace's own games and the public bank of published, shared,
non-withdrawn games. Every card says where it came from, and the actions depend
on the role of the viewer in that row:

| Action | Who sees it | What it does |
| --- | --- | --- |
| پیش‌نمایش | everyone | runs the game for the viewer only; a bank game is played from its frozen version |
| ویرایش | the owner | edits the workspace's own copy (never the bank entry) |
| انتشار / انتشار نسخهٔ n | the owner of a draft, or of a published game with newer edits | freezes a new version and notifies receivers |
| اشتراک در بانک / حذف از بانک اشتراکی | the owner of a published game | toggles `visibility` |
| دریافت بازی | any other teacher | takes the newest published version as an independent copy |
| تکثیر | everyone | duplicates the row inside the workspace (no provenance, no update notices) |
| تخصیص به کلاس | the owner of a published game | assigns the game to classes or students |
| بایگانی | the owner | archives the game |

### Filters

`search` (title, description, topic, subject), `scope` (`mine` | `shared` |
`all`, default `all`), `grade`, `subject`, `chapter`, `topic`, `type`, `format`
(`native` | `html5`), `difficulty`, `status` and `sort`. `src/core/shared-games.js`
builds the query string and the labels, so the wording is testable without a DOM.

The public bank never exposes an account: the designer is shown by display name
only (`designerName`), looked up once per page.

## Copy semantics

Receiving a game (`POST /workspaces/:workspaceId/games/from-shared/:id`) creates
a **new row in the receiver's workspace**:

- `origin_game_id`, `origin_designer_name` and `origin_version` record where the
  copy came from, so the card can show «دریافت‌شده از … — نسخهٔ n»;
- the content is a deep copy, so editing the copy never changes the original and
  a later edit of the original never changes the copy;
- `game_imports` stores the receipt: which workspace took which version as which
  own copy. A re-import is refused while the copy still exists, and is allowed
  again once the receiver has deleted it.

The bank entry itself is the newest version. `game_versions` keeps one immutable
row per published version (title, description, filing, type, content snapshot,
content hash, designer, publisher, moment), which is what a preview and a
received copy read.

## New versions

Publishing a game that is already in the bank (`POST /games/:id/publish`) bumps
`version`, freezes a `game_versions` row, and notifies every workspace that took
an earlier version: one `game_updates` row per (version, received copy), unique
on that pair, so a retried publish never sends a second notice.

The receiver decides in their own workspace:

- `GET /workspaces/:workspaceId/game-updates` — pending and decided notices;
- `POST /workspaces/:workspaceId/game-updates/:id/accept` — the copy is replaced
  by the new version; the previous copy id is kept on the notice
  (`successor_game_id`);
- `POST /workspaces/:workspaceId/game-updates/:id/decline` — the copy stays as
  it is.

Nothing changes for anyone until the receiver accepts.

## What a change never touches

Assignments freeze a snapshot of the game they were assigned with
(`backend/src/modules/games/game-packages.service.ts` and the assignment rows),
and attempts, scores and reports read that snapshot. So editing the original,
publishing a new version, receiving a copy or accepting an update never changes
an earlier assignment, an attempt, a score or a report.

## Duplicate detection

`backend/src/modules/dedup/dedup.service.ts` owns every rule; the browser only
shows the outcome. One audit table, `content_duplicates`, serves the three kinds
(`question`, `exam`, `game`).

**Identity.** The hash is SHA-256 over the canonical JSON of the content only —
never the title or the filing:

| Kind | Hashed |
| --- | --- |
| question | type, text, options, correct answer/indexes, pairs, numeric answer and tolerance, accepted answers, explanation, media |
| exam | the exam snapshot (the same hash the shared exam bank already uses) |
| game | format, result mode, game type, content, settings |

**Outcome.** On publication the new row is compared with the public bank of its
kind (bounded, and scoped to the same grade/subject when the content has them):

- **exact** — the row is recorded as `auto_withdrawn` and its
  `publication_state` becomes `duplicate` with `canonical_*_id` pointing at the
  earliest published row. The copy keeps its owner, its workspace and its
  history; it simply leaves the public listing. Nothing is deleted or merged.
- **similar** — recorded as `reported` with its token-Jaccard score. Nothing is
  hidden; an administrator decides.

Cards whose copy was withdrawn show «تکراری — خارج از بانک عمومی» and the reason.

**Administration** (`@Controller('admin/content-duplicates')`, super admin only):

- `GET /admin/content-duplicates?kind=&status=&page=&pageSize=` — findings,
  newest first;
- `POST /admin/content-duplicates/scan` — re-checks content published before
  this feature existed. Only exact duplicates are withdrawn (the earliest
  published row of a hash stays); similar pairs are reported;
- `POST /admin/content-duplicates/:id/dismiss` — marks a finding as reviewed.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/workspaces/:workspaceId/games?scope=&…` | the bank listing |
| GET | `/games/shared/:id/preview` | public preview of a bank game |
| POST | `/workspaces/:workspaceId/games/from-shared/:id` | receive an independent copy |
| GET | `/games/:id/versions` | published versions of an owned game |
| GET | `/workspaces/:workspaceId/game-updates` | the receiver's notices |
| POST | `/workspaces/:workspaceId/game-updates/:id/accept` | apply a newer version |
| POST | `/workspaces/:workspaceId/game-updates/:id/decline` | keep the current copy |
| GET | `/admin/content-duplicates` | findings for the administrator |
| POST | `/admin/content-duplicates/scan` | re-check older content |
| POST | `/admin/content-duplicates/:id/dismiss` | review a finding |

## Schema

Migration `1700000002200-SharedGameBankDedup`, additive and idempotent:

- `games`, `shared_exams`, `questions`: `publication_state`, `content_hash` and
  a `canonical_*_id` reference; every existing row defaults to `active`;
- `games`: `origin_game_id`, `origin_designer_name`, `origin_version`,
  `supersedes_game_id`, `shared_at`;
- new tables `game_versions`, `game_imports`, `game_updates`,
  `content_duplicates` (unique on `(version_id, copy_game_id)` and on
  `(kind, canonical_id, duplicate_id, match_type)` so a retry never duplicates a
  notice or a finding).

`down` drops exactly what `up` created; no historical table is rewritten.

## Tests

- `tests/shared-games.test.js`, `tests/dedup.test.js` — the pure helpers
  (query building, provenance/update wording, duplicate notice).
- `backend/src/test/shared-game-bank.test.ts` — end to end against a throwaway
  PostgreSQL database: publish → preview → receive → edit both sides → publish a
  new version → accept → an earlier assignment keeps its snapshot → an exact
  duplicate leaves the bank while a similar one is only reported.

Run them with `npm test` in the repository root and
`node --test dist/test/shared-game-bank.test.js` inside `backend` (it needs
`DATABASE_URL_TEST` and creates its own `*_test` database).
