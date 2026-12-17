# نتایج تست امنیتی — R10

| | |
| --- | --- |
| شاخه | `security-r10-hardening` |
| SHA مبنا | `87c9972079fa55dc6abf46c7ed1aec3bbce1d104` |
| SHA اجرای محلی تست‌ها (کد) | `c808e83` — آخرین commit کد؛ `bdf6852` و `d0d3b1a` فقط مستندات‌اند |
| SHA نهایی / CI | `d0d3b1a3f7ee539a9b2c5a262fad69abff6f073a` |
| تاریخ اجرا | 2026-12-12 |
| نوع | اجرای کامل مجموعه‌ی موجود + تست‌های Regression جدید |

همه‌ی اجراها روی دیتابیس اختصاصی تست (`*_test`) و سرویس‌های همین پروژه انجام شد. هیچ تستی
روی Staging یا Production، هیچ Deploy و هیچ تست بار اجرا نشد.

## ۱. خلاصه

| مجموعه | محیط | نتیجه |
| --- | --- | --- |
| تست‌های فرانت‌اند و ابزار | Node.js 22 (کانتینر `web`)، اجرای محلی روی درخت نهایی | **۶۵۰ از ۶۵۰ pass، ۰ fail، ۰ skip** |
| تست‌های بک‌اند | **PostgreSQL 16** (`postgres:16-alpine`، نمونه‌ی موقت مجزا)، کد `c808e83` | **۶۱۶ از ۶۱۶ pass، ۰ fail، ۰ skip** |
| تست‌های بک‌اند | **PostgreSQL 18** (CI روی `d0d3b1a`، `postgres:18-alpine`) | **SUCCESS** (همان مجموعه) |
| Build با Node.js 24 | `node:24-bookworm-slim` (v24.24.0) | **موفق** — ۲۸۸۲KB، ۸۷ ماژول؛ ZIP با ۵۲۶ فایل |
| Dependency Audit | `npm audit --omit=dev --audit-level=high` | **خروج ۰** (هیچ High/Critical)؛ ۵ مورد Moderate (زنجیره‌ی غیرمستقیم، §۶) |
| Secret Scan | `rg` روی مخزن (کلید خصوصی، توکن ابری، فایل env واقعی) | **پاک** (§۷) |
| Release Risk Classifier | `tools/classify-risk.mjs --diff-file` | **HIGH** — مورد انتظار برای PR امنیتی (§۸) |

شمارش تست بک‌اند از ۶۰۵ به ۶۱۶ رسید: یک فایل تست جدید
(`backend/src/test/auth-r10-hardening.test.ts`) با سه subtest که در شمارش TAP چهار مورد
می‌شود (خود تست والد + سه فرزند)، و یک فایل جدید دیگر
(`backend/src/test/student-login-contract.test.ts`) با شش subtest که هفت مورد TAP است.
هیچ تستی حذف یا Skip نشد.

## ۲. تست‌های فرانت‌اند و ابزار

```sh
node --test tests/*.test.js      # داخل کانتینر web، Node 22 — روی درخت نهایی HEAD (d0d3b1a)
# tests 650 | pass 650 | fail 0 | skipped 0
```

شامل سه تست دروازه‌ی انتشار (`tests/ftps-release.test.js`) که به `git` نیاز دارند؛ ایمیج پایه
`node:22-bookworm-slim` فاقد `git` است، بنابراین در سندباکس با `apt-get install git` تأمین شد.
بدون آن سه تست محیطی fail می‌دهند و هیچ ارتباطی با تغییرات R10 ندارند (در CI که `git` دارد
سبز هستند). این تنها «تنظیم محیط» بود، نه تغییر تست.

## ۳. تست‌های بک‌اند

