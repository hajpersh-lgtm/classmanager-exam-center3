# PR #126 — Content Studio UI review (real screenshots)

Captured on 2026-12-19 from the running application in the sandbox preview
(host port 3000, static client + NestJS API + PostgreSQL), signed in through the
real sign-in form as a **temporary local super-admin account** created only for
this review. The account was revoked afterwards (suspended, password rotated);
it could not be deleted because `audit_events` is append-only and the account
owns the audit rows from this review. The two test API credentials were deleted
from the local database.

- Desktop captures: 1280 × 800 CSS pixels.
- Mobile captures: ~375 px viewport (750 × 1624 device pixels, 2× DPR).
- Language/direction: Persian, RTL, the app's default light theme.

## Security of these images

- Every API key shown is an obvious fake (`ui-review-fake-key-…`); the UI only
  ever renders the masked hint (`••••1111`, `••••2222`).
- No real API key, secret, national code, personal data or real account appears
  in any capture.
- The account name shown in the header is a review fixture ("مدیر بررسی رابط
  کاربری"), not a person.

## What was verified in the running app

All nine studio sections now render, tabs switch to the right section, the API
management form stores a credential and re-renders the list, the activation
dialog opens and the server refuses a paid/unknown-cost provider without the
server opt-in, the delete confirmation opens, validation errors appear inline,
the per-credential audit history loads, and no page produces horizontal
overflow at ~375 px.

Two real UI defects were found during this review and fixed in the same branch
before these captures were taken:

1. Every section render was called without its context, so each section failed
   with `Cannot read properties of undefined (reading 'env')`.
2. Switching a studio tab re-drew the tab strip but never loaded the section,
   and a slow section could paint over the tab opened after it.

## Files

| # | File | Section | Viewport | What it shows |
|---|---|---|---|---|
| 01 | `01-studio-dashboard.png` | داشبورد | desktop | Studio overview: source/question/page counters, daily & monthly quota, provider status, recent requests and errors. |
| 02 | `02-source-library.png` | کتابخانه منابع | desktop | Upload form for a textbook PDF, license-rights notice and the source list card. |
| 03 | `03-curriculum.png` | ساختار برنامه درسی | desktop | Curriculum level form (type, parent, grade, subject, order) and the registered-levels card. |
| 04 | `04-question-generation.png` | تولید سؤال | desktop | Generation form and the empty-source notice ("no ready source; upload a PDF first"). |
| 05 | `05-review-queue.png` | صف بررسی سؤال‌ها | desktop | Human-review queue: filters, bulk-approval warning and the empty state. |
| 06 | `06-question-bank.png` | بانک سؤال | desktop | Questions transferred to the central bank (empty state). |
| 07 | `07-usage-quota.png` | مصرف و سهمیه AI | desktop | Usage counters and the editable studio quota limits. |
| 08 | `08-provider-and-api-list.png` | تنظیمات Provider | desktop | Provider policy card plus the API management card: add form and a stored, masked credential. |
| 09 | `09-api-empty-state.png` | تنظیمات Provider → مدیریت APIها | desktop | The "no API stored yet" state and the add-API form before any credential exists. |
| 10 | `10-add-api-form.png` | مدیریت APIها | desktop | Add form filled with a fake key; the key field is masked and the helper text explains encrypted storage. |
| 11 | `11-one-api.png` | مدیریت APIها | desktop | One stored API (inactive), masked hint, status/quota rows and the action row. |
| 12 | `12-multiple-apis.png` | مدیریت APIها | desktop | Several stored APIs with save toasts, newest first. |
| 13 | `13-activate-confirm.png` | مدیریت APIها | desktop | One-click activation confirmation dialog ("only active API in the studio"). |
| 14 | `14-provider-policy-error.png` | مدیریت APIها | desktop | Server refusal of the activation: paid/unknown-cost provider needs `AI_CONTENT_ALLOW_PAID_PROVIDER=yes`. |
| 15 | `15-delete-confirm.png` | مدیریت APIها | desktop | Destructive delete confirmation for an inactive API (active APIs cannot be deleted). |
| 16 | `16-validation-error.png` | مدیریت APIها | desktop | Inline validation error when the display name is empty. |
| 17 | `17-connection-test-blocked.png` | مدیریت APIها | desktop | "Test connection" refused by the same provider cost policy, with the persistent error box. |
| 18 | `18-activity-log.png` | گزارش فعالیت‌ها | desktop | Activity log listing the credential audit events. |
| 19 | `19-mobile-dashboard.png` | داشبورد | ~375 px | Mobile layout: stacked stat cards, RTL intact, no horizontal overflow. |
| 20 | `20-mobile-api-management.png` | مدیریت APIها | ~375 px | Mobile add-API form below the sticky header, full-width fields, no clipping. |
| 21 | `21-mobile-api-card.png` | مدیریت APIها | ~375 px | Mobile credential card: badges, masked hint, action buttons wrapping without overflow. |
| 22 | `22-credential-actions-and-history.png` | مدیریت APIها | desktop | Expanded rename form, replace-key form, and the per-API audit history + usage panel. |
| 23 | `23-activity-log-readable-desktop.png` | گزارش فعالیت‌ها | desktop | Activity log as Persian titles plus labelled fields (API name, provider, previous name, result) — no raw JSON and no key material. |
| 24 | `24-activity-log-readable-mobile.png` | گزارش فعالیت‌ها | ~375 px | The same log at a narrow viewport: wrapped meta lines, the timestamp on its own row, no horizontal overflow. |
| 25 | `25-stored-api-list.png` | مدیریت APIها | desktop | Two stored APIs (one renamed, one with a replaced key): masked hints, status badges and the full action row. |
| 26 | `26-activation-refused-by-policy.png` | مدیریت APIها | desktop | A real activation attempt refused by the server's provider cost policy; the API stays inactive. |
| 27 | `27-add-api-form-filled.png` | مدیریت APIها | desktop | Add-API form with an obviously fake key in the masked field and the encrypted-storage helper text. |
| 28 | `28-api-history-readable.png` | مدیریت APIها → تاریخچه | desktop | Per-API audit history with the same readable titles, and the empty usage table («مصرفی ثبت نشده است»). |

## Readable audit log (second capture pass)

Captures 23–28 come from the later pass that replaced the raw metadata dump:
the activity log and the per-API history now render a Persian title per known
action plus labelled fields, hide any field whose name could carry key material,
and print «جزئیاتی ثبت نشده است.» when an event has nothing renderable. Capture
18 (`18-activity-log.png`) is the earlier raw-JSON rendering and is kept for
comparison. The stored audit row itself is unchanged — only its presentation is.

The activity log also uses the module's existing activity-feed list instead of a
five-column table, so the same event stays readable at ~375 px (capture 24 shows
no horizontal overflow).

## States that could not be captured (environment limits)

| Requested state | Status | Why |
|---|---|---|
| Active API / one-click activation success | **Not captured** | The only provider registered in this non-test environment is `gemini`, classified as *unknown cost*. Activating it requires the product owner's explicit `AI_CONTENT_ALLOW_PAID_PROVIDER=yes`; enabling a paid/unknown provider was out of scope for this review. |
| Successful connection test | **Not captured** | Same policy gate; a real key would also have been required, and no real key may be used. |
| Failed connection test against the provider | **Not captured** | The policy check runs before the provider call, so the request is refused (captured in 17) instead of reaching a provider. |
| Provider permission / quota / rate-limit errors from a real provider | **Not captured** | Same reason; these states need a working, policy-approved provider. |
| "Delete the active API" blocked | **Not captured** | Requires an active API, which cannot be created under the policy above. The button is disabled and carries the explanation; the rule is covered by the API tests. |
| Missing encryption key error (`CONTENT_STUDIO_CREDENTIAL_ENCRYPTION_UNAVAILABLE`) | **Not captured** | The sandbox always has `NATIONAL_CODE_ENC_KEY` configured (the legacy `v1` fallback), so the key cannot be removed without breaking API boot. Covered by automated tests instead. |
| Quota-exhausted generation error | **Not captured** | Requires a ready source and an approved provider; not reachable with the current sandbox data/policy. |
| Populated source/question/bank data | **Not captured** | The sandbox database is empty for this feature; the sections are shown in their real empty states. |
| Second-user / collaboration states | Not applicable | No collaborative surface exists in this studio. |

The studio UI was verified signed in as a super admin. Signed-out behaviour
(the studio tab is absent for other roles) is enforced server-side and covered
by the API access-control tests.
