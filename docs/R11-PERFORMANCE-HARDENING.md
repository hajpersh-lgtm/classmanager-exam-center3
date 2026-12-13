# R11 — بهینه‌سازی کارایی و سخت‌سازی عملیاتی

| | |
| --- | --- |
| شاخه | `performance-hardening` |
| SHA مبنا | `ba0929d868760be81f5ace3de34bc2877669efb8` (`main` پس از R10) |
| commit کد R11 | `583277f` (اصلاحات تست و مستندات در ادامه‌ی همین شاخه) |
| تاریخ | 2026-12-13 |
| دامنه | کارایی خواندن‌های پرتکرار + بستن ریسک‌های باز R10: M1، M3، L4، L5، L6 |

این مرحله سه بخش دارد: (۱) سنجش واقعی کوئری‌های پرتکرار و حذف الگوی N+1، (۲) بستن
ریسک‌های عملیاتی که در R10 پذیرفته یا باز مانده بودند، (۳) تست Regression و اجرای کامل
مجموعه‌ها روی PostgreSQL 16 و 18.

---

## ۱. خلاصه

| موضوع | پیش از R11 | پس از R11 |
| --- | --- | --- |
| لیست تکالیف دانش‌آموز، ۱۲ ردیف | ۳۱ کوئری | ۹ کوئری (مستقل از تعداد ردیف) |
| تحلیل آزمون، ۱۲ آزمون منتشرشده | ۲۵ کوئری | ۱۴ کوئری (مستقل از تعداد آزمون) |
| `NODE_ENV` فراموش‌شده روی هاست واقعی | فقط هشدار | fail-closed با `CMEC_ENV` |
| `npm run migrate` روی دیتابیس واقعی | بدون تأیید اجرا می‌شد | بدون `CMEC_MIGRATE_CONFIRM=yes` با کد ۲ رد می‌شود |
| توکن نشست در بدنه‌ی پاسخ | همیشه | با `AUTH_BEARER_TOKENS=0` حذف می‌شود |
| کانتینر تولید | کاربر root | همه‌ی فرایندها uid 1000 (`node`) |
| CSP صفحه | نبود `connect-src` مستقل | `connect-src` از `CMEC_API_ORIGIN` رندر می‌شود |
| باندل صفحه | بدون فشرده‌سازی | gzip در nginx: ۱٫۵ MB → ۰٫۴۸ MB |

---

## ۲. سنجش کارایی (قبل/بعد)

**روش.** شمارنده‌ی کوئری با patch کردن `pg.Client.prototype.query` روی همان فیکسچر تست
(`backend/src/test/performance-queries.test.ts`) نصب می‌شود: یک معلم، یک کلاس، یک دانش‌آموز
و آزمون‌های منتشرشده و تخصیص‌داده‌شده. اندازه‌گیری با ۳ ردیف و سپس ۱۲ ردیف انجام می‌شود و
اختلاف کوئری‌ها معیار است، نه عدد مطلق (شمارش شامل کوئری‌های احراز هویت و نشست هم هست).

**اجرای مبنا.** همان فایل تست روی worktree جدا از `ba0929d` کپی و با همان دیتابیس تست اجرا شد
(کد پیش از R11 تست کارایی ندارد؛ فقط خودِ تست اضافه شد).

| مسیر | پیش از R11 (`ba0929d`) | پس از R11 (`583277f`) |
| --- | --- | --- |
| `GET /student/assignments` — ۳ ردیف | ۱۳ | ۹ |
| `GET /student/assignments` — ۱۲ ردیف | ۳۱ | ۹ |
| رشد با ۹ ردیف اضافه | **+۱۸** | **۰** |
| `GET /analytics/exams/:id` — ۳ آزمون | ۱۶ | ۱۴ |
| `GET /analytics/exams/:id` — ۱۲ آزمون | ۲۵ | ۱۴ |
| رشد با ۹ آزمون اضافه | **+۹** | **۰** |

تست پس از R11 روی همان مسیرها assert می‌کند که رشد از ۳ کوئری بیشتر نشود؛ روی کد قبلی با
پیام `student assignment list grew by 18 queries for 9 extra rows (13 → 31)` شکست می‌خورد.

---

## ۳. تغییرات کد (کارایی)