```sh
# ---- اجرای محلی (این شاخه) ----
# کدِ اجراشده: c808e83، آخرین commit کد. دو commit بعدی (bdf6852 و d0d3b1a) فقط docs هستند؛
# diff مسیرهای backend/، src/، tests/، tools/، deploy/، Dockerfile، build.mjs و package.json
# بین c808e83 و d0d3b1a خالی است، پس این اجرا برای HEAD نهایی هم معتبر است.
# PostgreSQL 16 روی یک نمونه‌ی موقت و جداگانه‌ی postgres:16-alpine در همان شبکه‌ی Compose،
# نه سرویس دیتابیس اپ (`postgres`)؛ پس از اجرا حذف شد.
DATABASE_URL_TEST=postgres://…@test-db:5432/xdars_test node --test --test-concurrency=1 dist/test/*.test.js
# tests 616 | pass 616 | fail 0 | skipped 0 | duration_ms 286708

# ---- CI روی HEAD نهایی (d0d3b1a) — پنج بررسی فنی ----
# Frontend tests                                  → SUCCESS
# cPanel build (Node.js 24)                       → SUCCESS
# Backend tests (PostgreSQL 16, Node.js 24)       → SUCCESS
# Backend tests (PostgreSQL 18, Node.js 24)       → SUCCESS
# Docker image and persistent-volume configuration → SUCCESS
# Classify release risk from the diff             → FAILURE (HIGH — تصمیم انسانی، §۸)
```

این دو منبع را با هم اشتباه نگیرید: عدد **۶۱۶** فقط از اجرای محلی روی کد `c808e83` می‌آید؛
CI همان مجموعه را روی `d0d3b1a` اجرا و تأیید می‌کند ولی تعداد تست‌ها را در این سند گزارش
نمی‌کند. عدد **۶۵۰** فرانت‌اند از اجرای محلی روی درخت نهایی `d0d3b1a` است.

بخشی از فایل‌های تست دیتابیس یکتای خودشان را می‌سازند (`cmec_*_<pid>_<rand>_test`) و در پایان
`DROP DATABASE … WITH (FORCE)` می‌کنند؛ بقیه با `prepareDatabase` شِمای `public` همان دیتابیس
`*_test` را از نو می‌سازند. `prepareDatabase` اگر نام دیتابیس به `_test` ختم نشود از اجرا
امتناع می‌کند. بنابراین هیچ دیتابیس واقعی در معرض پاک شدن نبود.

سوئیت عمداً روی یک نمونه‌ی موقت مجزا اجرا می‌شود: `DROP DATABASE … WITH (FORCE)` و ریست شِما
اتصال‌های باز را خاتمه می‌دهد و اگر روی سرویس دیتابیس اپ اجرا شود، لاگ آن سرویس پر از
`FATAL: terminating connection due to administrator command` و checkpointهای اجباری می‌شود
(بدون هیچ خطای واقعی اپ). در اجرای نهایی، لاگ سرویس `postgres` اپ در تمام مدت سوئیت هیچ
خطایی نداشت.

## ۴. تست‌های Regression جدید

### ۴.۱ `backend/src/test/auth-r10-hardening.test.ts`

| subtest | چه چیزی را اثبات می‌کند | یافته |
| --- | --- | --- |
| an unknown national code costs one password verification | کد ملی ثبت‌نشده و رمز نادرست پاسخ **یکسان** می‌دهند و هر دو ≥۲۰ms طول می‌کشند (یعنی scrypt اجرا شده) | R10-H3 |
| one address cannot exceed its failure budget by rotating the identifier | ۱۰۰ تلاش با ایمیل تازه همه ۴۰۱؛ تلاش ۱۰۱ با ایمیل تازه‌ی دیگر ۴۲۹ `RATE_LIMITED` | R10-H2 |
| a successful sign-in is never charged against the address budget | پس از ورود موفق هیچ ردیف `failed:%` وجود ندارد | R10-H2 |

### ۴.۲ `tests/ftps-release.test.js`

| تست | چه چیزی را اثبات می‌کند | یافته |
| --- | --- | --- |
| a release is refused when the target health URL is not stated | بدون `CMEC_HEALTH_BASE_URL`: خروج ۲، پیام روی stderr، ریشه‌ی اپلیکیشن دست‌نخورده، بدون `report.json`؛ و `--dry-run` بدون URL همچنان کار می‌کند | R10-H1 |

### ۴.۳ `tests/html5-package.test.js`

