# R11 — بهینه‌سازی کارایی و سخت‌سازی عملیاتی

| | |
| --- | --- |
| شاخه | `performance-hardening` |
| SHA مبنا | `ba0929d868760be81f5ace3de34bc2877669efb8` (`main` پس از R10) |
| commit کد R11 | `583277f` و `6d029a7` (کارایی، فشرده‌سازی، سخت‌سازی) + commit نهایی این دور (Node 24، دروازه‌ی مهاجرت، M2، CSP بازی) |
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
| `npm run migrate` روی دیتابیس واقعی | بدون تأیید اجرا می‌شد | بدون `CMEC_MIGRATE_CONFIRM=yes` با کد ۲ رد می‌شود؛ `CMEC_ENV=development` دیگر راه فرار نیست |
| قفل حساب قربانی (R10-M2) | ۳۰ تلاش از هر آدرسی، حساب را ۱۵ دقیقه قفل می‌کرد | قفل حذف شد؛ تأخیر تدریجی سقف‌دار روی `(آدرس، هویت)` |
| CSP سند بازی HTML5 | `default-src` از `Host` درخواست ساخته می‌شد | از `APP_ORIGIN` پیکربندی‌شده؛ Host خوانده نمی‌شود |
| Node.js ایمیج تولید | ۲۲ | **۲۴** (assert در build و در استارت) |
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

### R10-L4 — دروازه‌ی اجرای مهاجرت (بازبینی‌شده در R11)

نسخه‌ی R10 یک راه فرار داشت: `CMEC_ENV=development|test` (و `NODE_ENV=development|test`)
بدون تأیید اجازه‌ی مهاجرت می‌داد. یک شل توسعه‌ای که به دیتابیس واقعی وصل بود، دقیقاً همان
اشتباهی است که این دروازه برای آن ساخته شده بود؛ پس در R11 حذف شد.

سیاست فعلی (`backend/src/database/run-migrations.ts`):

| هدف | بدون `CMEC_MIGRATE_CONFIRM=yes` |
| --- | --- |
| نام دیتابیس دقیقاً `*_test` یا `*_ci` (از URL سالم پارس‌شده) | مجاز |
| هر نام دیگر، مستقل از `NODE_ENV`/`CMEC_ENV` | **رد، کد ۲** |
| URL نامعتبر، بدون host یا بدون نام دیتابیس | **رد، کد ۲** |
| نام‌های شبیه موقت (`_test`، `test`، `mydb_test2`، `MYDB_TEST`) | **رد، کد ۲** |

بررسی پیش از ساخت اتصال انجام می‌شود و تست `migration-gate.test.ts` این را با شمارنده‌ی
سوکت اثبات می‌کند: در حالت رد، سرورِ آزمون هیچ اتصالی نمی‌بیند؛ در حالت تأییدشده همان هدف
شبکه را لمس می‌کند. `deploy/cpanel/migrate.sh --yes` همچنان تصمیم صریح اپراتور را به
`CMEC_MIGRATE_CONFIRM=yes` ترجمه می‌کند. جزئیات در `docs/MIGRATION.md` §1.3.1.

### R10-M2 — قفل‌شدن حساب قربانی (در R11 بسته شد)

سطل سراسری حساب (`ACCOUNT_ATTEMPT_LIMIT = 30`) حذف شد: هر کسی می‌توانست با ۳۰ تلاش از
آدرس خودش، یک حساب مشخص را ۱۵ دقیقه قفل کند. جای آن سه لایه ماند:

- پنجره‌ی سخت `(آدرس، هویت)` با ۱۰ تلاش در ۱۵ دقیقه — همان هاستی که حدس می‌زند رد می‌شود؛
- بودجه‌ی خطای آدرس‌محور (۱۰۰ تلاش در ۱۵ دقیقه) که با عوض‌کردن شناسه دور نمی‌خورد؛
- شمارنده‌ی سراسری خطای حساب (`acctfail:` با HMAC، هرگز کد ملی خام) که فقط **تأخیر**
  اضافه می‌کند: `AUTH_DELAY_AFTER`، `AUTH_DELAY_STEP_MS`، `AUTH_DELAY_MAX_MS`،
  `AUTH_ACCOUNT_SOFT_LIMIT`. تأخیر سقف دارد (پیش‌فرض ۲ ثانیه) و هیچ درخواستی را رد نمی‌کند،
  پس قربانی همیشه وارد می‌شود؛ فقط کندتر. ورود موفق شمارنده‌ی همان منبع و شمارنده‌ی حساب را
  پاک می‌کند.

شمارنده‌ها در PostgreSQL هستند، پس چند نمونه‌ی API یک مقدار را می‌بینند؛ این استقرار Redis
ندارد و راه‌حل process-local به‌عنوان توزیع‌شده معرفی نمی‌شود. **محدودیت مستند:** حمله‌ی
توزیع‌شده با یک آدرس تازه برای هر تلاش کند می‌شود، نه متوقف؛ چون هر قفل سراسری همان DoS
علیه قربانی است. سیگنال آن در رویدادهای `login.failed` و پنل امنیتی می‌ماند.

تست `auth-m2-lockout.test.ts` با آدرس‌های مجزا از طریق `X-Forwarded-For` این موارد را
assert می‌کند: قفل‌نشدن قربانی پس از ۱۰ تلاش مهاجم، رد شدن آدرس مهاجم، نبود سطل
`*:acct:*`، پاک‌شدن شمارنده‌ها با ورود موفق، رشد و سقف تأخیر، و یکسان‌بودن پاسخ «کد ملی
ناموجود» با «رمز غلط».

### Docker — Node.js 24

هر دو مرحله‌ی `Dockerfile` روی `node:24-bookworm-slim` هستند (پیش از این ۲۲ بود، در حالی
که CI، build مک‌پنل و ماتریس تست بک‌اند روی ۲۴ اجرا می‌شوند). نسخه دو بار assert می‌شود:
یک `RUN node -e` در مرحله‌ی runtime هنگام build، و یک بررسی در `deploy/start.sh` هنگام
بالا آمدن کانتینر (`runtime: node v24.24.0, uid 1000`).

### R10-L5 — کانتینر بدون root

`deploy/nginx-main.conf` نسخه‌ی بدون root کانفیگ اصلی nginx است (pid و مسیرهای temp زیر
`/tmp`) و `Dockerfile` با `USER node` اجرا می‌شود. تأیید عملی روی ایمیج ساخته‌شده در §۶.

### R10-L6 — CSP صفحه

`deploy/nginx.conf` یک CSP سخت برای صفحه دارد (`script-src 'self'`، بدون `eval`،
`object-src 'none'`) و `__CMEC_CONNECT_SRC__` را در استارت کانتینر از `CMEC_API_ORIGIN`
رندر می‌کند؛ بدون آن `connect-src 'self'` می‌ماند. API همچنان CSP خودش را با helmet اعمال
می‌کند (`default-src 'none'`).

**بررسی عملی R11 — Host header.** `connect-src` صفحه فقط از `CMEC_API_ORIGIN` ساخته می‌شود
(`deploy/csp.js` هیچ header درخواست را نمی‌خواند)، و روی کانتینر تولید با
`curl -H 'Host: evil.example'` هم `connect-src 'self'` برگشت؛ هیچ origin دلخواهی از Host
ساخته نمی‌شود. تنها جای دیگری که یک header به CSP می‌رسید، سند sandbox‌شده‌ی بازی بود:
`game-packages.controller.ts` مقدار `default-src` را از `req.headers.host` می‌ساخت، پس یک
Host دلخواه (DNS rebinding یا پراکسی بازنویس) می‌توانست origin خودش را به سیاست بازی اضافه
کند. اکنون `gameContentCsp(config.appOrigin)` از فهرست پیکربندی‌شده ساخته می‌شود، هر ورودی
اعتبارسنجی می‌شود و Host خوانده نمی‌شود؛ `game-content-csp.unit.test.ts` این را assert
می‌کند. پل `postMessage` دست‌نخورده است و `game-bridge.test.js` اکنون خود پل را تست می‌کند:
`event.source` همان فریم، nonce همان تلاش، `game_ready` وضعیت را عوض می‌کند و
`game_completed` نتیجه را به `/student/game-attempts/:id/result` می‌فرستد؛ پیام با nonce
جعلی چیزی ارسال نمی‌کند. سندباکس فریم (`sandbox` بدون `allow-same-origin`) هم assert می‌شود.

