# ممیزی نهایی مرکز مدیریت Super Admin — Xdars Exam Center

> **نوع سند:** گزارش ممیزی نهایی پس از تکمیل فازهای A تا I-3
> **تاریخ:** ۱۱ دسامبر ۲۰۲۶
> **دامنه:** Backend (NestJS + PostgreSQL)، Frontend (`src/ui`)، مهاجرت‌ها و تست‌ها
> **خارج از دامنه:** ClassManager؛ هیچ فایلی از آن در این برنامه تغییر نکرده است.

این سند نتیجهٔ بازبینی کدِ واقعی (نه شرح PRها) و اجرای پشته در محیط توسعه است.
هر یافته یا با یک تست خودکار پوشش داده شده یا صریحاً در §۴ به‌عنوان
«تأییدنشده در این محیط» ثبت شده است.

## ۱. روش

- خواندن کامل مسیرهای مدیریتی: `backend/src/modules/admin/*`،
  `questions`، `dedup`، `taxonomy`، `workspaces`، `creator`، `support`،
  `health`، `backup` و `auth`.
- بررسی گاردها و سرویس‌های مشترک: `SessionGuard`، `PermissionsGuard`،
  `ReauthService`، `AuditService`.
- بررسی مدل داده و همهٔ مهاجرت‌ها، از جمله مسیر `down()` هر مهاجرت.
- بررسی UI پنل مدیر کل و رفع ناهم‌خوانی فیلترها با API.
- اجرای واقعی: فرانت (`node --test tests/*.test.js`) و بک‌اند
  (`node --test dist/test/*.test.js`) روی PostgreSQL ۱۶ و PostgreSQL ۱۸.

## ۲. کنترل‌هایی که تأیید شد برقرارند

| کنترل | وضعیت | شاهد |
| --- | --- | --- |
| دسترسی مدیر کل فقط از `users.is_platform_admin` | برقرار | `SessionGuard` + `PermissionsGuard`؛ تست‌های نقش |
| یگانگی Super Admin (bootstrap یک‌باره با قفل advisory) | برقرار | تست یکپارچگی `admin bootstrap` |
| احراز هویت مجدد محدوده‌دار برای عملیات مخرب | برقرار و تکمیل‌شده | `ReauthService`؛ تست‌های `403` بدون توکن |
| ثبت Audit برای هر تصمیم مدیریتی | برقرار و تکمیل‌شده | `audit_events`؛ تست‌های ممیزی |
| الزام دلیل مکتوب برای تصمیم‌های تعدیل محتوا | برقرار | `requiredReason` → `422` |
| کد ملی دانش‌آموز: فقط ماسک از سرور بیرون می‌رود | برقرار و تکمیل‌شده | `publicStudent`؛ `student-profile.test.ts` |
| Snapshot آزمون و استقلال پاسخ‌برگ از بانک سؤال | برقرار | تست‌های یکپارچگی |
| حذف دانش‌آموز = حذف عضویت، نه حذف هویت | برقرار | تست «removing a student from one workspace…» |

## ۳. یافته‌هایی که در این شاخه رفع شدند

### ۳.۱ امنیت و مجوز

1. **مسیرهای قدیمی تعدیل سؤال، کنترل‌های مرکز تعدیل را دور می‌زدند.**
   `POST /questions/:id/moderate` و مسیرهای مدیر روی سؤال (ویرایش، بایگانی،
   اشتراک، تغییر مالک) بدون احراز هویت مجدد و بدون دلیل مکتوب اجرا می‌شدند.
   اکنون همه با `REAUTH_SCOPES.QUESTION_MODERATE`، دلیل الزامی و رکورد Audit
   اجرا می‌شوند (`backend/src/modules/questions/questions.controller.ts`).
2. **اسکن و رد کردن یافته‌های تکراری بدون تأیید و بدون رد پا بود.**
   `dedup.controller.ts` حالا `PermissionsGuard` + `CONTENT_MANAGE` دارد و
   `scan`/`dismiss` هر دو احراز هویت مجدد و Audit دارند.
3. **نوشتن‌های Taxonomy بدون Audit.** کنترلر مدیریتی و کنترلر معلم اکنون هر
   تغییر را با دلیل و Audit ثبت می‌کنند.
4. **صفحهٔ عمومی سازنده، وضعیت حساب را نادیده می‌گرفت.** تعلیق یا رد حساب
   معلم صفحهٔ عمومی او را پایین نمی‌آورد. `CreatorService.ownerIsActive`
   اضافه شد و `User` به `TypeOrmModule.forFeature` ماژول Creator اضافه شد
   (`creator.module.ts`, `creator.service.ts`).
