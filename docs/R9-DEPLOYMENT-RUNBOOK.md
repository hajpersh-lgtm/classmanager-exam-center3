# رانبوک استقرار Staging — Xdars Exam Center (R9)

این رانبوک فقط برای **Staging** است و در این مرحله هیچ استقراری اجرا نشده است. مرجع کامل
استقرار روی TNTcloud/cPanel سند [DEPLOYMENT-CPANEL.md](DEPLOYMENT-CPANEL.md) است؛ اینجا
فقط تفاوت‌ها، ترتیب اجرا و نقاطی که باید پیش از پایلوت تأیید شوند آمده است.

## ۰. ورودی‌های لازم از مالک (پیش‌نیاز قطعی)

هیچ‌کدام از این موارد در مخزن قابل استخراج نیست و بدون آن‌ها استقرار Staging شروع نمی‌شود:

| # | ورودی | چرا لازم است |
| --- | --- | --- |
| ۱ | نام میزبان Staging (مثلاً `staging.exam.xdars.ir`) یا تصمیم برای استفاده از همان دامنه با مسیر جدا | `APP_ORIGIN` باید **دقیقاً** origin واقعی باشد وگرنه API در production بوت نمی‌شود |
| ۲ | دسترسی cPanel/TNTcloud: کاربر cPanel، مسیر ریشه‌ی برنامه، فعال‌بودن Node.js 24 و LiteSpeed/Passenger | ساخت برنامه‌ی Node و تعیین startup file |
| ۳ | دسترسی superuser پستگرس برای ساخت دیتابیس و role مستقل Staging | migrationها با role کم‌دسترسی اجرا می‌شوند |
| ۴ | گواهی TLS دامنه‌ی Staging | کوکی `Secure` و HSTS بدون TLS معنا ندارند |
| ۵ | کلیدهای `NATIONAL_CODE_HMAC_KEY` و `NATIONAL_CODE_ENC_KEY` مخصوص Staging | نباید با Production مشترک باشند |
| ۶ | تصمیم درباره‌ی معماری API: تک‌مبدأ (پیش‌فرض کد) یا زیردامنه‌ی مستقل | زیردامنه یعنی برنامه‌ی دوم + گواهی دوم + **بازسازی** صفحه با `CMEC_API_ORIGIN`/`CMEC_API_BASE` |
| ۷ | تأیید انسانی برای اجرای bootstrap ادمین در Staging و نگه‌داری کلید یک‌بارمصرف | ساخت اولین ادمین پلتفرم |

## ۱. تصمیم معماری (بر اساس کد، نه حدس)

- **تک‌مبدأ (پیشنهاد):** یک برنامه‌ی Node، یک دامنه؛ صفحه و `/api/v1` روی همان origin.
  کوکی‌ها first-party و host-only می‌مانند، CSP روی `connect-src 'self'` است و
  `CMEC_API_ORIGIN`/`CMEC_API_BASE` خالی می‌مانند. این همان چیزی است که تست‌ها و
  `deploy/cpanel/server.js` پوشش می‌دهند.
- **زیردامنه‌ی مستقل API:** کد پشتیبانی می‌کند، اما سه هزینه دارد: برنامه‌ی دوم cPanel،
  گواهی دوم، و صفحه‌ای که باید با `CMEC_API_BASE` **بازسازی** شود (این مقدار در زمان build
  داخل صفحه پخته می‌شود و `deploy/start.sh` مقدار متفاوت را رد می‌کند).
  `APP_ORIGIN` در هر دو حالت **origin صفحه** است، نه API.

اگر مالک زیردامنه‌ی مستقل می‌خواهد، این تصمیم باید **قبل از build** گرفته شود.

## ۲. پیش‌پرواز روی مخزن (قابل اجرا در هر محیط)

```sh
sha256sum -c docs/RELEASE-3.0.0-SHA256SUMS   # هر دو آرتیفکت باید OK باشند
node --test tests/*.test.js                  # رابط و ابزار build
cd backend && npm ci && npm run build
DATABASE_URL_TEST=postgres://…/cmec_test node --test --test-concurrency=1 dist/test/*.test.js
```