| فایل | تغییر |
| --- | --- |
| `backend/src/modules/exams/assignments.controller.ts` | `views(rows)` جدید: آزمون، کلاس، دانش‌آموز و شمارش تلاش‌ها با `In(...)` و یک `GROUP BY` در چند کوئری ثابت؛ مسیر تک‌ردیفی `view()` برای پاسخ‌های تکی دست‌نخورده ماند. |
| `backend/src/modules/analytics/analytics.service.ts` | روند تحلیلی آزمون‌های منتشرشده به‌صورت دسته‌ای خوانده می‌شود، نه دو کوئری برای هر آزمون. |
| `backend/src/modules/attempts/attempts.service.ts` | داده‌های تکالیف/آزمون‌های لیست دانش‌آموز در یک pass جمع می‌شود. |
| `backend/src/modules/workspaces/workspaces.controller.ts` | شمارش‌ها و نام‌ها دسته‌ای شدند تا صفحه‌ی فضای کاری به تعداد کلاس‌ها کوئری نزند. |
| `backend/src/database/data-source.ts`، `run-migrations.ts`، `backend/src/test/helpers.ts` | محدوده‌ی pool مشترک: `max` (پیش‌فرض ۱۰)، `connectionTimeoutMillis: 10000` (بدون آن یک pool اشباع درخواست را بی‌نهایت در صف نگه می‌داشت) و `idleTimeoutMillis: 30000`. |

تغییر رفتار API: هیچ. شکل پاسخ‌ها یکسان است و تست‌های موجود همان فیلدها را assert می‌کنند.

---

## ۴. سخت‌سازی عملیاتی

### R10-M1 — `NODE_ENV` فراموش‌شده (اکنون fail-closed)

`CMEC_ENV` هویت استقرار را صریح می‌کند: `production`/`staging` کنترل‌های تولید را روشن
می‌کنند حتی اگر `NODE_ENV` ست نشده باشد؛ `development`/`test` آن‌ها را خاموش می‌کنند و همین
override در بوت گزارش می‌شود؛ مقدار ناشناخته بوت را با پیام رد می‌کند. بدون `CMEC_ENV`،
ترکیب «allowlist فقط https + `TRUST_PROXY=1`» به‌عنوان نشانه‌ی استقرار در نظر گرفته می‌شود.
`config.secureDeployment` تنها مرجع کوکی `Secure`، `originGuard`، بررسی کلیدهای کد ملی و
دروازه‌ی مهاجرت است.

### R10-M3 — توکن نشست در بدنه (سوئیچ مهاجرت)

`AUTH_BEARER_TOKENS=0` توکن‌ها را از بدنه‌ی پاسخ ورود/تازه‌سازی حذف می‌کند؛ کوکی‌های
httpOnly و CSRF دست‌نخورده می‌مانند. پیش‌فرض روشن است تا هیچ کلاینت Bearer موجودی نشکند.
تست `auth-cookie-only.test.ts` هر دو جهت، CSRF، refresh، چند-نشستی، logout و انقضا را
پوشش می‌دهد.

### R10-L4 — دروازه‌ی اجرای مهاجرت

`npm run migrate` پیش از هر اتصالی رد می‌کند (کد خروج ۲) مگر هدف `*_test`/`*_ci` باشد،
`CMEC_ENV` صریحاً `development`/`test` باشد، یا `CMEC_MIGRATE_CONFIRM=yes` ست شده باشد
(`deploy/cpanel/migrate.sh --yes` همان را ست می‌کند).

### R10-L5 — کانتینر بدون root

`deploy/nginx-main.conf` نسخه‌ی بدون root کانفیگ اصلی nginx است (pid و مسیرهای temp زیر
`/tmp`) و `Dockerfile` با `USER node` اجرا می‌شود. تأیید عملی روی ایمیج ساخته‌شده در §۶.

### R10-L6 — CSP صفحه

`deploy/nginx.conf` یک CSP سخت برای صفحه دارد (`script-src 'self'`، بدون `eval`،
`object-src 'none'`) و `__CMEC_CONNECT_SRC__` را در استارت کانتینر از `CMEC_API_ORIGIN`
رندر می‌کند؛ بدون آن `connect-src 'self'` می‌ماند. API همچنان CSP خودش را با helmet اعمال
می‌کند (`default-src 'none'`).

### هویت محیط در release امضاشده

`deploy/cpanel/agent/apply-release.mjs` و `tools/verify-deployed-state.mjs` هویت محیط را در
state امضاشده ثبت می‌کنند تا یک baseline از یک محیط در محیط دیگر پذیرفته نشود.

### فشرده‌سازی باندل

`deploy/nginx.conf` حالا gzip را برای HTML/CSS/JS/JSON/SVG روشن می‌کند: باندل ۱٬۵۰۰٬۰۷۴
بایتی با `Content-Encoding: gzip` و `Vary: Accept-Encoding` در ۴۸۴٬۳۴۴ بایت روی شبکه
می‌رسد (اندازه‌گیری با `curl -H 'Accept-Encoding: gzip'` روی ایمیج تولید).

---

## ۵. ریسک‌های باقی‌مانده

