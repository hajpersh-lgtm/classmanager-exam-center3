# Test report — 1.0.0 (hardening update)

Date: 2026-12-02. Environment: Node 22.23.5 inside the project container; Chromium preview
against the sandbox compose service on port 3000.

## 1. Automated suite

```sh
node --test tests/*.test.js
```

Result: **59 tests, 59 passed, 0 failed** (≈0.4 s). Baseline before this upgrade was 49/49.

| File | Tests | What is proven |
| --- | --- | --- |
| `tests/migration.test.js` | 5 | v0.7.0 keys migrate; submissions link to derived students; unknown fields survive; legacy keys kept; idempotent; corrupt data preserved and reported; corrupt state moved aside. |
| `tests/assignment.test.js` | 12 | Class-scoped visibility; unpublished exams unreachable; attempt persistence/resume; duplicate submit returns the same submission; one-attempt rule; practice retry; timeout auto-submit; `block` policy; late answers rejected; assignment validation; immutability once attempts exist; soft delete; session isolation; participation stats. |
| `tests/grading.test.js` | 12 | Persian/Arabic normalization; accepted-answer rule; MCQ/TF/unanswered/essay; pending-manual summary; atomic manual scoring; finalize guard; partial grading; reopen; averages only when graded; question stats; CSV escaping/BOM; snapshots independent of later edits; duplicate detection. |
| `tests/backup.test.js` | 8 | Backup contents/validation; merge adds without overwriting; replace needs confirmation and can be undone; invalid backups rejected before writing; duplicate ids rejected; v0.7.0 import; quota failure leaves state untouched; failed replace keeps data + snapshot. |
| `tests/security.test.js` | 12 | Control characters stripped, lengths capped; per-type answer sanitization; PBKDF2 PIN (no plain text) and verification; cross-student access denied; CSV import headers/quotes/duplicates; deletion guards; bank deletion does not change exams; exam delete/archive rules; oversized text bounded; grading settings scope. |
| `tests/hardening.test.js` | 10 | **New.** In-progress attempt carries no key/explanation/`isCorrect`; submit response is a projection (no `examSnapshot`, `earned: null` until release) while the stored record keeps the score; practice releases immediately; expiry auto-submit projects; CSV formula injection neutralised (direct and via `studentsCsv`); second tab cannot overwrite (`CONFLICT`) and recovers after `reload()`; participation de-duplicates, ignores inactive students and report filters; `started` counts distinct students; editing a bank question leaves a published exam unchanged. |

Also run:

- `node --check` on `src/core/*.js` and `src/ui/*.js` — no syntax errors.
- `node build.mjs` — 19 modules + inlined Vazirmatn → `dist/ClassManager_Exam_Center_v1.0.0.html`
  (507 KB); no external `src=`/`href=` references remain and the font is a `data:` URI.

## 2. Browser verification (Chromium, real UI)

| Check | Result |
| --- | --- |
| Desktop 1280: sidebar 262px, mobile controls hidden, collapse toggle → 78px | Passed |
| Tablet 768×1024: sidebar 214px, bottom bar hidden | Passed |
| Mobile 390×844: sidebar hidden, menu button visible, bottom bar = داشبورد، آزمون‌ها، تخصیص آزمون، نتایج و تصحیح، بیشتر | Passed |
| Mobile drawer contains all ten modules (`data-route` list) | Passed |
| Drawer → «بانک سؤال»: navigates to `#/bank`, heading «بانک سؤال», drawer closes, «بیشتر» active | Passed |
| All ten routes render their own heading, no error notice | Passed |
| Mobile horizontal overflow | Passed: `scrollWidth − clientWidth = 0` |
| Console errors during the sweep | Passed: none |
| Vazirmatn: `document.fonts` face `loaded`, computed family on `body` and `h1` | Passed |
| Standalone `dist` build renders the dashboard with the inlined font | Passed |

The teacher/student end-to-end flow (class → students → questions → exam → assignment →
student attempt → grading → reports) was verified in the previous release run and is covered
by the automated suites; it was not re-driven here because the views were not modified.

## 3. Not automatically verified

- Widths 320/360/375/430/1920 and landscape orientations were not individually captured.
- The `storage`-event reload path (two real browser tabs) is covered by the store-level
  conflict test, not driven in the preview browser.
- Student portal signed-in flow was not re-driven this round; the projection functions it
  uses are unit-tested.
- CSV file download through the browser's file picker (generation and escaping are tested).
- PIN sign-in through the browser form (service-level hashing/sign-in is tested).
- Games execution — intentionally unavailable and labelled as such.
- Real multi-user behaviour — impossible without the backend (see `docs/SECURITY.md`).

## 4. Negative and edge cases covered

Empty exam (cannot publish), invalid question score, total-score mismatch, missing accepted
answer, expired assignment, inactive/deleted assignment, duplicate submission, malformed
backup, duplicate backup ids, corrupted state, corrupted legacy key, oversized text, CSV
duplicates, deletion with history, cross-student access, quota failure, failed replace,
concurrent tab write, formula-bearing cell values.