5. **کد ملی کامل در پاسخ فهرست/ویرایش دانش‌آموز برمی‌گشت.** `publicStudent`
   فقط `nationalCodeMasked` و `hasNationalCode` برمی‌گرداند
   (`workspaces.controller.ts`) و فرم ویرایش، خالی‌گذاشتن فیلد را «حفظ کد فعلی»
   تفسیر می‌کند.

### ۳.۲ پایداری و یکپارچگی داده

6. **مهاجرت `AccountsAndIdentity` قابل بازگشت نبود**: وضعیت‌های `pending` و
   `rejected` در دامنهٔ قدیمی CHECK جا نمی‌شدند و `down()` شکست می‌خورد؛ اکنون
   پیش از بازگشت نرمال‌سازی می‌شود (بدون اعطای دسترسی).
7. **مهاجرت `ExactExamPoints` در بازگشت با سرریز عددی می‌شکست**؛ اکنون پیش از
   `ALTER` با پیام دقیق متوقف می‌شود.
8. **پاک‌سازی رویدادهای احراز هویت می‌توانست پروسه را از کار بیندازد**
   (rejection مدیریت‌نشده در تیک تایمر). خطا اکنون لاگ و بلعیده می‌شود.
9. **بافر خطاهای سلامت** توکن‌های قابلیت (۳۲+ نویسه) را به‌عنوان شناسه نرمال
   می‌کند تا مسیرهای حساس در حافظه ثبت نشوند.

### ۳.۳ رابط کاربری

10. چیپ «مسدودشده» در فهرست بازی‌ها به‌جای فیلتر تعدیل، `status` نامعتبر
    می‌فرستاد و هیچ‌چیز فیلتر نمی‌شد؛ اکنون `moderation=blocked` و سمت سرور
    `IN ('rejected','suspended','revoked')` (`game-admin.service.ts`,
    `super-admin-games.js`).
11. چیپ «بایگانی» بانک سؤال و چیپ «لغوشده» آزمون‌های اشتراکی هم خود را پاک
    می‌کردند و فیلتر بی‌اثر بود (`super-admin-question-bank.js`,
    `super-admin-shared-exams.js`).
12. انتخاب فایل پیوست نامعتبر در پشتیبانی، پیام را **بدون پیوست** ارسال
    می‌کرد؛ اکنون ارسال شکست می‌خورد و فرم حفظ می‌شود (`super-admin-support.js`).
13. دسترس‌پذیری: کنتراست حلقهٔ فوکوس، رنگ نشان‌ها و چیدمان `.toolbar`
    (که به‌خاطر قاعدهٔ سراسری `.input` عمودی می‌شد) اصلاح شد (`app.css`).
14. بستن پیش‌نمایش بازی بومی (بدون iframe) خطای TDZ می‌داد و دیالوگ باز
    می‌ماند؛ `frame`/`onMessage` پیش از هر دو شاخه تعریف شدند
    (`super-admin-games.js`).

## ۴. نتیجهٔ اجرای واقعی تست‌ها

اعداد زیر از اجرای همین شاخه گرفته شده‌اند، نه از متن PR.

| اجرا | نتیجه |
| --- | --- |
| فرانت، تصویر دارای `git` (`node:22-bookworm`) | ۶۰۶ تست: ۶۰۶ pass، ۰ fail، ۰ skip |
| فرانت، تصویر توسعهٔ سندباکس (بدون `git`) | ۶۰۶ تست: ۶۰۲ pass، ۳ fail، ۱ skip — هر چهار مورد فقط به نبود `git` وابسته‌اند |
| بک‌اند روی PostgreSQL ۱۶ (Node ۲۴، `--test-concurrency=1`) | ۴۸۷ تست: ۴۸۷ pass، ۰ fail |
| بک‌اند روی PostgreSQL ۱۸ (همان تنظیم) | ۴۸۷ تست: ۴۸۷ pass، ۰ fail |

سه تست شکست‌خورده در تصویر بدون `git` هر سه در `tests/ftps-release.test.js`
هستند (دروازهٔ انتشار که یک مخزن موقت می‌سازد) و تست skip‌شده حالت `git` در
`tests/risk-classification.test.js` است. با وجود `git` هر ۶۰۶ تست سبز می‌شوند؛
هیچ assertion‌ای تضعیف نشد.

### ۴.۱ تست‌های رگرسیونی که در این شاخه اضافه شدند