| تست | چه چیزی را اثبات می‌کند | یافته |
| --- | --- | --- |
| a package with two entries of the same name is refused | check جدید `duplicate_entries` = failed و `readFiles` برای یک مسیر فقط یک ردیف می‌دهد | R10-L1 |

### ۴.۴ `backend/src/test/student-login-contract.test.ts`

کل این فایل با `STUDENT_LEGACY_LOGIN=1` اجرا می‌شود تا ثابت کند این متغیر دیگر هیچ کاری
نمی‌کند؛ همه‌ی بررسی‌ها روی HTTP واقعی و دیتابیس تست است.

| subtest | چه چیزی را اثبات می‌کند | یافته |
| --- | --- | --- |
| the retired setting exists nowhere in the configuration | `config.studentLegacyLogin` حتی با `STUDENT_LEGACY_LOGIN=1` وجود ندارد | R10-F1 |
| a username and the correct password never issue a session | نام کاربری + رمز صحیح → ۴۰۱ بدون توکن و بدون کوکی نشست | R10-F1 |
| workspace + code + PIN never issue a session | «فضای کاری + کد + PIN» → ۴۰۱ | R10-F1 |
| a national code and the correct password sign the student in | کد ملی + رمز صحیح → ۲۰۱ (قرارداد تنها مسیر ورود سالم می‌ماند) | R10-F1 |
| every retired shape stays refused while the old setting is set | بدنه‌ی رد شدن دقیقاً برابر بدنه‌ی «کد ملی نادرست» است | R10-F1 |
| no other route turns a username into a student session | هیچ مسیر دیگری نام کاربری را به نشست دانش‌آموز تبدیل نمی‌کند | R10-F1 |

### ۴.۵ تست‌های موجودی که به‌روزرسانی شدند

`backend/src/test/integration.test.ts` (موارد ۱۰۵، ۱۰۶، ۱۰۷، ۱۰۹) تعداد ردیف‌های
`auth_rate_limits` را می‌شمردند. با اضافه‌شدن سطل مشروع `failed:<ip>`، شمارش به «سطل‌های هویتی»
محدود شد (`WHERE key NOT LIKE 'failed:%'`) و **دو assert جدید** برای سطل جدید اضافه شد:

- سطل `failed:` وجود دارد، کلیدش فقط آدرس است و نه کد ملی خام و نه HMAC آن را در خود ندارد.
- درخواستی که پیش از بررسی گذرواژه با ۴۲۹ رد شده، سطل را شارژ نمی‌کند.

هیچ ادعای امنیتی قبلی حذف نشد؛ پوشش افزایش یافت.

## ۵. Build و آرتیفکت

```sh
docker run --rm -v /app:/workspace -w /workspace node:24-bookworm-slim \
  sh -ec 'node build.mjs && node tools/package-release.mjs'
# Built dist/Xdars_v3.0.0.html (2882 KB, 87 modules)
# Packaged dist/xdars-3.0.0.zip (526 files, standalone build: Xdars_v3.0.0.html)
```

صحت محتوای ZIP با درخت سورس بررسی شد (چهار فایل نمونه، از جمله `backend/src/config.ts` و
`src/core/html5-package.js`): **MATCH**. سپس `docs/RELEASE-3.0.0-SHA256SUMS` به‌روزرسانی شد و
`tests/release-hashes.test.js` سبز است.

## ۶. Dependency Audit

```
npm audit --omit=dev --audit-level=high   →  exit 0
5 moderate severity vulnerabilities
```

| بسته | نوع | آسیب‌پذیری | دسترسی‌پذیری در این اپ |
| --- | --- | --- | --- |
| `file-type` (غیرمستقیم از `@nestjs/common`) | Moderate | حلقه‌ی بی‌پایان در پارسر ASF؛ بمب فشرده‌سازی ZIP | **بدون مسیر اجرا**: اپ هیچ‌جا `FileTypeValidator` یا `file-type` را import نمی‌کند؛ اعتبارسنجی نوع فایل بازی با بررسی امضای بایت خودش انجام می‌شود |
| `@nestjs/core` / `platform-express` / `typeorm` | Moderate | GHSA-36xv-jgw5-4q75 (نوترال‌سازی ناقص عناصر خاص در خروجی) | وصله فقط با ارتقای **major** به NestJS 12 موجود است |