| شناسه | وضعیت | توضیح |
| --- | --- | --- |
| R10-M2 — قفل حساب با ۳۰ تلاش ناموفق | **پذیرفته، بدون تغییر** | راه‌حل استاندارد (شمارش IP متمایز یا تأخیر نمایی) رفتار قابل‌مشاهده‌ی کاربر را تغییر می‌دهد؛ سطل‌های R10-H2 هزینه‌ی حمله را محدود می‌کنند. نیازمند تصمیم مالک محصول. |
| اندازه‌ی باندل | **پذیرفته** | کل SPA یک باندل ۱٫۵ MB (۴۸۴ KB gzip) است. کلاینت وانیلا و بدون bundler است؛ code-splitting نیازمند تغییر معماری فرانت‌اند است، نه بهینه‌سازی موضعی. |
| بکاپ‌ها بدون کلید | **رفتار قبلی** | بدون `BACKUP_ENCRYPTION_KEY` مرکز بکاپ آرشیو نمی‌سازد و همین را در بوت گزارش می‌کند. |

---

## ۶. نتایج تست

| مجموعه | محیط | نتیجه |
| --- | --- | --- |
| تست‌های فرانت‌اند و ابزار | Node 22، کانتینر `api` روی `/workspace` | **۶۵۳ از ۶۵۳ pass** |
| مجموعه‌ی کامل بک‌اند | PostgreSQL 16، `node --test --test-concurrency=1` | **۴۹۶ تست: ۴۹۴ pass، ۲ fail** — هر دو فقط به‌خاطر `DATABASE_URL_TEST` غیر `*_test` (پیام: `prepareDatabase refuses to reset a database that is not named *_test`). اجرای مجدد همان دو فایل روی `cmec_test` (همراه تست کارایی): **۱۳۲ تست، همه pass** |
| تست‌های R11 (کارایی، کوکی‌فقط، دروازه‌ی مهاجرت) | PostgreSQL 16 | **۴ از ۴ pass** |
| همان تست‌ها | PostgreSQL 18 (`postgres:18-alpine`) | **۴ از ۴ pass** |
| ایمیج تولید | `docker build` بدون خطا | **موفق** |
| اجرای ایمیج تولید | uid، صفحه، API، CSP | همه‌ی فرایندها (nginx master + ۴ worker، node) **uid 1000**؛ صفحه ۲۰۰ با CSP رندرشده؛ `/api/v1/health/ready` ۲۰۰ |

CI پروژه همان مجموعه را روی ماتریس `postgres: ['16', '18']` با `DATABASE_URL_TEST` برابر
`.../cmec_test` اجرا می‌کند، پس دو fail محیطی بالا در CI رخ نمی‌دهند.

هیچ تستی حذف، Skip یا ضعیف نشد. دو اصلاح در تست‌های R11 انجام شد که هر دو باگ خودِ تست
بودند، نه کاهش پوشش:

1. `deployment-env.unit.test.ts` در سناریوی `CMEC_ENV=staging` از `APP_ORIGIN` با `http`
   استفاده می‌کرد؛ کانفیگ به‌درستی آن را رد می‌کند. فیکسچر به origin معتبر https تغییر کرد.
2. `auth-cookie-only.test.ts` کوئری انقضا را روی کلاینت ادمین (متصل به دیتابیس maintenance)
   می‌زد؛ به کلاینتی متصل به دیتابیس تست منتقل شد. `migration-gate.test.ts` هم به دو تست
   تقسیم شد: بخش «رد پیش از اتصال» بدون هیچ دیتابیسی اجرا می‌شود و بخش اعمال مهاجرت روی
   `*_test` می‌ماند.

---

## ۷. بازتولید سنجش

```sh
# داخل کانتینر api، با دیتابیس تست
export DATABASE_URL_TEST="$(node -p 'const u=new URL(process.env.DATABASE_URL);u.pathname="/cmec_test";u.href')"
cd /workspace/backend && npm run build
node --test dist/test/performance-queries.test.js
# # student assignments: 9 queries for 3 rows → 9 for 12 rows
# # exam analytics: 14 queries for 3 published exams → 14 for 12

# مبنای قبل از R11
git worktree add --detach /tmp/base ba0929d
ln -s /workspace/backend/node_modules /tmp/base/backend/node_modules
cp backend/src/test/performance-queries.test.ts /tmp/base/backend/src/test/
cd /tmp/base/backend && ./node_modules/.bin/tsc -p tsconfig.json && node --test dist/test/performance-queries.test.js
# # student assignments: 13 queries for 3 rows → 31 for 12 rows
# # exam analytics: 16 queries for 3 published exams → 25 for 12
```