| موضوع | تست | نتیجه |
| --- | --- | --- |
| اسکن/رد یافتهٔ تکراری: احراز هویت مجدد + Audit | `content-admin.test.ts` → «duplicate scan and dismiss need scoped re-authentication and are audited» | pass |
| مسیر قدیمی Taxonomy: تأیید مجدد، دلیل، Audit | `platform-operations.test.ts` → «the legacy taxonomy route enforces the same confirmation and audit as the admin screen» | pass |
| صفحهٔ عمومی معلم تعلیق‌شده/ردشده | `teacher-public-profile.test.ts` (بخش وضعیت حساب) | pass |
| خطای job نگهداشت رویدادهای احراز هویت | `auth-events.test.ts` → «a failed purge is reported instead of escaping as an unhandled rejection» | pass |
| پیوست پاسخ مدیر پشتیبانی | `support-notifications.test.ts` → «an admin reply keeps the attachment it was sent with» | pass |
| ماسک کد ملی برای همهٔ نقش‌های فضای کاری | `student-profile.test.ts` (معلم مالک، دستیار، معلم همکار) | pass |
| چیپ «بایگانی» بانک سؤال | `tests/super-admin-question-bank.test.js` | pass |
| چیپ «لغوشده» آزمون اشتراکی | `tests/super-admin-shared-exams.test.js` | pass |
| پیوست نامعتبر پشتیبانی (ارسال باید شکست بخورد) | `tests/super-admin-support.test.js` | pass |

### ۴.۲ بازگشت مهاجرت‌ها

`migrations.audit-rollback.test.ts` روی یک دیتابیس موقت، بازگشت واقعی TypeORM
(`undoLastMigration` + `runMigrations`) را اجرا می‌کند:

- **`ExactExamPoints`**: با نمرهٔ ۱٬۵۰۰٬۰۰۰ بازگشت با پیام گویا رد می‌شود و
  ستون دست‌نخورده می‌ماند؛ پس از اصلاح نمره به ۲۵۰٫۵، `down()` کامل می‌شود
  (numeric(8,2)) و مقدار حفظ می‌شود؛ سپس `up()` دوباره اعمال می‌شود.
- **`AccountsAndIdentity`**: با یک فضای کاری `pending` و یک حساب `rejected`،
  `down()` بدون خطا اجرا می‌شود، ستون‌های افزوده حذف و وضعیت‌ها به
  `archived`/`suspended` نرمال می‌شوند؛ تعداد ردیف‌های users/workspaces/
  questions/exam_questions قبل و بعد یکسان است و `up()` دوباره اعمال می‌شود.

نتیجه: pass روی PostgreSQL ۱۶ و ۱۸.

## ۵. آنچه در این محیط تأیید نشد

- **تست‌های `tests/ftps-release.test.js`** به باینری `git` نیاز دارند و تصویر
  توسعهٔ `node:22-bookworm-slim` آن را ندارد؛ در CI اجرا می‌شوند. سه تست از
  این فایل در سندباکس شکست می‌خورند و حالت `git` در
  `tests/risk-classification.test.js` به‌جای اجرا skip می‌شود؛ هر چهار مورد
  محدودیت محیط است، نه نقص محصول. در تصویری که `git` دارد هر ۶۰۶ تست سبز است.
- **بازبینی بصری صفحه‌های مدیریتی**: نشست پیش‌نمایش این محیط یک نشست معلم است و
  ورود مدیر کل انجام نشده؛ بنابراین هیچ صفحهٔ Super Admin به‌صورت بصری تأیید
  نشده است. رفتار چیپ‌ها، دیالوگ‌ها و فرم‌ها با تست‌های DOM (شامل `aria-pressed`
  روی چیپ فعال) پوشش داده شده، اما ظاهر واقعی صفحه‌ها با دادهٔ سرور بررسی
  نشده است.
- **بازیابی واقعی از آرشیو بکاپ** روی دادهٔ تولیدی اجرا نشد؛ فقط در محیط
  تست (دیتابیس موقت) بررسی شده است. جزئیات در `docs/SUPER_ADMIN_BACKUP.md`.
- **یکپارچگی بصری با دادهٔ واقعی انبوه** (صفحه‌بندی هزاران ردیف) در این محیط
  اندازه‌گیری نشد.

## ۶. بازتولید بررسی‌ها

```sh
# فرانت
node --test tests/*.test.js

# بک‌اند (به یک PostgreSQL و DATABASE_URL_TEST نیاز دارد)
cd backend
npm run build
node --test dist/test/*.test.js
```

تست‌های یکپارچهٔ بک‌اند برای هر فایل یک دیتابیس موقت می‌سازند و در پایان
حذف می‌کنند؛ اجرای هم‌زمان همهٔ فایل‌ها روی یک سرور کوچک می‌تواند به سقف
اتصال بخورد، بنابراین در محیط‌های کم‌منبع از `--test-concurrency=1` استفاده کنید.
