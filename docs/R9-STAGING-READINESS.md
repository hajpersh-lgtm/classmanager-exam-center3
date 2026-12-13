# آمادگی Staging و پایلوت معلمان — R9

| | |
| --- | --- |
| مخزن | `hajpersh-lgtm/classmanager-exam-center3` |
| SHA مبنا (`main`) | `afaeb8978b86800200ff39a9c9857b796b2cb5a1` (Squash Merge PR #75) |
| شاخه | `release-r9-pilot` |
| نسخه | Xdars 3.0.0 |
| نوع این مرحله | آماده‌سازی و اعتبارسنجی — **نه انتشار** |

## خلاصه‌ی اجرایی

کد روی PostgreSQL 16 به‌صورت کامل تست شد و سبز است؛ آرتیفکت مستقل با سورس `main` بایت‌به‌بایت
یکسان است؛ سرویس‌های زنده پاسخ سالم و پیکربندی امنیتی مورد انتظار را می‌دهند. آنچه مانع
«شروع پایلوت» است، کد نیست: **دسترسی هاست، دامنه، گواهی TLS و تصمیم‌های مالک** است که در §۵
فهرست شده‌اند.

- هیچ Merge، Deploy، تغییر DNS یا انتشار عمومی انجام نشده است.
- هیچ دیتابیس واقعی پاک یا بازسازی نشده است.
- AI/Groq و هیچ سرویس پولی فعال نشده است.
- به ClassManager و PR #67 دست زده نشده است.

## ۱. چه مواردی واقعاً اجرا و تأیید شدند

### ۱.۱ تست‌های خودکار

| مجموعه | فرمان | محیط | نتیجه |
| --- | --- | --- | --- |
| رابط و ابزار build | `node --test tests/*.test.js` | Node 22 (کانتینر) + git | **۶۴۸ از ۶۴۸ pass، ۰ fail** |
| بک‌اند | `node --test --test-concurrency=1 dist/test/*.test.js` | PostgreSQL **16.16**، دیتابیس اختصاصی `cmec_test` | **۶۰۵ از ۶۰۵ pass، ۰ fail**، خروج با کد ۰ |

هیچ تستی حذف، Skip یا تضعیف نشد. دیتابیس تست پس از اجرا حذف شد و نقش موقتی در کلاستر
باقی نمانده است (فقط role برنامه: `xdars`).

> اجرای مجدد این بررسی روی یک کانتینر پستگرس **۱۶٫۱۶ موقت و جدا از نمونه‌ی برنامه** انجام شد
> (۶۰۵ از ۶۰۵ pass)؛ لاگ نمونه‌ی برنامه آلوده نشد. PostgreSQL 18 اینجا اجرا نشد، اما جاب CI
> «Backend tests (PostgreSQL 18, Node.js 24)» روی همین SHA سبز است. پایلوت روی PG16 است.

### ۱.۲ آرتیفکت نسخه مستقل ۳٫۰٫۰

| بررسی | نتیجه |
| --- | --- |
| `sha256sum -c docs/RELEASE-3.0.0-SHA256SUMS` | هر دو فایل **OK** |
| HTML داخل ZIP با `dist/Xdars_v3.0.0.html` | **بایت‌به‌بایت یکسان** (۲٬۹۵۰٬۴۸۵ بایت، ۵۱۷ ورودی ZIP، همه CRC معتبر) |
| بازسازی از سورس (`node build.mjs`) | **بایت‌به‌بایت یکسان** با آرتیفکت committed (۸۷ ماژول inline) |
| cross-check نسخه | `package.json` = `src/core/version.js` = 3.0.0 |
| اسکن Secret در آرتیفکت | صفر مورد برای نام کلیدها، `GROQ_API_KEY`، `gsk_`، `Bearer`، `postgres://`؛ دو تطبیق `sk-` هر دو CSS (`mask-image`) |

### ۱.۳ سرویس‌های زنده (همین شاخه)

| بررسی | نتیجه |
| --- | --- |
| `GET /api/v1/health` | `{"status":"ok","application":"Xdars API","version":"3.0.0"}` |
| `GET /api/v1/health/ready` | `{"status":"ok"}` |
| CSP صفحه | `default-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; connect-src 'self'` |
| هدرهای API | `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`، `Cache-Control: no-store`، `X-Content-Type-Options: nosniff` |
| CORS با origin بیگانه | هیچ `Access-Control-Allow-Origin` برنمی‌گردد (مرورگر مسدود می‌کند) |
| CORS با origin مجاز | `Access-Control-Allow-Origin` دقیقاً همان origin + `Allow-Credentials` |
| RTL و فارسی | `dir="rtl"`، `lang="fa"` در همه‌ی عرض‌ها |
| سرریز افقی | موبایل ۳۷۵ / تبلت ۷۶۸ / دسکتاپ ۱۲۸۰: `scrollWidth == clientWidth` (صفر پیکسل سرریز) |
| خطای کنسول در صفحه ورود | صفر |

### ۱.۴ ممیزی migration و bootstrap (اجرا + کد)

- **۳۵ migration** در یک رجیستری واحد (`backend/src/database/migrations/index.ts`) که هم
  runner و هم اپ از آن می‌خوانند؛ ترتیب قابل واگرایی نیست.
- هر migration در **تراکنش خودش** اجرا می‌شود؛ خطا آن را برمی‌گرداند و ثبت نمی‌کند.
- `migrationsRun: false` در کد سخت‌کد شده است؛ اپ **هرگز** در بوت migrate نمی‌کند. مسیر رسمی:
  `deploy/cpanel/migrate.sh --yes` یا `npm run migrate`.
- در هیچ `up()` دستور `DROP TABLE`/`DROP COLUMN` نیست؛ همه در `down()` هستند (اجرای revert روی
  محیط واقعی ممنوع).
- bootstrap: بدون کلید یا با کلید غلط `403`، بار دوم `409` (قفل advisory + شمارش + ایندکس یکتای
  `users_single_platform_admin_uq`)، مقایسه‌ی ثابت‌زمان، محدودیت ۱۰ تلاش/۱۵ دقیقه به‌ازای IP،
  و حذف کلید مسیر را کامل می‌بندد — هر سه در تست‌های `integration` پوشش دارند.

## ۲. چه مواردی فقط بررسی کد شدند

این موارد اجرا نشدند و **تأییدشده اعلام نمی‌شوند**:

- رفتار واقعی cPanel/Passenger/LiteSpeed، انتخاب startup file و بازنویسی `tmp/restart.txt`.
- اتصال پستگرس روی Unix socket هاست TNTcloud و نسخه‌ی واقعی سرور دیتابیس.
- build با Node 24 روی هاست (`build.sh` زیر ۲۲ را رد می‌کند؛ Node 24 در CI تست شده، اما روی هاست نه).
- HSTS روی TLS واقعی و گواهی دامنه.
- تمرین بازیابی پشتیبان (backup → verify → restore) روی Staging.
- خاموش‌بودن AI در زمان اجرا: فقط از روی کد (خالی‌بودن `AI_*` ⇒ `AI_NOT_CONFIGURED`)؛ پرچم‌های
  `ai.enabled` و `ai.generate` پیش‌فرض روشن‌اند، پس تنها کنترل واقعی، خالی‌نگه‌داشتن کلید است.
- استقرار دومبدأی (زیردامنه‌ی مستقل API) که نیازمند بازسازی صفحه است.
- رفتار محدودیت نرخ و زمان‌بند پشتیبان روی بیش از یک نمونه (کد تک‌نمونه فرض کرده است).

## ۳. تفکیک Staging و Production

مکانیزم موجود **فقط متغیر محیطی** است؛ هیچ پروفایل یا محافظ کدی دو محیط را از هم جدا نمی‌کند.
جزئیات در [R9-ENVIRONMENT-MATRIX.md](R9-ENVIRONMENT-MATRIX.md) و [.env.staging.example](../.env.staging.example).

نکته‌ی مهم: اگر Staging با `NODE_ENV=staging` اجرا شود، کد آن را «توسعه» می‌بیند: کوکی `Secure`
خاموش، گارد Origin خاموش و بررسی کلید کد ملی خاموش می‌شود. بنابراین Staging **باید**
`NODE_ENV=production` داشته باشد و تفکیک از طریق دیتابیس، کلیدها، دامنه و پوشه‌ی پشتیبان انجام شود.

## ۳.۱ وضعیت «Classify release risk» در CI

جاب `Classify release risk from the diff` روی این PR **عامدانه قرمز است** و نباید با دور زدن
سیاست سبز شود.

| مورد | نتیجه |
| --- | --- |
| ابزار | `tools/classify-risk.mjs` — Default Deny، محاسبه فقط از diff، بدون ورودی برچسب |
| شش فایل `docs/*.md` | **Low** (rule: `docs`) |
| `.env.production.example`، `.env.staging.example` و `.gitignore` | **High** (rule: `unknown-path`) |
| طبقه‌ی کل | **High** → خروج با کد ۲: «must not be released without a human decision» |

دلیل: این دو مسیر در allowlist ابزار نیستند و Default Deny هر مسیر ناشناخته را High می‌کند.
این رفتار **درست** است، نه نقص: فایل‌های نمونه‌ی environment همان جایی هستند که مقادیر واقعی
Production (دامنه، DSN، کلیدها) از آن‌ها کپی می‌شود.

**استثنای محدود بررسی و رد شد.** فنی است که برای همین دو مسیر دقیق یک entry با «بررسی محتوای
Placeholder» (به سبک همان گارد CSS) اضافه شود، اما:

1. خود `tools/classify-risk.mjs` در allowlist نیست، پس تغییرش **High Risk** است و این PR را
   هرگز سبز نمی‌کند.
2. هر استثنا برای `.env.*.example` یک کنترل امنیتی را برای همه‌ی PRهای آینده تضعیف می‌کند:
   تغییر قالب environment بدون تصمیم انسانی از دروازه رد می‌شود، در حالی که یک بررسی متنی
   نمی‌تواند «Placeholder» را از «مقدار واقعیِ ضعیف» با قطعیت تشخیص دهد.

**تصمیم لازم:** Merge این PR نیازمند تصمیم صریح مالک است — همان چیزی که خود ابزار می‌خواهد.
اگر مالک استثنا را می‌خواهد، باید PR جداگانه و مستقل روی خود ابزار، با تست اختصاصی، انجام شود.

## ۳.۲ بازبینی امنیتی فایل‌های نمونه‌ی environment

| بررسی | `.env.production.example` | `.env.staging.example` |
| --- | --- | --- |
| مقدار واقعی Secret / رمز / کلید خصوصی | ندارد | ندارد |
| مقادیر حساس | همه کامنت یا خالی (`NATIONAL_CODE_*`، `BACKUP_ENCRYPTION_KEY`، `CMQ_CONFIRMATION_*`، `SUPER_ADMIN_BOOTSTRAP_SECRET`) | همان |
| Placeholderها | `USER:PASSWORD@HOST/DATABASE`، `your-domain.example`، `<CPANEL_USER>`، `<STRONG_PASSWORD>` | `******`، `staging.example.com`، `<CPANEL_USER>` |
| تفاوت دو محیط | Production: `exam.xdars.ir`، `/var/lib/xdars-backups`، scheduler روشن | Staging: دامنه‌ی جدا، `xdars_staging`، پوشه‌ی پشتیبان جدا، `BACKUP_SCHEDULER=0` |
| AI | خالی (خاموش) | خالی (خاموش) |
| `NODE_ENV` | `production` | `production` (با توضیح چرایی) |

- فایل `.env` واقعی در Git نیست: تنها دو فایل `*.example` ردیابی می‌شوند.
- `.gitignore` سخت‌تر شد: `.env.*` نادیده گرفته می‌شود و فقط `!.env.*.example` استثناست، تا
  `.env.staging` و `.env.local` واقعی نتوانند تصادفی commit شوند.

## ۳.۳ یافته‌های تفکیک محیط (بررسی کد)

| یافته | وضعیت |
| --- | --- |
| تفکیک دو محیط فقط با متغیر محیطی است؛ هیچ محافظ کدی دو محیط را از هم جدا نمی‌کند | مستند؛ چک‌لیست §۱۱ ماتریس جایگزین محافظ است |
| `config.isProd` فقط با `NODE_ENV=production` روشن می‌شود و `Secure`، گارد Origin و بررسی کلید را کنترل می‌کند | تأیید در کد (`backend/src/config.ts`، `main.ts`) |
| هیچ میزبان یا DSN واقعی Production در کد اپ hardcode نشده است | تأیید با جست‌وجو در سورس |
| **`deploy/cpanel/agent/apply-release.mjs` پیش‌فرض `CMEC_HEALTH_BASE_URL` را Production می‌گذارد** | **ریسک باقی‌مانده:** روی Staging باید صریحاً override شود؛ در ماتریس §۱۱ و رانبوک §۱۱ ثبت شد. پیش‌فرض ابزار تغییر نکرد (مسیر انتشار Production) |
| **`CMEC_ENV` در دستور cron هاست** | روی Production مقدار `production` و روی Staging مقدار `staging`؛ بدون آن agent انتشار واقعی را با کد ۲ رد می‌کند و وضعیت امضاشده هویت محیط ندارد (`docs/FTPS-CRON-RELEASE.md` § «Create the cron job») |
| `BACKUP_DIR` و کلیدهای کد ملی/CMQ مستقل‌اند | مستند در ماتریس §۵، §۶، §۱۰ |

## ۴. نسخه‌ی مستقل در برابر نسخه‌ی سرور

آرتیفکت مستقل همان `index.html` با CSS و ۸۷ ماژول inline است؛ هیچ‌چیز از `backend/`، `tests/`
یا `tools/` در آن نیست. کد کلاینت قابلیت‌های سروری داخلش هست، اما بدون API به مسیر نمایشی محلی
می‌افتد و خودش اعلام می‌کند که این‌ها فقط سمت سرور کار می‌کنند:

- **در نسخه مستقل موجود نیست:** ورود با کد ملی و ثبت‌نام، تأیید معلم توسط ادمین، پنل
  سوپرادمین، بانک سؤال مشترک، صفحه «عملکرد من» و عناوین مشارکت، پشتیبان‌گیری نسخه ۲ سروری.
- **محدودیت باقی‌مانده:** دو ارجاع حل‌نشدنی در فایل تک‌نفره (`/src/ui/recovery-token.js` و دو
  آیکون PNG) که در `file://` پاسخ ۴۰۴ می‌دهند و جریان را نمی‌شکنند.

## ۵. چه مواردی نیازمند اطلاعات یا دسترسی مالک است

| # | مانع | چرا بدون آن نمی‌شود ادامه داد |
| --- | --- | --- |
| ۱ | نام میزبان Staging | `APP_ORIGIN` باید دقیق باشد وگرنه API در production بوت نمی‌شود |
| ۲ | دسترسی cPanel/TNTcloud (کاربر، ریشه‌ی برنامه، Node 24، Passenger) | ساخت برنامه و startup file |
| ۳ | دسترسی superuser پستگرس برای ساخت دیتابیس/role مستقل Staging | migration با role کم‌دسترسی اجرا می‌شود |
| ۴ | گواهی TLS دامنه‌ی Staging | کوکی `Secure` و HSTS بدون TLS بی‌معناست |
| ۵ | کلیدهای کد ملی مخصوص Staging | نباید با Production مشترک باشد |
| ۶ | تصمیم تک‌مبدأ یا زیردامنه‌ی مستقل API | تصمیم باید **قبل از build** گرفته شود |
| ۷ | تأیید انسانی برای bootstrap ادمین Staging | ساخت اولین ادمین پلتفرم |

## ۶. ریسک‌های باقی‌مانده

1. **تفکیک محیط‌ها اجباری نیست:** اشتباه در `DATABASE_URL` یا کلید، بدون هیچ خطایی دو محیط را
   قاطی می‌کند. تنها کنترل، چک‌لیست §۱۱ ماتریس محیط است.
2. **مسیر bootstrap یک اندپوینت عمومی نوشتن است** تا وقتی `SUPER_ADMIN_BOOTSTRAP_SECRET` ست
   باشد؛ فقط با حذف کلید و restart بسته می‌شود.
3. **بازیابی ادمین ازدست‌رفته مسیر رسمی ندارد:** هیچ route برای promote نیست؛ فقط SQL دستی با
   تأیید مالک.
4. **`migration:revert` محافظ ندارد** و `down()`ها داده را حذف می‌کنند.
5. **از دست رفتن `BACKUP_ENCRYPTION_KEY` یعنی آرشیو غیرقابل‌بازیابی** (کلید داخل آرشیو نیست).
6. **فرض تک‌نمونه:** محدودیت نرخ و زمان‌بند پشتیبان در کد تک‌نمونه فرض شده‌اند.
7. **در drift مستندات اصلاح شد:** تعداد migration در `docs/MIGRATION.md`، اعداد آرتیفکت و ادعای
   cross-check سه‌فایلی نسخه در `docs/RELEASE-3.0.0.md`. cross-check واقعی build دوطرفه است و
   `backend/src/version.ts` را تست `tests/version.test.js` پوشش می‌دهد.
8. **PG18 در این شاخه اجرا نشد** (پوشش CI روی همان کد سبز بود).
9. **پنل‌های داخلی سرور در مرورگر واقعی تست نشدند** (نیازمند حساب واقعی روی Staging).

## ۷. تأییدهای لازم برای شروع پایلوت واقعی

- [ ] تأیید مالک برای ساخت برنامه‌ی Node و دیتابیس مستقل Staging.
- [ ] تأیید دامنه و گواهی TLS.
- [ ] تأیید تصمیم معماری API (تک‌مبدأ یا زیردامنه).
- [ ] تأیید سیاست داده‌ی آزمایشی و فهرست معلمان پایلوت.
- [ ] تأیید اجرای bootstrap ادمین و تحویل امن کلید یک‌بارمصرف.
- [ ] تأیید این‌که پایلوت روی Staging می‌ماند و هیچ انتشار عمومی رخ نمی‌دهد.

## ۸. تغییرات این شاخه

| فایل | تغییر |
| --- | --- |
| `docs/R9-STAGING-READINESS.md` | همین سند |
| `docs/R9-DEPLOYMENT-RUNBOOK.md` | رانبوک استقرار Staging (جدید) |
| `docs/R9-ENVIRONMENT-MATRIX.md` | ماتریس متغیرها و تفکیک محیط‌ها (جدید) |
| `docs/R9-PILOT-ACCEPTANCE.md` | چک‌لیست پذیرش پایلوت با شاهد هر بند (جدید) |
| `.env.staging.example` | نمونه‌ی محیط Staging، بدون هیچ مقدار واقعی (جدید) |
| `.env.production.example` | افزودن `AUTH_EVENT_*` و `CMQ_CONFIRMATION_*` که در کد خوانده می‌شدند اما در نمونه نبودند |
| `docs/MIGRATION.md` | اصلاح «Fourteen migrations» به ۳۵ migration واقعی |
| `docs/RELEASE-3.0.0.md` | اصلاح اندازه/تعداد ماژول آرتیفکت و ادعای cross-check نسخه |

هیچ فایل کد برنامه تغییر نکرده است؛ آرتیفکت‌ها دست‌نخورده و تأییدشده‌اند.