دلیل رفع‌نشدن: قاعده‌ی «ارتقای گسترده و غیرضروری ممنوع». ارتقای major چارچوب در یک PR امنیتی
بدون تست مهاجرت ریسک بیشتری از خود یافته دارد. پیشنهاد: R11 به‌عنوان یک کار مستقل با ماتریس
تست کامل. هیچ‌کدام از این‌ها High یا Critical نیستند و CI (`--audit-level=high`) سبز است.

> **به‌روزرسانی 3.0.1:** با افزودن `overrides.file-type: ^21.3.4` در `backend/package.json`
> و بازسازی lock، ردیف `file-type` و ردیف `@nestjs/common` از گزارش حذف شدند؛
> `npm audit --omit=dev` اکنون **۳ مورد Moderate** (همان زنجیره‌ی `@nestjs/core`) گزارش
> می‌کند. خروجی خام قبل/بعد در `docs/SECURITY-3.0.1-AUDIT.txt` و تحلیل دسترسی‌پذیری در
> `docs/SECURITY-3.0.1.md` §۳ آمده است. این سند سابقه‌ی R10 است و اعداد بالای آن
> وضعیت همان دور را ثبت می‌کند.

## ۷. Secret Scan

- الگوی کلید خصوصی (`BEGIN … PRIVATE KEY`): **هیچ موردی**.
- توکن ابری/گیت‌هاب (`AKIA…`، `ghp_…`، `AIza…`): **هیچ موردی**.
- فایل env واقعی در Git: فقط `.env.production.example` و `.env.staging.example` با مقدار
  placeholder. هیچ `.env` واقعی tracked نیست.
- آرتیفکت‌های `dist/` از نو ساخته شدند؛ کلید خصوصی، `.env` با مقدار، یا `node_modules` در
  آن‌ها نیست (خود `package-release.mjs` این را رد می‌کند).

هیچ مقدار Secret در این گزارش یا در لاگ‌ها نوشته نشده است.

## ۸. Release Risk Classifier

```
Release risk: HIGH
Files: 41 (15 low, 26 high)
Reasons: unknown-path, backend, auth, deploy, binary, exam-engine
```

این خروجی **مورد انتظار و درست** است: یک PR امنیتی که احراز هویت، محدودیت نرخ و ابزار انتشار
را تغییر می‌دهد ذاتاً پرخطر طبقه‌بندی می‌شود. Gate در CI یعنی «نیازمند بازبینی انسانی»، نه
«شکست». بخشی از HIGH از قاعده‌ی Default-Deny روی مسیرهایی می‌آید که در allowlist نیستند
(`dist/*`، `docs/RELEASE-3.0.0-SHA256SUMS`، `tests/*`) — همان نکته‌ای که در R9 هم ثبت شده بود.

## ۹. آنچه اجرا نشد و چرا

| مورد | دلیل |
| --- | --- |
| `docker build -t xdars:ci .` (ایمیج Production) | در CI اجرا می‌شود؛ ساخت ایمیج کامل در سندباکس زمان‌بر است و تغییری در Dockerfile نداشتیم |
| DAST / اسکن فعال / تست نفوذ شبکه‌ای | خارج از دامنه‌ی R10؛ R12 |
| تست بار و DoS | صریحاً ممنوع در این مرحله (R12) |
| بررسی زنده‌ی هاست cPanel (cron، TLS، `.env` واقعی) | هاست در دسترس نیست؛ فقط کد و مستندات بررسی شد |
| سطوح نیازمند ورود در پیش‌نمایش | مرورگر پیش‌نمایش بدون نشست معلم/ادمین است؛ فقط صفحه‌ی ورود بارگذاری و تأیید شد |

## ۱۰. وضعیت هر تغییر از نظر تأیید