### هویت محیط در release امضاشده

`deploy/cpanel/agent/apply-release.mjs` و `tools/verify-deployed-state.mjs` هویت محیط را در
state امضاشده ثبت می‌کنند تا یک baseline از یک محیط در محیط دیگر پذیرفته نشود.

### فشرده‌سازی باندل

`deploy/nginx.conf` حالا gzip را برای HTML/CSS/JS/JSON/SVG روشن می‌کند: باندل ۱٬۵۰۰٬۰۷۴
بایتی با `Content-Encoding: gzip` و `Vary: Accept-Encoding` در ۴۸۴٬۳۴۴ بایت روی شبکه
می‌رسد (اندازه‌گیری با `curl -H 'Accept-Encoding: gzip'` روی ایمیج تولید).

---

## ۵. وضعیت ریسک‌های R10 و ریسک‌های باقی‌مانده

| شناسه R10 | وضعیت در R11 |
| --- | --- |
| R10-M1 — `NODE_ENV` فراموش‌شده | **بسته شد** — `CMEC_ENV` صریح و کنترل‌های fail-closed (§۴). |
| R10-M2 — قفل حساب قربانی | **بسته شد** — قفل سراسری حذف و با تأخیر تدریجی سقف‌دار جایگزین شد (§۴). |
| R10-M3 — توکن نشست در بدنه | **سوئیچ مهاجرت** — `AUTH_BEARER_TOKENS=0`؛ پیش‌فرض روشن تا کلاینت Bearer موجود نشکند. |
| R10-L4 — دروازه‌ی مهاجرت | **سخت‌تر شد** — راه فرار `CMEC_ENV=development|test` حذف شد و URL نامعتبر fail-closed است (§۴). |
| R10-L5 — کانتینر با کاربر root | **بسته شد** — همه‌ی فرایندها uid 1000، اثبات‌شده روی ایمیج ساخته‌شده (§۸). |
| R10-L6 — CSP صفحه | **بررسی و اصلاح شد** — `connect-src` فقط از پیکربندی؛ CSP سند بازی دیگر از Host ساخته نمی‌شود (§۴). |

| ریسک باقی‌مانده | وضعیت | دلیل پذیرش |
| --- | --- | --- |
| حمله‌ی توزیع‌شده با آدرس تازه در هر تلاش | **پذیرفته، مستند** | هر قفل سراسری حساب همان DoS علیه قربانی است که R10-M2 را ساخت؛ تأخیر و بودجه‌ی هر آدرس هزینه را بالا می‌برد و رویداد `login.failed` سیگنال می‌دهد. |
| تأخیر ورود روی منابع سرور | **پذیرفته** | هر تلاش پس از آستانه تا ۲ ثانیه (قابل تنظیم) نگه داشته می‌شود؛ پنجره‌ی سخت ۱۰ تلاش برای هر `(آدرس، هویت)` سقف عملی هر منبع است و `await` رویداد loop را بلوکه نمی‌کند. |
| اندازه‌ی باندل | **پذیرفته** | کل SPA یک باندل ۱٬۵۰۰٬۰۷۴ بایتی (۴۸۴٬۳۴۴ بایت gzip) است. کلاینت وانیلا و بدون bundler است؛ code-splitting نیازمند تغییر معماری فرانت‌اند است، نه بهینه‌سازی موضعی. |
| بکاپ‌ها بدون کلید | **رفتار قبلی** | بدون `BACKUP_ENCRYPTION_KEY` مرکز بکاپ آرشیو نمی‌سازد و همین را در بوت گزارش می‌کند. |
| طبقه‌بندی HIGH در PR Risk | **نیازمند تصمیم انسانی** | تغییر واقعی در auth/database/deploy است؛ کنترل نه حذف و نه دور زده شد (§۹). |

