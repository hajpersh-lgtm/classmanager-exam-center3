# Modernization strategy — from standalone file to ClassManager Next module

## 1. Evaluation of the current architecture

**Strengths**

- Business rules are already isolated in `src/core` with no DOM or storage coupling; the test
  suite runs them in Node without a browser.
- One validated, versioned state document with atomic writes, migrations and rollback.
- Backup/restore and the 0.7.0 migration are real and tested.
- No runtime dependency, so there is nothing to break silently and the file works offline.

**Limits that block the commercial product**

| Limit | Consequence |
| --- | --- |
| `localStorage` as the database | One device, one user; no concurrency, no server authority |
| Client-side auth (`isTeacher() → true`) | No real accounts, no isolation between teachers |
| Client-side grading | A determined student can tamper; results are not authoritative |
| Single global namespace + classic scripts | No types, no module graph, no tree-shaking |
| Full re-render per navigation | Fine at classroom scale, limits future interaction richness |
| One document per browser | Multi-tab handled by revision guard, but not multi-device |

## 2. Target stack (agreed direction)

- **Frontend:** React + TypeScript + Vite.
- **Backend:** modular monolith — Node.js with Fastify (or NestJS if the team prefers DI
  conventions), PostgreSQL, Drizzle (or Prisma), Vitest + Playwright.
- **Infra:** Docker, environment-based config, CI on every PR.
- **Not** microservices: one deployable API with module folders, one database, shared
  transactions. Splitting later is a deployment change, not a rewrite.

## 3. Why this upgrade does not claim a React/TypeScript conversion

The requirement is explicit: do not claim conversion unless the implementation uses it.
**It does not.** This branch is still plain HTML/CSS/JavaScript with a classic-script module
layout. What changed is the *seam*: every sensitive operation now returns a projection, every
write is revision-guarded, navigation is complete on all widths, and the typography is a
system. That work is what makes an incremental React migration safe, and it is directly
reusable from React components.

## 4. Incremental migration plan

Milestone 0 (this branch) — foundation, no framework:
security fixes, student projections, revision guard, responsive navigation, typography tokens,
tests, docs. **Status: done.**

Milestone 1 — Vite shell, no behaviour change:
- `vite` + `typescript` + `react` in a new `app/` folder; `index.html` loads the Vite dev
  server; the existing `src/core/*` files are imported as ES modules (they are already
  side-effect-free apart from the `CM` namespace).
- Port `util`, `schema`, `grading`, `backup` to TypeScript first — they are pure and covered
  by tests. Tests move to Vitest with the same assertions.
- `CM.Service` stays as-is behind a thin `useService()` hook.

Milestone 2 — shell and routes in React:
- `Shell`, `Sidebar`, `Drawer`, `TopBar` components replace `ui/shell.js`, keeping the same
  breakpoints and the same drawer behaviour (the CSS is already token-based).
- One route at a time (`Dashboard`, then `Classes`, `Students`, …) replaces the corresponding
  `teacher-*.js` view; old views keep rendering inside a `<div ref>` until replaced.

Milestone 3 — service behind HTTP:
- Implement the API from `docs/API-CONTRACTS.md`; switch `CM.Service` for an HTTP client with
  identical function names. Views do not change.
- Move grading server-side; the client keeps only display logic.

Milestone 4 — data migration:
- Import the document per `docs/MIGRATION.md`; keep the JSON export as the rollback.

Milestone 5 — platform integration:
- Identity, membership and rosters come from ClassManager Next; the exam module reads them
  through the documented interfaces and publishes events.

Guardrails: each milestone keeps the app runnable, keeps the existing tests green, and is
reversible (the standalone build stays buildable until Milestone 3 ships).

## 5. Backend module map (modular monolith)

```
api/
  modules/
    auth/            login, sessions, rate limits, password reset
    authorization/   roles, workspace/class/student ownership guards
    workspaces/      workspace profile, settings, memberships
    classes/         classes, enrollments
    students/        roster, codes, CSV import, PINs
    questions/       bank, versions, tagging, media
    exams/           builder, snapshots, publish/archive
    assignments/     scheduling, eligibility, participation
    attempts/        start/resume, autosave, submit (idempotent)
    grading/         auto + manual, regrade history (pure functions first)
    reporting/       aggregates, exports, cached summaries
    backup/          export, validate, import, rollback
    audit/           append-only log
    files/           attachments (S3-compatible storage)
  shared/            db, errors, validation, logger, config
```

Rules: modules talk through service interfaces, never through each other's tables; a shared
transaction boundary is allowed only inside one module; cross-module reads go through an
exported query function.

## 6. Decisions deliberately not taken now

- **No framework introduced in this branch.** Adding React without the Vite toolchain and the
  TypeScript conversion of the core would create a hybrid that is harder to maintain than
  either endpoint.
- **No backend stub in the repo.** A half-implemented API would be presented as working
  security; the honest deliverable is the contract plus the seam that already exists.
- **No microservices.** One database, one deployable, module folders.