روی این شاخه، نتیجه‌ی واقعی این دستورها در `docs/R9-STAGING-READINESS.md` ثبت شده است.

- سوئیت بک‌اند برای هر تست یک دیتابیس موقت می‌سازد و در پایان با
  `DROP DATABASE … WITH (FORCE)` پاک می‌کند. پس `DATABASE_URL_TEST` باید به یک پستگرس
  **موقت و اختصاصی** اشاره کند، نه به نمونه‌ی Staging و نه به نمونه‌ای که خود برنامه روی آن
  اجرا می‌شود؛ در غیر این صورت لاگ همان سرور با `FATAL: terminating connection due to
  administrator command` (نتیجه‌ی `DROP … WITH (FORCE)`) و خطاهای عمدی مسیرهای منفی
  (`not-a-uuid`، نقض قید یکتایی) پر می‌شود. این خطاها رفتار برنامه نیستند و ترجمه‌ی آن‌ها
  در `backend/src/common/errors.ts` پوشش داده شده است.

## ۳. دیتابیس و role مستقل Staging

با superuser پستگرس (فقط یک‌بار، روی دیتابیس **Staging**):

```sql
CREATE DATABASE xdars_staging ENCODING 'UTF8' TEMPLATE template0;
CREATE ROLE xdars_staging_app LOGIN PASSWORD '<STRONG_PASSWORD>';

\connect xdars_staging
GRANT CONNECT ON DATABASE xdars_staging TO xdars_staging_app;
GRANT USAGE, CREATE ON SCHEMA public TO xdars_staging_app;
ALTER DATABASE xdars_staging OWNER TO xdars_staging_app;
```

- نام‌ها نمونه‌اند؛ نام نهایی باید در همان گام با مالک تأیید شود.
- **هیچ‌گاه** `xdars_exam` (Production) به‌عنوان مقصد Staging استفاده نشود.
- اگر `pg_trgm` در دسترس نبود، migration آن را نادیده می‌گیرد و کار متوقف نمی‌شود؛ برای
  فعال‌کردن ایندکس تری‌گرام، superuser باید افزونه را نصب کند (نه role برنامه).

## ۴. ساخت برنامه‌ی Node در cPanel

| فیلد | مقدار |
| --- | --- |
| Node.js version | **۲۴** (build.sh زیر ۲۲ را رد می‌کند) |
| Application mode | Production |
| Application root | مسیر مستقل Staging (نه `public_html`) |
| Application URL | دامنه‌ی Staging، بدون زیرمسیر |
| Application startup file | `deploy/cpanel/server.js` (یا `app.js` با یک خط `require`) |

`public_html` باید خالی بماند جز `.htaccess`ی که cPanel می‌نویسد؛ سرو کردن فایل‌های استاتیک
در docroot و API زیر `/api` **رد شده است**.

## ۵. Build

```sh
<APP_ROOT>/deploy/cpanel/build.sh
```

اسکریپت: `npm ci --include=dev` در ریشه → `tools/build-frontend.mjs` → حذف `node_modules`
ریشه → `npm ci` و `npm run build` در `backend` → `npm prune --omit=dev` → بررسی درخت زمان
اجرا. `npm ci` را با `npm install` جایگزین نکنید.

## ۶. متغیرهای محیطی

فهرست کامل و تفکیک Staging/Production در [R9-ENVIRONMENT-MATRIX.md](R9-ENVIRONMENT-MATRIX.md).
حداقل الزامی برای Staging:

```text
NODE_ENV=production
DATABASE_URL=postgresql://USER:PASS@/xdars_staging?host=%2Fvar%2Frun%2Fpostgresql&port=5432
APP_ORIGIN=https://<staging-host>
CMEC_STATIC_ROOT=<APP_ROOT>/public
CMEC_REPO_ROOT=<APP_ROOT>
NATIONAL_CODE_HMAC_KEY=<32+ chars, staging only>
NATIONAL_CODE_ENC_KEY=<32+ chars, different, staging only>
TRUST_PROXY=1
CMEC_API_ORIGIN=            # خالی در تک‌مبدأ
CMEC_API_BASE=              # خالی در تک‌مبدأ
AI_PROVIDER=                # خالی — AI خاموش می‌ماند
AI_MODEL=
AI_API_KEY=
```