---

## ۶. نتایج تست

| مجموعه | محیط | نتیجه |
| --- | --- | --- |
| فرانت‌اند و ابزار (کل `tests/*.test.js`) | **Node 24** (`node:24-bookworm`، git موجود برای تست‌های release) | **۶۵۶ تست: ۶۵۶ pass، ۰ fail، ۰ skip** |
| مجموعه‌ی کامل بک‌اند | **PostgreSQL 16**، `node --test --test-concurrency=1`، Node 22 (کانتینر توسعه) | **۶۳۷ تست: ۶۳۷ pass، ۰ fail، ۰ skip** |
| مجموعه‌ی کامل بک‌اند | **PostgreSQL 18** (`postgres:18-alpine`)، همان دستور | **۶۳۷ تست: ۶۳۷ pass، ۰ fail، ۰ skip** |
| دروازه‌ی مهاجرت (جدید) | PostgreSQL 16، Node 24 | **۳ تست / ۱۰ زیرتست pass** — رد پیش از اتصال، شمارنده‌ی سوکت، اعمال روی `*_test`/`*_ci` و تأیید صریح |
| R10-M2 (جدید) | PostgreSQL 16، Node 24 | **۶ از ۶ pass** |
| CSP سند بازی (جدید) | Node 24، بدون دیتابیس | **۴ از ۴ pass** |
| رگرسیون کارایی | PostgreSQL 16، Node 24 | **pass** — تکالیف دانش‌آموز ۹ کوئری برای ۳ و ۱۲ ردیف؛ تحلیل آزمون ۱۴ برای ۳ و ۱۲ آزمون |
| پل بازی HTML5 (جدید) | Node 24 | **۳ از ۳ pass** — سندباکس فریم، `game_ready`، `game_completed` و رد nonce جعلی |
| ایمیج تولید | `docker build` روی `node:24-bookworm-slim` | **موفق**، `node v24.24.0` داخل ایمیج |
| اجرای ایمیج تولید | uid، صفحه، API، CSP، volume | همه‌ی فرایندها **uid 1000**؛ صفحه ۲۰۰ با CSP؛ `/api/v1/health/ready` ۲۰۰؛ حجم بکاپ نوشتنی و پایدار (§۸) |

CI پروژه همان مجموعه را روی ماتریس `postgres: ['16', '18']` با Node 24 و
`DATABASE_URL_TEST=.../cmec_test` اجرا می‌کند؛ هر دو ردیف بالا محلی و بدون هیچ skip اجرا شد.

هیچ تستی حذف، Skip یا ضعیف نشد. تغییرات R11 در تست‌های موجود، هر یک سخت‌گیرانه‌تر از قبل:

1. `integration.test.ts` — تست‌های محدودیت ورود قبلاً دو سطل (آدرس+هویت و حساب) را انتظار
   داشتند؛ اکنون یک سطل سخت و یک شمارنده‌ی `acctfail:` جدا را assert می‌کنند و **اضافه بر آن**
   بررسی می‌کنند که هیچ سطل `*:acct:*` وجود ندارد. پوشش پنجره‌ی آدرس/هویت دست‌نخورده است.
2. `migration-gate.test.ts` — به سه تست تقسیم شد: رد پیش از اتصال (بدون هیچ دیتابیسی)،
   اثبات نبودِ سوکت، و اعمال روی `*_test`/`*_ci`. موارد `development`/`test` که قبلاً «مجاز»
   بودند اکنون باید **رد** شوند، یعنی assertion سخت‌تر شده است.
