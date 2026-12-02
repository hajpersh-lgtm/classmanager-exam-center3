# Test report — 1.0.0

Date: 2026-12-02. Environment: Node 22.23.5 in the project container; Chromium preview
against the sandbox compose service on port 3000.

## Automated suite

Command:

```sh
node --test tests/*.test.js
```

Result: **49 tests, 49 passed, 0 failed** (≈0.35 s).

Coverage by file:

| File | Tests | What is proven |
| --- | --- | --- |
| `tests/migration.test.js` | 5 | v0.7.0 keys migrate into a 1.0 state; submissions link to derived students; unknown exam/question/submission/settings fields survive; legacy keys remain; migration is idempotent; corrupt legacy data is preserved and reported; corrupt state is moved aside; future top-level/workspace/class fields survive a write cycle. |
| `tests/assignment.test.js` | 12 | Class-scoped assignment visibility; unpublished exams unreachable; attempt persistence and resume; answers restored; duplicate submit returns the same submission; graded one-attempt rule; practice retry; timeout auto-submit; “block” deadline policy; late answers rejected; assignment validation (draft exam, invalid window); assignment immutability once attempts exist; soft delete keeps history; session isolation; participation stats. |
| `tests/grading.test.js` | 12 | Persian/Arabic character, digit, punctuation, whitespace and case normalization; explicit-accepted-answer rule; MCQ/TF/unanswered/essay; pending-manual summary; atomic manual-score validation; finalize guard; partial grading; reopen; report averages only when graded; question-level statistics; CSV escaping/BOM; bank snapshots independent of later edits; duplicate detection. |
| `tests/backup.test.js` | 8 | Full backup contents and validation; merge adds without overwriting; replace requires confirmation and can be undone; invalid backups rejected before writing; duplicate IDs rejected; v0.7.0 backup import; quota failure leaves state untouched; failed replace keeps current data and safety snapshot. |
| `tests/security.test.js` | 12 | Control-character stripping and length caps; per-type answer sanitization; PBKDF2 PIN hashing (no plain text) and sign-in verification; cross-student submission/assignment access denied; CSV import header/quotes/duplicates; deletion guards preserve history; bank deletion does not change exams; exam delete/archive rules; oversized text bounded; grading settings only affect configured matching. |

Also run:

- `node --check` on every `src/core/*.js` and `src/ui/*.js` — no syntax errors.
- `node build.mjs` — 19 modules inlined into a 347 KB standalone HTML; no external `src=`/`href=` references remain.

## Browser verification (Chromium, real UI)

The teacher and student flows were driven through actual clicks, fills, navigation and
confirmation dialogs in the running app.

| Check | Result |
| --- | --- |
| Dashboard, all 10 teacher routes render without a page error or console error | Passed |
| Teacher assignment screen shows a live assignment, class, window, active badge and participation bar | Passed |
| Student signs in with a school code through the form | Passed |
| Student sees only the assigned exam card with subject/grade/count/duration | Passed |
| Start attempt → runner shows question 1 of 2 | Passed |
| Select an MCQ option and type an essay answer | Passed (autosave indicator reached “ذخیره شد”) |
| Submit through the real confirmation dialog | Passed |
| Submission persisted: `status: pending_manual`, `earned: 2 / 5`, one submission only | Passed |
| Duplicate submission path | Covered by automated test (same submission returned) |
| Reports screen shows the pending submission and participation | Passed |
| Grading modal shows the student answer, the key, the essay score input and feedback | Passed |
| Finalize grading with essay score 2.5 | Passed: `status: graded`, `earned: 4.5 / 5`, `manualPending: false` |
| Student result release after finalization | Passed via service assertion (`released: true`); result screen was captured for the pending state |
| Saved answer survives leaving the runner and re-entering the attempt route | Passed: stored attempt read back with answer, selected option restored, countdown continued at 14:59 |
| Saved attempt exists in `localStorage` before re-entry | Passed: attempt with `status: in_progress`, saved answer and timestamp |
| Mobile (390 px) runner layout | Passed: no horizontal overflow (`scrollWidth − clientWidth = 0`), single-column layout, readable controls |
| Mobile teacher dashboard | Passed: no horizontal overflow, bottom navigation visible |
| Standalone `dist/ClassManager_Exam_Center_v1.0.0.html` opens and renders the dashboard | Passed |
| Verification data removed afterwards | Passed: store and `localStorage` returned to 0 classes/students/exams/submissions |

### Honest note on full-page refresh

The platform-managed preview browser resets its web storage when a forced full document
reload is executed from a script, so a literal refresh could not be observed in that browser:
after reload the context was empty. Restoration was therefore verified in three independent
ways: (1) the attempt and answers are written to `localStorage` before navigation and read
back, (2) leaving and re-entering the attempt route restores the selected option and the
remaining time from that stored attempt, and (3) the store's load path and migration are
covered by the automated suite. A manual refresh in a normal browser uses the same stored
document and the same `getAttempt` path.

## Negative and edge cases covered by automation

Empty exam (cannot publish), zero/invalid question score, total-score mismatch, missing
accepted answer, expired assignment, inactive/deleted assignment, duplicate submission,
malformed backup, duplicate backup IDs, corrupted state, corrupted legacy key, oversized
text, CSV duplicates, deletion with history, cross-student access, quota failure, failed
replace restore.

## Not automatically verified

- Real multi-user or multi-device behavior (out of scope for localStorage).
- Safari/Firefox rendering (layout is standard CSS; only Chromium was exercised).
- PIN sign-in through the browser form (PIN hashing/sign-in is covered by automated tests).
- CSV file-picker download in a real browser (CSV generation and escaping are tested).
- Games execution — intentionally unavailable and labelled as such.