`SUPER_ADMIN_BOOTSTRAP_SECRET` فقط در پنجره‌ی §۷ ست می‌شود.

### ۶.۱ چرا `NODE_ENV=production` در Staging اجباری است

Staging همان کد Production است و باید همان وضعیت امنیتی را هم اجرا کند. هر مقدار جز
`production` یعنی «رفتار توسعه»:

- **کوکی نشست:** فقط با `production` کوکی‌ها `Secure` می‌شوند؛ در غیر این صورت همان کوکی روی
  HTTP هم فرستاده می‌شود و آزمون TLS بی‌معنا می‌شود.
- **گارد Origin:** در `production` هر درخواست تغییردهنده با Origin بیگانه یا غایب (در حضور
  کوکی نشست) با ۴۰۳ رد می‌شود؛ در حالت توسعه این گارد خاموش است.
- **CORS:** تنها `APP_ORIGIN` پذیرفته می‌شود؛ wildcard رد می‌شود و `credentials` فقط با
  allowlist صریح روشن است. اگر `APP_ORIGIN` دامنه‌ی Staging نباشد، صفحه‌ی Staging به API خودش
  دسترسی ندارد.
- **TLS/HSTS:** HSTS فقط روی TLS ارسال می‌شود و پشت LiteSpeed به `TRUST_PROXY=1` وابسته است؛
  بدون گواهی معتبر، Secure cookie و HSTS عملاً آزموده نمی‌شوند.
- **کلید کد ملی:** در `production` نبودِ `NATIONAL_CODE_HMAC_KEY`/`NATIONAL_CODE_ENC_KEY`
  بوت را متوقف می‌کند؛ همین است که تفکیک کلیدها را اجباری می‌کند.

**تست‌ها هرگز روی Staging یا Production اجرا نمی‌شوند.** سوئیت بک‌اند برای هر تست دیتابیس
موقت می‌سازد و با `DROP DATABASE … WITH (FORCE)` حذف می‌کند؛ `DATABASE_URL_TEST` باید به یک
پستگرس موقت و مستقل اشاره کند (§۲).

## ۷. Migration و bootstrap (یک‌بار برای هر محیط)

```sh
<APP_ROOT>/deploy/cpanel/migrate.sh --yes     # فقط پس از backup
```

سپس bootstrap ادمین اول (کلید یک‌بارمصرف):

```sh
curl -X POST https://<staging-host>/api/v1/admin/bootstrap \
  -H 'content-type: application/json' \
  -H "x-super-admin-bootstrap-secret: $BOOTSTRAP" \
  -d '{"email":"<owner-email>","password":"<temporary-strong-password>"}'
```

- پاسخ موفق: حساب ادمین با `must_change_password = true`.
- فراخوانی دوم: `409`. کلید غلط: `403`. ده تلاش در ۱۵ دقیقه: `429`.
- **بلافاصله پس از موفقیت**، `SUPER_ADMIN_BOOTSTRAP_SECRET` را حذف و برنامه را restart کنید؛
  در غیر این صورت یک اندپوینت عمومی نوشتن باز می‌ماند.

## ۸. تأیید پس از استقرار

```sh
curl -fsS https://<staging-host>/api/v1/health            # {"status":"ok",...}
curl -fsS https://<staging-host>/api/v1/health/ready      # آمادگی دیتابیس
curl -fsS -o /dev/null -w '%{http_code}\n' https://<staging-host>/   # 200 و صفحه‌ی فارسی RTL
curl -sI https://<staging-host>/ | grep -iE 'content-security-policy|strict-transport|x-frame|content-type-options'
curl -sI https://<staging-host>/api/v1/health | grep -i cache-control   # no-store
```

