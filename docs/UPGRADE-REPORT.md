# Engineering report — hardening and responsive upgrade

Date: 2026-12-02 · Branch: `greeting` · App version: 1.0.0 (hardening update)
Baseline before the work: **49 tests, 49 passing**. After: **59 tests, 59 passing**.

## 1. What changed

### 1.1 Security and data integrity (code)

| Change | File | Why |
| --- | --- | --- |
| `toStudentSubmission()` projection | `src/core/service.js` | `getAttempt` returned the **whole submission**, including answer keys and `examSnapshot`; `submitAttempt` returned the stored record. Students now get their own answers only, with marks withheld until release. |
| Same projection on every student path | `service.js` (`getAttempt`, `submitAttempt`, `saveAttemptAnswer` expiry, `startAttempt` auto-submit) | Four paths leaked the same record; all now use one projection. |
| CSV formula injection fix | `src/core/util.js` (`csvCell`) | Text cells starting with `= + - @ tab CR` are prefixed with `'`, so Excel/Sheets never evaluate them. Numbers stay numeric. |
| Multi-tab conflict detection | `src/core/store.js`, `src/ui/app.js` | `update`/`replace` compare the persisted `revision` with the loaded one and raise `CONFLICT` instead of overwriting another tab. A `storage` listener reloads and notifies. |
| Participation calculation | `service.js` (`buildReport`) | Eligible students now come from **active, non-deleted** assignments, are de-duplicated, exclude inactive students, and the figure no longer depends on the report's date/student filters. |
| Assignment participation stats | `service.js` (`assignmentStatsFrom`) | `started` counts distinct students, not attempts. |
| Answer persistence on expiry | unchanged behaviour, now projected | Auto-submission still stores the paper; the response no longer carries the key. |

### 1.2 Responsive navigation (code)

| Change | File |
| --- | --- |
| Drawer with **all ten modules**, student panel, grouped like the sidebar | `src/ui/shell.js` |
| Bottom bar = 4 primary destinations + «بیشتر» (never the only way) | `shell.js` |
| «بیشتر» marked active when the current route lives in the drawer | `shell.js` |
| Focus trap, `Escape`, `aria-modal`/`aria-expanded`, focus restore, scroll lock | `shell.js` |
| Desktop sidebar collapse (78px, persisted) | `shell.js`, `app.css` |
| Dedicated tablet layout (214px sidebar, 2-column stats, denser spacing) | `app.css` |
| Phone breakpoint 767px; content padding clears the bottom bar; 44–48px targets | `app.css` |
| Table horizontal scroll with momentum; minimum readable column width | `app.css` |

### 1.3 Typography (code)

- Vazirmatn variable font (OFL-1.1) bundled at `src/styles/fonts/`, `@font-face` with
  `font-weight: 100 900`, `font-display: swap`.
- `build.mjs` inlines the font as a base64 data URI for the standalone file.
- Type scale and weight tokens (`--text-*`, `--weight-*`, spacing tokens) in `:root`; table
  cells, nav labels and captions raised for readability.

### 1.4 Tests

- New file `tests/hardening.test.js` (10 tests): answer-key isolation on all student paths,
  practice release, expiry auto-submit projection, CSV injection (direct + through
  `studentsCsv`), two-tab conflict + reload, participation de-duplication and filter
  independence, distinct participant stats, bank-question edit vs published exam.
- One assertion in `tests/assignment.test.js` updated: the submit response no longer carries
  `earned` for a graded exam (the stored record still does). This is a deliberate behaviour
  change, documented in §1.1 — not a weakened test.

### 1.5 Documentation (new/updated)

`docs/ARCHITECTURE.md` (rewritten), `docs/SECURITY.md`, `docs/API-CONTRACTS.md`,
`docs/MIGRATION.md`, `docs/RESPONSIVE-DESIGN.md`, `docs/TYPOGRAPHY.md`,
`docs/MODERNIZATION.md`, `docs/TEST-REPORT.md`, `docs/UPGRADE-REPORT.md` (this file),
`CHANGELOG.md`, `README.md`.

## 2. Files

**Modified:** `src/core/util.js`, `src/core/store.js`, `src/core/service.js`,
`src/ui/app.js`, `src/ui/shell.js`, `src/ui/dom.js`, `src/styles/app.css`, `build.mjs`,
`tests/assignment.test.js`, `docs/ARCHITECTURE.md`, `docs/TEST-REPORT.md`, `CHANGELOG.md`,
`README.md`.

**Created:** `tests/hardening.test.js`, `docs/SECURITY.md`, `docs/API-CONTRACTS.md`,
`docs/MIGRATION.md`, `docs/RESPONSIVE-DESIGN.md`, `docs/TYPOGRAPHY.md`,
`docs/MODERNIZATION.md`, `docs/UPGRADE-REPORT.md`.