3. `helpers.ts` — سرور تست فقط وقتی `TRUST_PROXY=1` است `trust proxy` را مثل `main.ts`
   تنظیم می‌کند، تا تست‌های آدرس‌محور واقعاً `X-Forwarded-For` را ببینند.
4. دو اصلاح قبلی R11 هم پابرجاست: فیکسچر `deployment-env.unit.test.ts` با origin معتبر https،
   و کوئری انقضای `auth-cookie-only.test.ts` روی کلاینت متصل به دیتابیس تست.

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

---

## ۸. اثبات اجرای واقعی ایمیج تولید (Node.js 24)

`docker build` روی `node:24-bookworm-slim` موفق شد و کانتینر با همان ایمیج اجرا و بررسی شد:

| بررسی | نتیجه |
| --- | --- |
| Node داخل ایمیج | `node --version` → **v24.24.0** (assert در build و در `deploy/start.sh`) |
| کاربر پیش‌فرض ایمیج | `id -u` → **1000** (`USER node`) |
| خط بوت | `runtime: node v24.24.0, uid 1000` |
| فرایندها | pid 1 `cmec-start` (bash), pid 25 `node dist/main.js`, pid 26 `nginx: master`, pid 27/28/30/32 `nginx: worker` — **همه uid 1000** |
| صفحه | `GET /` → 200 (۱٬۵۴۰ بایت HTML) با CSP رندرشده |
| سلامت | `GET /api/v1/health/ready` → 200 (هم از بیرون و هم از `HEALTHCHECK` خود ایمیج) |
| CSP صفحه | `default-src 'self'; script-src 'self'; …; connect-src 'self'; object-src 'none'; frame-ancestors 'self'` |
| Host دلخواه | `curl -H 'Host: evil.example' /` → همان `connect-src 'self'`؛ هیچ origin از Host ساخته نمی‌شود |
| gzip | `app.js` ۱٬۵۰۰٬۰۷۴ → **۴۸۴٬۳۴۴** بایت؛ `app.css` ۱۳۲٬۵۵۶ → **۲۵٬۵۸۲**؛ `index.html` ۱٬۵۴۰ → **۸۸۶**؛ `recovery-token.js` ۶۰۶ (زیر آستانه‌ی gzip، بدون `Content-Encoding`) |
| volume بکاپ | `BACKUP_DIR=/var/lib/xdars-backups` روی named volume؛ نوشتن با uid 1000 موفق؛ فایل نشانه پس از `docker restart` باقی ماند و سلامت دوباره ۲۰۰ شد |

رفتار مستند volume: یک named volume تازه مالکیت uid 1000 را از ایمیج می‌گیرد؛ یک bind mount
را باید یک‌بار روی هاست به uid 1000 تغییر مالکیت داد، وگرنه سرویس بکاپ نمی‌تواند بنویسد.

---

## ۹. وضعیت PR Risk و مسیر تأیید انسانی

`Classify release risk from the diff` روی این شاخه **HIGH** است (exit code 2) و همین‌طور
می‌ماند؛ کنترل حذف، غیرفعال یا دور زده نشد و diff برای سبز کردن آن دستکاری نشد.

- طبقه‌بندی از خود diff می‌آید: فایل‌های `Dockerfile` و `deploy/**` (deploy)،
  `backend/src/modules/auth/**` (auth)، `backend/src/database/**` (database)،
  `backend/src/modules/**` (backend/api)، و `tools/verify-deployed-state.mjs` و
  `tests/ftps-release.test.js` که در allowlist نیستند (Default Deny → `unknown-path`).
- این job فقط summary می‌نویسد و خودش fail می‌شود؛ label یا PR comment تولید نمی‌کند و
  classifier صریحاً ورودی label را رد می‌کند.
