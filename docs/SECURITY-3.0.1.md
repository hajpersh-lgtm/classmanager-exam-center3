# امنیت 3.0.1 — گزارش اصلاح ممیزی

این سند چهار یافتهٔ ممیزی نسخهٔ 3.0.1 را، با کد و تست واقعی، پاسخ می‌دهد. هر جا کاری
انجام نشده یا تأیید نشده است، صریح همان نوشته شده است.

- مخزن: `hajpersh-lgtm/classmanager-exam-center3`
- شاخه: `prepare-release-v301` (PR #107، باز — Merge نشده)
- SHA مبنا: `89e128ad9c1dc82d1fa4840f74a3044e396b42e8`
- خروجی خام `npm audit --omit=dev` (قبل/بعد): `docs/SECURITY-3.0.1-AUDIT.txt`
- در این دور: هیچ Release، Deploy یا Migration اجرا نشد؛ هاست Production دست نخورد؛
  هیچ فایل منتشرشدهٔ 3.0.0 تغییر نکرد.

## ۱. خلاصه

| یافته | وضعیت | اثبات |
| --- | --- | --- |
| Local Preview/Demo در باندل Production | **اصلاح شد** — کد از باندل حذف شد، نه پنهان | `tests/production-bundle.test.js` (۵ تست)، `tests/local-preview-guard.test.js`، گارد ساخت در `tools/build-frontend.mjs` |
| `file-type` و `@nestjs/common` | **اصلاح شد** — override سازگار | `docs/SECURITY-3.0.1-AUDIT.txt` (۵ → ۳ Moderate) |
| `@nestjs/core` / `platform-express` / `typeorm` | **اصلاح نشد — ریسک پذیرفته‌شده** (وصله فقط با major به NestJS 12) | دسترسی‌ناپذیری در §۳.۳ |
| بدنهٔ ۱۴MB عکس پیش از احراز هویت | **اصلاح شد** — گارد ورودی پیش از Buffering | `backend/src/test/photo-ingress.test.ts` (۸ تست) |
| رضایت عکس دانش‌آموز | **تأیید شد که فقط در UI است؛ ثبت سروری ندارد** — کار باقی‌مانده | §۵.۱ |

## ۲. حذف کامل Local Preview از Production

### ۲.۱ یافته

`src/core/runtime.js` تنها معیار «Production بودن» را ویژگی DOM یعنی
`data-runtime="server"` می‌گرفت و کل فضای کاری محلی (رندرر `CM.shell`، فروشگاه
مرورگری `CM.store`/`CM.storage`، احراز هویت محلی `CM.auth`، و تابع `startLocal`)
داخل همان باندل منتشرشده بود. یعنی حذف یک attribute در DevTools یا صدا زدن
`CM.shell.init()` در کنسول، فضای کاری بدون احراز هویت را باز می‌کرد. «پنهان‌کردن دکمه»
این را نمی‌بست.

### ۲.۲ اصلاح (مرز ساخت، نه پرچم زمان اجرا)

1. `index.html` هر ماژول مخصوص فضای کاری محلی را با `data-local-preview` علامت می‌زند:
   `runtime.js`, `dedup.js`, `storage.js`, `store.js`, `auth.js`, `import-service.js`,
   `shell.js`, `teacher-dashboard.js`, `teacher-classes.js`, `teacher-exams.js`,
   `teacher-import.js`, `teacher-assignments.js`, `teacher-reports.js`,
   `teacher-settings.js`, `student.js`, و ماژول جدید `local-preview.js`.
2. `tools/production-bundle.mjs` این علامت را می‌خواند و فهرست ماژول‌های باندل
   Production را می‌سازد (`selectProductionSources`).
3. `tools/build-frontend.mjs` فقط همان فهرست را مینیفای می‌کند، سپس **خروجی را بازرسی
   می‌کند**: اگر نام‌های API فضای کاری محلی در باندل باقی مانده باشد، ساخت شکست می‌خورد
   (`findLocalPreviewLeaks`)، اگر `startLocal` جایی assign شده باشد شکست می‌خورد
   (`assignsLocalPreviewStarter`)، و اگر صفحهٔ منتشرشده یک تگ `data-local-preview` داشته
   باشد شکست می‌خورد.
4. `build.mjs` (آرتیفکت مستقل آفلاین) همچنان همهٔ ماژول‌ها را inline می‌کند و اگر
   `local-preview.js` در فهرست نباشد شکست می‌خورد — آینهٔ دقیق همان قاعده.
5. خود فضای کاری محلی حالا مالک همه‌چیزش است: `src/ui/local-preview.js` هم starter را
   ثبت می‌کند (`CM.app.startLocal`) و هم دکمه/نوت صفحهٔ آفلاین و لینک صفحهٔ ورود را
   می‌سازد (`CM.localDemo`). `src/ui/server.js` هیچ متن، دکمه یا مودال نمایشی ندارد؛ فقط
   یک خواندن محافظت‌شده `CM.localDemo` دارد. `src/ui/app.js` نیز هیچ callback نمایشی به
   فضای کاری سرور نمی‌دهد.

نتیجهٔ اندازه‌ها (همین درخت):

| | قبل | بعد |
| --- | --- | --- |
| ماژول‌های باندل Production | ۹۰ | **۷۳** |
| `public/assets/app.js` (مینیفای‌شده) | ۱٬۹۳۳٬۱۴۴ بایت | **۱٬۲۲۳٬۷۹۲ بایت** |
| ماژول‌های آرتیفکت مستقل | ۹۰ | ۹۰ (بدون تغییر — عمدی) |

### ۲.۳ اثبات تستی

`tests/production-bundle.test.js`:

- «the production page leaves every marked module out of its bundle» — فهرست انتخاب‌شده
  دقیقاً ماژول‌های لازم (`server.js`, `server-teacher.js`, `super-admin.js`,
  `auth-screen.js`, `app.js`) را دارد و هیچ ماژول علامت‌خورده‌ای ندارد.
- «index.html marks the local workspace and its browser-local data layer» — علامت‌گذاری
  را pin می‌کند تا حذف تصادفی آن، جداسازی را بی‌صدا از بین نبرد.
- «the published bundle carries no local-workspace API» — باندل واقعی و مینیفای‌شده
  بررسی می‌شود؛ **و یک باندل کنترل از کل صفحه ساخته می‌شود** تا ثابت شود detector
  واقعاً همان نام‌ها را می‌بیند (یک فهرست نشانگر کهنه، تست را سبز نمی‌کند).
- «the published bundle never assigns the local-workspace starter».
- «a tampered production page has no local workspace to open» — صفحهٔ Production را در
  DOM شبیه‌سازی‌شده و **بدون** `data-runtime` (یعنی همان حالت دست‌کاری‌شده) بار می‌کند:
  `CM.runtime`, `CM.shell`, `CM.localDemo`, `CM.app.startLocal` هیچ‌کدام وجود ندارند،
  `CM.shell.init()` با TypeError شکست می‌خورد، و صفحه همچنان با پیام «سرور در دسترس
  نیست» بوت می‌شود و هیچ کنترل نمایشی رندر نمی‌کند.

`tests/local-preview-guard.test.js` (به‌روزشده، بدون حذف هیچ تستی) همان قرارداد قبلی را
روی ساخت‌هایی که ماژول را دارند نگه می‌دارد: در آرتیفکت مستقل، ورودی نمایشی وجود دارد؛
روی صفحهٔ سرو‌شده، نه.

### ۲.۴ آنچه باقی می‌ماند

- باندل Production یک خواندن بی‌اثر `CM.localDemo` دارد (فقط نام هندل؛ خودِ رندررها
  نیستند). بدون آن ماژول، این خواندن همیشه `null` می‌دهد و تست دست‌کاری همین را ثابت
  می‌کند. صفر کردن آن به یک پروتکل رندر جدید بین `server.js` و ماژول محلی نیاز دارد که
  در این Patch ارزش ریسکش را ندارد — در §۶ به‌عنوان OPTIONAL ثبت شده است.

## ۳. وابستگی‌های آسیب‌پذیر

### ۳.۱ خروجی کامل و جدول

خروجی خام (قبل و بعد) در `docs/SECURITY-3.0.1-AUDIT.txt` ذخیره شده است. قبل: **۵ مورد
Moderate**؛ بعد: **۳ مورد Moderate**؛ High/Critical در هر دو حالت صفر.

| # | بسته | نسخه | advisory | مسیر وابستگی | دسترسی واقعی | اقدام | وضعیت نهایی |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ۱ | `file-type` | 20.4.1 | GHSA-5v7r-6r5c-r473 (حلقهٔ بی‌پایان پارسر ASF)، GHSA-j47w-4g3g-c36v (بمب ZIP) | `@nestjs/common@10.4.22` → dependency دقیق `file-type@20.4.1` | **بدون مسیر اجرا**: اپ هیچ‌جا `FileTypeValidator`/`ParseFilePipe`/`FileInterceptor` ندارد و multipart نمی‌پذیرد؛ `@nestjs/common` هم آن را فقط با `await eval('import("file-type")')` و تنها وقتی `FileTypeValidator` ساخته شود بار می‌کند | `overrides.file-type: ^21.3.4` در `backend/package.json` + بازسازی lock | **رفع شد** (21.3.4) |
| ۲ | `@nestjs/common` | 10.4.22 | از طریق `file-type` | مستقیم | همان ردیف ۱ | همان override (نسخهٔ 10.4.22 جدیدترین 10.x است و خودش `file-type@20.4.1` را pin می‌کند؛ پس ارتقای minor کافی نبود) | **رفع شد** |
| ۳ | `@nestjs/core` | 10.4.22 | GHSA-36xv-jgw5-4q75 — تزریق در `SseStream` (نشتی `\r\n` در `type`/`id` پیام SSE) | مستقیم | **بدون مسیر اجرا**: هیچ `@Sse()`، هیچ `SseStream`، هیچ microservice/GraphQL؛ فقط REST | رفع فقط با `@nestjs/core >= 11.1.18` (major) — طبق قاعدهٔ مأموریت انجام نشد | **باز — ریسک پذیرفته‌شده** |
| ۴ | `@nestjs/platform-express` | 10.4.x | همان زنجیرهٔ `@nestjs/core` | peer/dep زنجیره | همان | همان | **باز — ریسک پذیرفته‌شده** |
| ۵ | `@nestjs/typeorm` | 10.0.2 | همان زنجیرهٔ `@nestjs/core` | زنجیره | همان | همان | **باز — ریسک پذیرفته‌شده** |

### ۳.۲ آنچه انجام شد

- `overrides` فقط یک ردیف گرفت: `"file-type": "^21.3.4"` (نسخهٔ 21.3.4 بالاتر از هر دو
  بازهٔ آسیب‌پذیر است: `>=13 <21.3.1` و `>=20 <=21.3.1`).
- `npm install --package-lock-only` برای هماهنگ‌کردن lock؛ **`npm audit fix --force`
  اجرا نشد** و هیچ major ای نصب نشد.
- `npm ci --dry-run` روی lock جدید موفق است، پس lock برای CI و ایمیج قابل نصب می‌ماند.
- سازگاری: `@nestjs/common@10.4.22` این ماژول را با import داینامیک ESM می‌خواند
  (`pipes/file/file-type.validator.js`)، و `file-type@21.3.4` همان `type: module` و
  exports map نسخهٔ 20 را دارد؛ `FileTypeValidator` با 21.3.4 در Node 22 تست و پاسخ
  درست داد. مسیر اجرایی اپ به آن وابسته نیست، پس تغییر رفتار در محصول صفر است.

### ۳.۳ چرا سه مورد باقی می‌ماند

یک advisory است (`@nestjs/core` SSE) به‌همراه دو ردیف زنجیره‌ای که همان را تکرار می‌کنند.
پیش‌شرط بهره‌برداری، نگاشت دادهٔ کاربر به فیلدهای `type`/`id` پیام SSE است؛ این اپ هیچ
هندلر SSE ندارد، پس کد آسیب‌پذیر هرگز اجرا نمی‌شود. تنها رفع، ارتقای major چارچوب است
(NestJS 12 / `@nestjs/typeorm` 12) که طبق قاعدهٔ این مأموریت بدون بررسی سازگاری و ماتریس
تست کامل ممنوع است و ریسکش از خود یافته بیشتر است. CI روی `--audit-level=high` سبز
می‌ماند و هشدار پنهان نشده است.

## ۴. Body Parser و DoS روی مسیر عکس

### ۴.۱ ترتیب واقعی (قبل از اصلاح)

در `backend/src/main.ts`، `installBodyParsers(app)` در خط ۲۸ و پیش از `setGlobalPrefix`،
helmet، `cookieParser` و CORS اجرا می‌شود؛ `SessionGuard` یک route guard نست است و داخل
روتر اجرا می‌شود، یعنی **بعد از** همهٔ `app.use`ها. پس بدنهٔ ۱۴MB عکس قطعاً پیش از هر
بررسی هویتی بافر می‌شد. هیچ middleware احراز هویتی در لایهٔ express وجود نداشت و
`cookieParser` هم بعد از پارسرها نصب می‌شد، بنابراین حتی خواندن کوکی در آن نقطه ممکن نبود.

### ۴.۲ اصلاح: گارد ورودی پیش از Buffering

فایل جدید `backend/src/common/photo-ingress.ts` (نصب‌شده در `main.ts` و آینهٔ دقیق آن در
`backend/src/test/helpers.ts`، **پیش از** `installBodyParsers`):

1. **سهمیهٔ نرخ** بر اساس آدرس (پیش‌فرض ۶۰ درخواست در دقیقه؛ `PHOTO_INGRESS_PER_MINUTE`) —
   پیش از هر چیز شارژ می‌شود تا سیل ناشناس هم همان سهمیه را بسوزاند → `429 RATE_LIMITED`.
2. **حضور اعتبارنامه**: کوکی نشست (`cmec_at`) یا توکن Bearer؛ نبودِ هر دو → `401
   UNAUTHORIZED` بدون خواندن یک بایت از بدنه.
3. **پنجرهٔ هم‌زمانی** (پیش‌فرض ۲؛ `PHOTO_INGRESS_CONCURRENT`) → `429` وقتی ظرفیت پر است.
   این هم‌زمان سقف حافظهٔ Sharp در یک فرآیند است. اسلات با `finish` یا `close` آزاد می‌شود،
   پس یک اتصال قطع‌شده پنجره را برای همیشه تنگ نمی‌کند.

احراز هویت کامل قبل از بدنه ممکن نیست: `SessionGuard` به دیتابیس نیاز دارد و کوکی هم
پیش از پارسرها parse نمی‌شود؛ بنابراین گارد فقط بر «واقعیت‌های ارزان» تصمیم می‌گیرد و
هویت واقعی همچنان در `SessionGuard` بررسی می‌شود. کوکی جعلی هم سهمیه و اسلات را مصرف
می‌کند و سقف ۱۴MB همان‌جای قبلی (پارسر بعدی) اعمال می‌شود.

### ۴.۳ تست‌ها (`backend/src/test/photo-ingress.test.ts` — ۸ تست، همه pass)

| تست | چه چیزی را ثابت می‌کند |
| --- | --- |
| مسیر دیگر بدون تغییر عبور می‌کند | گارد فقط روی مسیر عکس فعال است |
| بدون اعتبارنامه → 401 پیش از خواندن بدنه | ترتیب: گارد قبل از پارسر |
| کوکی نشست کافی است | مسیر مرورگری نمی‌شکند |
| توکن Bearer کافی است | کلاینت‌های API نمی‌شکنند |
| سهمیهٔ آدرس تمام می‌شود → 429 | محدودیت نرخ با شکل خطای خود API |
| درخواست دوم هم‌زمان → 429؛ پس از `finish` آزاد | پنجرهٔ هم‌زمانی |
| درخواست قطع‌شده اسلات را آزاد می‌کند | نشتی اسلات ندارد |
| **روی اپ واقعی**: بدنهٔ ۱۵MB بدون اعتبارنامه → **401** (نه 413) | ثابت می‌کند بافر شدن رخ نمی‌دهد؛ در معماری «پارسر اول» پاسخ 413 می‌شد |
| **روی اپ واقعی**: همان بدنه با اعتبارنامه → **413 PAYLOAD_TOO_LARGE** | سقف اندازه دست‌نخورده |
| **روی اپ واقعی**: بودجهٔ ۶تایی → پنج پاسخ 401 و پاسخ هفتم **429** | محدودیت نرخ روی اپ واقعی |
| مسیر دیگر با همان IP → 429 نمی‌شود | دامنهٔ گارد محدود است |

تست‌های موجود آپلود عکس (`student-photo.test.ts`, `student-profile.test.ts`) حذف یا
تغییر نکردند و در همان اجرا سبز هستند؛ آن‌ها با Bearer کار می‌کنند و از گارد عبور می‌کنند.

### ۴.۴ لایهٔ هاست (پیشنهاد مستند، اعمال‌نشده)

`deploy/nginx.conf` هم‌اکنون `client_max_body_size 25m` دارد، یعنی پروکسی هر بدنهٔ بزرگ‌تر
از ۲۵MB را قبل از رسیدن به Node رد می‌کند. برای دفاع لایه‌ای، این تنظیمات پیشنهاد می‌شود
(در این Patch روی هیچ هاستی اعمال نشد):

```nginx
# مسیر عکس: سقف بدنهٔ خودِ مسیر، و سهمیهٔ نرخ مستقل از اپ
location ~ ^/api/v1/students/[^/]+/photo$ {
    client_max_body_size 15m;
    limit_req zone=photo_upload burst=4 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:4000;
}
# در http{}:  limit_req_zone $binary_remote_addr zone=photo_upload:10m rate=30r/m;
```

روش اثبات: (۱) `curl --data-binary @big.json` بزرگ‌تر از ۱۵MB → پاسخ ۴۱۳ از nginx بدون
ورود به لاگ اپ؛ (۲) ۱۰ درخواست پشت‌سرهم → `429` از nginx؛ (۳) آپلود عادی از UI → ۲۰۰.

## ۵. عکس دانش‌آموز

### ۵.۱ رضایت: یافتهٔ تأییدشده و طراحی پیشنهادی

- متن رضایت در `src/core/student-photo.js` (`CONSENT_TEXT`) و یک checkbox در
  `src/ui/server-teacher.js` (حدود خط ۷۴۴) است. اگر تیک نخورده باشد، دکمهٔ ذخیره فقط یک
  toast نشان می‌دهد.
- بدنهٔ درخواست فقط `{ original: { data } }` است (`src/ui/server-teacher.js` خط ۶۹۷ و
  ۷۶۲). هیچ فیلد رضایتی ارسال نمی‌شود و سمت سرور هم هیچ رکورد رضایتی ذخیره نمی‌کند
  (`grep consent` در `backend/src` نتیجه‌ای ندارد).

پس: **رضایت فقط در UI است و سرور نمی‌تواند آن را اثبات کند.** این یافته تأیید می‌شود و
اصلاح آن در این Patch انجام **نشد**، چون:

- به یک ستون/جدول جدید و یک migration نیاز دارد (اجرای migration در این مأموریت ممنوع است
  و افزودن schema در یک patch امنیتی بدون چرخهٔ کامل استقرار ریسک دارد)، و
- مدت نگهداری و متن/نسخهٔ رضایت یک تصمیم محصولی-حقوقی است، نه فنی.

طراحی پیشنهادی (حداقلی، بدون دادهٔ اضافی): در جدول `student_photos` سه ستون
`consent_at timestamptz`, `consent_by_user_id uuid`, `consent_purpose text` (یا یک
`consent_version smallint`)، که هنگام `PUT .../photo` از هویت احرازشده و بدنهٔ درخواست
(`{ original, consent: true }`) پر شود؛ بدون IP، بدون اثرانگشت دستگاه و بدون متن آزاد.
حذف عکس، این رکورد را هم پاک می‌کند. تست لازم: آپلود بدون رضایت → ۴۲۲؛ با رضایت →
مقدار ذخیره‌شده با شناسهٔ همان معلم و زمان سرور.

### ۵.۲ Sharp: هم‌زمانی و حافظه

- هر آپلود در `student-photo-codec.ts` دو نسخه می‌سازد و هر نسخه تا ۴ بار (نردبان کیفیت)
  انکود می‌شود؛ همه ترتیبی‌اند.
- `limitInputPixels = PHOTO_MAX_PIXELS` (۴۰ مگاپیکسل) سقف رمزگشایی است؛ ۴۰MP به‌صورت RGB
  حدود ۱۶۰MB است.
- سقف هم‌زمانی پردازش عکس حالا در لایهٔ ورودی ۲ است (§۴.۲)، پس بدترین حالت حافظهٔ رمزگشایی
  در یک فرآیند حدود ۳۲۰MB است، نه بی‌نهایت.
- `sharp.concurrency()` و کش libvips در کد تنظیم نشده‌اند (پیش‌فرض libvips). برای هاست
  کوچک cPanel می‌توان `SHARP_CONCURRENCY=1` و کش کوچک را در راه‌اندازی تنظیم کرد؛ در این
  Patch انجام نشد و به‌عنوان OPTIONAL ثبت است.

## ۶. اعتبارسنجی

<!-- VERIFICATION -->

## ۷. کارهای باقی‌مانده

### BLOCKER

- هیچ BLOCKER در دامنهٔ این Patch باقی نمانده است. (Risk Gate همچنان قرمز است، ولی این
  طراحی خودِ Gate است و در §۶ توضیح داده شده؛ تضعیف نشد.)

### IMPORTANT

1. **ثبت رضایت عکس در سرور** (§۵.۱): نیازمند migration + تصمیم محصولی دربارهٔ مدت نگهداری.
   تا آن زمان، رضایت قابل اثبات نیست.
2. **ارتقای NestJS** برای بستن GHSA-36xv-jgw5-4q75 (و دو ردیف زنجیره‌ای آن): یک کار مستقل
   با ماتریس تست کامل (NestJS 11/12 + `@nestjs/typeorm`). در این Patch عمداً انجام نشد.
3. **گسترش گارد ورودی به مسیرهای بزرگ دیگر**: `POST /support/tickets` (۲۴MB) و
   `POST /workspaces/:id/game-packages` (۲۶MB خام) همان الگوی «بدنه قبل از احراز هویت» را
   دارند. الگوی `photo-ingress.ts` مستقیماً قابل تعمیم است.
4. **تنظیم `limit_req` در nginx هاست** (§۴.۴) — فقط پیشنهاد، اعمال‌نشده.

### OPTIONAL

1. حذف کامل خواندن بی‌اثر `CM.localDemo` از `server.js` با یک پروتکل رندر جدید (§۲.۴).
2. تنظیم `sharp.concurrency`/کش برای هاست‌های کوچک (§۵.۲).
3. `dedup.js` در هیچ ماژولی استفاده نمی‌شود (کد مرده)؛ اکنون از باندل Production هم خارج
   شده است و می‌تواند در یک پاک‌سازی جدا حذف شود.