**Unchanged:** schema, migrations, backup, grading, auth, all teacher/student views, the
0.7.0 release file.

## 3. Preserved features

Dashboard, classes, students (CSV import/export, duplicate detection, PIN), question bank
(all five types, tags, filters, duplication), exam builder (ordering, scores, publish,
archive, duplicate), assignments (scheduling, policies, activation), student portal and runner
(timer, autosave, resume, submit), grading (auto + manual, partial, feedback, regrade),
reports (filters, averages, distributions, question analysis, CSV), backup/restore with
merge/replace/undo, 0.7.0 import, games metadata. All 49 pre-existing tests still pass.

## 4. Security issues fixed

1. Answer-key leak through `getAttempt` (and three sibling paths) — fixed, tested.
2. CSV formula injection in every export — fixed, tested.
3. Concurrent tabs overwriting each other — detected and refused, tested.
4. Participation figures could be inflated by inactive assignments and filter scope — fixed.

## 5. Bugs fixed

- Class participation: eligible set now active/non-deleted, de-duplicated, filter-independent.
- Assignment statistics: `started` counted attempts instead of students.

## 6. Mobile and tablet issues fixed

- Bottom bar no longer the only mobile navigation; all modules reachable from the drawer.
- Bottom bar no longer covers page content (84px + safe-area padding).
- Tablet gets a 214px sidebar instead of a phone layout at 768–1023px.
- Toggles: the menu button is hidden on desktop, the collapse button hidden below 1024px.
- Touch targets ≥44px; drawer scrolls; focus and keyboard handled.

## 7. Fonts integrated

Vazirmatn variable (100–900), bundled locally with its OFL licence, inlined into the
standalone build. No CDN. See `docs/TYPOGRAPHY.md`.

## 8. React / TypeScript status

**Not converted.** The app is still plain HTML/CSS/JavaScript with classic scripts. No React,
no TypeScript, no Vite in this branch. The incremental plan, with the reasons and the seam
that makes it safe, is in `docs/MODERNIZATION.md`. Claiming otherwise would be false.

## 9. Backend status

**Prepared, not implemented.** No server, no database, no sessions. What exists:
`docs/API-CONTRACTS.md` (endpoints, error envelope, projection rules), `docs/MIGRATION.md`
(target schema and transactional import), the adapter seam in `core/storage.js`, and the
single `CM.Service` surface every view already calls.

## 10. Tests executed

```
node --test tests/*.test.js        → 59 tests, 59 pass, 0 fail
node --check src/core/*.js src/ui/*.js → no syntax errors
node build.mjs                     → dist/ClassManager_Exam_Center_v1.0.0.html (507 KB, 19 modules)
```

Browser checks (Chromium, running compose service on port 3000):

| Check | Result |
| --- | --- |
| Desktop: sidebar 262px, menu button hidden, collapse button visible, collapse → 78px | Passed |
| Tablet: sidebar 214px, bottom bar hidden | Passed |
| Mobile 390px: sidebar hidden, menu button visible, bottom bar = داشبورد/آزمونها/تخصیص آزمون/نتایج/بیشتر | Passed |
| Mobile drawer lists all ten modules | Passed (10 `data-route` entries) |
| Drawer → «بانک سؤال» navigates to `#/bank`, drawer closes, «بیشتر» active | Passed |
| All ten routes render their own heading with no error notice | Passed |
| No horizontal overflow on mobile (`scrollWidth − clientWidth = 0`) | Passed |
| No console errors during the sweep | Passed |
| Vazirmatn loaded (`document.fonts` status `loaded`, computed family on body and h1) | Passed |
| Standalone `dist` build: font inlined, renders dashboard | Passed |

## 11. Limitations and what remains

- **No real authentication or authorization server** — the standalone app cannot isolate
  teachers/students. Required before commercial use (§3 of `docs/SECURITY.md`).
- **Grading is client-side** — correct, but not authoritative against tampering.
- **No React/TypeScript/Vite, no backend** — planned, not done.
- **Widths 320/360/375/430/1920 and landscape** were not individually captured; the rules are
  breakpoint-based and 390/768/1280 were verified.
- **Student portal signed-in flow** was not re-driven in this upgrade; the projections it
  depends on are covered by automated tests.
- **Multi-tab reload** is covered by automated tests; the `storage` event path was not driven
  in the preview browser.
- Games execution remains unavailable and labelled.

## 12. Before integration with ClassManager Next

1. Implement the API in `docs/API-CONTRACTS.md` with server-side auth and projections.
2. Move grading behind the API and re-grade on the server.
3. Run the document import (`docs/MIGRATION.md`) with a validated backup.
4. Add Playwright end-to-end coverage for the teacher/student workflow against the API.
5. Point the UI at the API (the `CM.Service` seam) — views need no rewrite.
6. Then start the React/TypeScript milestones.