- `publish.yml` کلاس ریسک را نمایش می‌دهد ولی ورودی تصمیمش نیست؛ انتشار به
  `confirm_production_deploy`، `migration_preapproved` و یک اجرای موفق `ci.yml` روی همان
  commit گره خورده است.
- در مخزن هیچ `environment:` محافظت‌شده، `CODEOWNERS` یا workflow تأیید دوم‌نفره وجود ندارد؛
  این‌ها تنظیمات سمت GitHub هستند و از مخزن قابل اثبات نیستند.

**پیشنهاد مستقل (خارج از این PR، بدون تضعیف کنترل):** یک GitHub Environment با
required reviewer روی `publish.yml`، به‌همراه `CODEOWNERS` برای `backend/src/modules/auth`,
`backend/src/database`, `deploy/**` و `Dockerfile`، و یک ورودی `risk_acknowledged_by` در
`workflow_dispatch` که نام تأییدکننده را در summary ثبت کند. تا آن زمان، HIGH یعنی
**تصمیم انسانی مالک محصول** پیش از هر merge یا انتشار.

---

## ۱۰. گزارش نهایی

| | |
| --- | --- |
| SHA مبنا | `ba0929d868760be81f5ace3de34bc2877669efb8` |
| SHA پیش از این دور | `6d029a78453cb9c6a7c1bf951ccbe69ee1323bf8` |
| SHA نهایی | commit همین دور روی `performance-hardening` (پلتفرم در پایان turn آن را push می‌کند؛ CI روی همان SHA اجرا می‌شود — وضعیت را از تب Checks همان PR #78 بخوانید) |
| PR | https://github.com/hajpersh-lgtm/classmanager-exam-center3/pull/78 |
| Merge / Deploy | **انجام نشد** — منتظر تصمیم انسانی روی HIGH |

فایل‌های تغییرکرده در کل شاخه نسبت به `ba0929d` (۳۱ فایل ردیابی‌شده + ۳ فایل جدید این دور):

```
Dockerfile
backend/src/app.module.ts
backend/src/config.ts
backend/src/database/data-source.ts
backend/src/database/run-migrations.ts
backend/src/main.ts
backend/src/modules/analytics/analytics.service.ts
backend/src/modules/attempts/attempts.service.ts
backend/src/modules/auth/auth.controller.ts
backend/src/modules/auth/rate-limit.ts
backend/src/modules/backup/backup-restore.service.ts
backend/src/modules/exams/assignments.controller.ts
backend/src/modules/games/game-packages.controller.ts
backend/src/modules/workspaces/workspaces.controller.ts
backend/src/test/auth-cookie-only.test.ts        (جدید)
backend/src/test/auth-m2-lockout.test.ts         (جدید، این دور)
backend/src/test/deployment-env.unit.test.ts     (جدید)
backend/src/test/game-content-csp.unit.test.ts   (جدید، این دور)
backend/src/test/helpers.ts
backend/src/test/integration.test.ts
backend/src/test/migration-gate.test.ts          (جدید در R11، بازنویسی‌شده این دور)
backend/src/test/performance-queries.test.ts     (جدید)
deploy/cpanel/agent/apply-release.mjs
deploy/cpanel/migrate.sh
deploy/nginx-main.conf                           (جدید)
deploy/nginx.conf
deploy/start.sh
docs/ENVIRONMENT-VARIABLES.md
docs/MIGRATION.md
docs/R10-REMEDIATION-LOG.md
docs/R11-PERFORMANCE-HARDENING.md
tests/ftps-release.test.js
tests/game-bridge.test.js                        (جدید، این دور)
tools/verify-deployed-state.mjs
```

تغییر رفتار API: هیچ. شکل پاسخ‌ها و مجوزهای دسترسی دست‌نخورده است؛ تغییرهای این دور در
دروازه‌ی مهاجرت، محدودسازی ورود، CSP سند بازی و نسخه‌ی Node ایمیج است.