| تغییر | وضعیت |
| --- | --- |
| محدودیت نرخ ورود (R10-H2) | **تأییدشده** با تست Regression روی HTTP واقعی |
| یکسان‌سازی زمان ورود دانش‌آموز (R10-H3) | **تأییدشده** با تست Regression + مقایسه‌ی زمان |
| حذف مسیرهای بازنشسته‌ی ورود دانش‌آموز (R10-F1) | **تأییدشده** با تست Regression روی HTTP واقعی (۶ زیرتست، اجرا با `STUDENT_LEGACY_LOGIN=1`) |
| توقف انتشار بدون URL مقصد (R10-H1) | **تأییدشده** با اجرای واقعی agent به‌صورت subprocess |
| رد بسته‌ی ZIP با نام تکراری (R10-L1) | **تأییدشده** در سطح ماژول مشترک (همان ماژولی که UI بار می‌کند)؛ جریان آپلود در مرورگر با حساب معلم اجرا نشد |
| `deny` فایل‌های نقطه‌دار در nginx (R10-L2) | **تأیید نشده در اجرا**: کانتینر `web` سندباکس از `tools/dev-server.mjs` استفاده می‌کند، نه nginx. تغییر فقط نحو استاندارد nginx است و در استقرار واقعی اثر دارد |
| هشدار `NODE_ENV` (R10-M1) | **تأییدشده** که بوت را نمی‌شکند (اپ در حالت development بالا آمد و `/health` سالم است) |
| بازسازی آرتیفکت‌ها | **تأییدشده** با `tests/release-hashes.test.js` و مقایسه‌ی محتوای ZIP با سورس |
| صفحه‌ی ورود / بوت اپ | **تأییدشده**: `GET /health` → `{"status":"ok","version":"3.0.0"}`، `GET /` → ۲۰۰، و رندر صفحه‌ی ورود در پیش‌نمایش |

## ۱۱. تصمیم پیشنهادی

- هیچ یافته‌ی **Critical** یا **High** حل‌نشده وجود ندارد؛ هر سه یافته‌ی High و R10-F1 (Medium)
  رفع و با تست Regression پوشش داده شده‌اند.
- همه‌ی تست‌های قبلی بدون تضعیف سبز هستند: ۶۵۰ فرانت‌اند و ۶۱۶ بک‌اند در اجرای محلی؛ و در CI
  روی `d0d3b1a` هر پنج بررسی فنی (Frontend، cPanel build، Backend روی PostgreSQL 16 و 18،
  Docker image و persistent-volume) SUCCESS است. تنها بررسی قرمز، Risk Classifier با HIGH است
  که طبق طراحی نیازمند تصمیم انسانی است، نه شکست تست.
- هیچ Secret واقعی وارد Git نشده است.
- ریسک‌های باز حذف نشده‌اند و همه با وضعیت و اقدام لازم باقی می‌مانند
  (`docs/R10-REMEDIATION-LOG.md`): **M1** کاهش‌یافته ولی باز (fail-closed کردن `NODE_ENV`
  نیازمند تصمیم مالک محصول)، **M2** پذیرفته‌شده (جایگزینی قفل حساب‌محور با تأخیر نمایی یا
  شمارش آدرس‌های متمایز)، **M3** پذیرفته‌شده (حذف توکن از بدنه در R11 با پرچم صریح و مهاجرت
  کلاینت)، **L3** باز (متغیر اجباری هویت محیطی برای agent انتشار)، **L4** باز (دروازه‌ی تأیید
  برای `npm run migrate`)، **L5** باز (کاربر غیر root در ایمیج Production)، **L6** باز (ساخت
  مبدأ CSP بازی از `APP_ORIGIN`). به‌علاوه R10-I1 تا R10-I4 به‌عنوان Info مستند شده‌اند.

**پیشنهاد: آماده‌ی تصمیم انسانی برای Merge** — با این شرط که Gate پرخطر CI به‌صورت آگاهانه و
توسط بازبین انسانی تأیید شود، و سه مورد زیر پیش از انتشار بعدی بررسی شوند:
R10-M1 (اجباری‌کردن `NODE_ENV`)، R10-M3 (حذف توکن از بدنه‌ی پاسخ)، و R10-L3 (هویت محیطی
اجباری برای agent انتشار).