موارد قابل قبول: صفحه با `dir="rtl"`، CSP با `connect-src 'self'`، HSTS روی HTTPS،
`Cache-Control: no-store` روی API، و نبود خطای `TRUST_PROXY is not 1` در لاگ.

## ۹. دود-تست پایلوت (روی Staging)

1. ثبت‌نام معلم → وضعیت «در انتظار تأیید» → تأیید توسط ادمین → ورود.
2. ساخت کلاس، افزودن دانش‌آموز با کد ملی و گذرواژه، ورود دانش‌آموز با همان کد ملی.
3. ساخت آزمون، انتشار، تخصیص به کلاس، اجرای آزمون، ارسال، مشاهده‌ی نتیجه.
4. تلاش برای دیدن داده‌ی معلم دیگر (باید ۴۰۳/۴۰۴ باشد).
5. ساخت پشتیبان و بررسی `verify`؛ سپس تمرین بازیابی روی همان Staging.

## ۱۰. بازگشت (Rollback)

| وضعیت | اقدام |
| --- | --- |
| انتشار ناموفق نسخه | آرشیو نسخه‌ی قبلی که agent نگه داشته است + `tmp/restart.txt` |
| migration ناموفق | migration در تراکنش خودش برگشته و ثبت نشده؛ run متوقف می‌شود. migration را ویرایش نکنید؛ نسخه‌ی اصلاح‌شده اضافه کنید |
| داده‌ی خراب | `pg_dump` پیش از انتشار؛ بازیابی با `pg_restore` یا مسیر رسمی backup/restore |
| ادمین از دست رفته | هیچ مسیر promote در کد نیست؛ فقط SQL دستی با تأیید مالک |

`migration:revert` روی هر محیط واقعی **ممنوع** است؛ `down()`ها داده را حذف می‌کنند.

## ۱۱. تفاوت Staging و Production

| موضوع | Staging | Production |
| --- | --- | --- |
| دامنه | دامنه‌ی Staging | `exam.xdars.ir` |
| دیتابیس | `xdars_staging` مستقل | `xdars_exam` مستقل |
| کلیدهای کد ملی | مستقل | مستقل (هرگز مشترک) |
| پشتیبان | `BACKUP_DIR` مستقل | `BACKUP_DIR` مستقل |
| `BACKUP_SCHEDULER` | `0` اگر بیش از یک نمونه | روشن |
| داده | کاملاً ساختگی و قابل پاک‌سازی | داده‌ی واقعی معلمان |
| AI | خاموش | خاموش |
| انتشار | دستی/آزمایشی | فقط از مسیر تأییدشده‌ی انتشار |
| agent انتشار | همان ابزار، با `CMEC_HEALTH_BASE_URL=<staging>/api/v1` | `CMEC_HEALTH_BASE_URL=https://exam.xdars.ir/api/v1` — اجباری، بدون پیش‌فرض در 2.0.0 |

> **هشدار تفکیک:** `deploy/cpanel/agent/apply-release.mjs` نسخه‌ی 1.x وقتی
> `CMEC_HEALTH_BASE_URL` ست نباشد، سلامت انتشار را از **Production** می‌پرسد (`probeHealth` با
> شرط تطابق commit)؛ نسخه‌ی 2.0.0 این پیش‌فرض را حذف کرده و بدون این متغیر هر انتشار واقعی را با
> کد خروج `2` رد می‌کند. در هر دو حالت روی Staging این متغیر باید صریحاً به دامنه‌ی Staging اشاره
> کند. این متغیر را با `CMEC_APP_ROOT`/`CMEC_STAGING_ROOT`/`CMEC_AGENT_ROOT` همان محیط هم‌راستا
> کنید.

## ۱۲. آنچه در این مرحله انجام نشده است

- هیچ استقرار، DNS، گواهی یا انتشار عمومی انجام نشده است.
- هیچ دیتابیس واقعی پاک، بازنشانی یا بازسازی نشده است.
- هیچ ادمین واقعی ساخته نشده است.
