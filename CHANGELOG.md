# Changelog

All notable changes to Xdars (formerly ClassManager Exam Center). Versions follow semantic
versioning.

## Unreleased — ممیزی جامع پس از انتشار ۳.۰.۱ (درستی، امنیت، کارایی، انتشار)

### Fixed

- **جای‌خالی در تبدیل خودکار محدود شد.** پرامپت کپی‌شدهٔ تصحیح خودکار فقط پاسخ‌های دقیق یک یا دوواژه‌ای را به `fill_blank` تبدیل می‌کند؛ پاسخ سه‌واژه‌ای یا بلندتر باید به نوع خودکار دیگری برود یا از خروجی حذف شود. هر سؤال منبع حداکثر یک سؤال جای‌خالی می‌سازد. همین سقف در اعتبارسنجی مشترک و در دروازهٔ سرور برای تأیید و ورود سؤال نیز اعمال می‌شود؛ حالت حفظ نوع اصلی و سؤال‌های قدیمی دست‌نخورده می‌مانند.


### Changed

- **پنجرهٔ هر تخصیص آزمون مستقل شد (Migration 49).** `exam_assignments` پیش‌تر فقط یک زمان
  پایان (`due_at`) داشت و مدت و قواعد ناوبری را از خود آزمون می‌گرفت. اکنون `starts_at`،
  `duration_minutes` و `settings` به‌صورت افزایشی اضافه شده‌اند و `due_at` همان زمان پایان
  می‌ماند؛ ستون تکراری ساخته نشده است. مقدار خالی `duration_minutes` یعنی «مدت آزمون اصلی» و
  `settings` خالی یعنی «قواعد آزمون»، پس هیچ تخصیص قبلی رفتار تازه‌ای نمی‌گیرد. فرم تخصیص و
  ویرایش آن، شروع، پایان، مدت (پیش‌فرض از مدت آزمون) و دو قاعدهٔ «ترتیب تصادفی» و «قفل بازگشت»
  را ذخیره می‌کند؛ زمان شروع پیش از پایان اعتبارسنجی می‌شود. شروع تلاش پیش از `starts_at`
  رد می‌شود، مدت تلاش از تخصیص گرفته می‌شود و قواعد مؤثر یک‌بار روی snapshot همان تلاش
  ثابت می‌شوند؛ ترتیب اصلی سؤال‌ها در پنل معلم، تصحیح و نتایج دست‌نخورده می‌ماند
  (`backend/src/database/migrations/1700000004900-ExamAssignmentWindows.ts`،
  `backend/src/modules/exams/assignments.controller.ts`،
  `backend/src/modules/attempts/attempts.service.ts`، `src/ui/server-teacher.js`).

- **قانون «مجموع بارم دقیقاً ۲۰» در سمت سرور اعمال می‌شود.** مسیر انتشار آزمون پیش از نوشتن
  snapshot، بارم همهٔ سؤال‌ها و گزاره‌ها را با ماژول مشترک `CM.scoring.totalIssues` (حساب با
  یکای ربع نمره، بدون خطای ممیز شناور) می‌سنجد؛ اگر مجموع ۲۰ نباشد یا بارمی مضرب ۰٫۲۵ نباشد،
  درخواست با ۴۲۲ و کد مشخص رد می‌شود و آزمون پیش‌نویس می‌ماند. مسیر
  `POST /exams/:id/score-plan` پیشنهاد متناسب‌سازی را فقط می‌خواند و برمی‌گرداند؛ اعمال آن با
  تأیید معلم از مسیر عادی ویرایش آزمون انجام و سپس منتشر می‌شود. آزمون‌های منتشرشده و نتایج
  ثبت‌شده خوانده یا تغییر داده نمی‌شوند (`backend/src/modules/exams/exams.controller.ts`).

- **سؤال جای خالی: صورت سؤال و مرز پاسخ یک قاعدهٔ واحد شد و پاسخ‌های پاراگرافی دیگر پذیرفته
  نمی‌شوند.** پیش‌تر پرامپت فقط «پاسخ کوتاه و از سند» می‌خواست و خوانندهٔ بسته هر پاسخ
  پذیرفته‌شده‌ای را که واژه‌هایش جایی در سند بود تأیید می‌کرد؛ پس اگر مدل ادامهٔ جملهٔ منبع را
  هم در پاسخ می‌آورد، همان متن بلند هم در سند پیدا می‌شد و سؤال تأییدشده ثبت می‌شد. اکنون قاعدهٔ
  جای خالی یک‌بار و در بخش مشترک «سؤال جای خالی: صورت سؤال و پاسخ دقیق»
  (`fillBlankSection`) نوشته می‌شود و هر دو حالت پرامپت آن را دارند: صورت سؤال همان جملهٔ ناقص
  با یک جای خالی است (نه پرسش کامل با پاسخ در خط بعد)، پاسخ فقط همان عبارت حذف‌شده است، مرز پاسخ
  از ساختار جمله پیدا می‌شود، آزمون جایگذاری پیش از نهایی‌شدن اجرا می‌شود، و جملهٔ دارای چند بخش
  حذف‌شده به یک سؤال برای هر جای خالی تبدیل می‌شود. خوانندهٔ بسته همین قواعد را اندازه می‌گیرد
  (`fillAnswerFindings`): در بسته‌های ۱٫۱٫۰+ نبودِ جای خالی (`FILL_BLANK_MARKER_MISSING`)، چند
  جای خالی پشت یک پاسخ (`FILL_BLANK_MULTIPLE`)، پاسخ چندجمله‌ای (`FILL_ANSWER_PARAGRAPH`) و
  تکرار متن کنار جای خالی (`FILL_ANSWER_REPEATS_CONTEXT`) خطای سؤال است. سه‌نقطهٔ پایان جمله
  جای خالی دوم شمرده نمی‌شود؛ فقط وقتی متن هیچ جای خالی زیرخطی ندارد، «…» جای خالی به حساب
  می‌آید. پاسخ غیرعادی بلند (`FILL_ANSWER_TOO_LONG`) سؤال را از وضعیت `high` بیرون می‌آورد و
  رأی محتوا را `needs_review` می‌کند تا معلم مرز پاسخ را بررسی کند؛ همچنین پاسخ باید در سند
  به‌صورت همان عبارت پیوسته بیاید و اگر واژه‌هایش پراکنده باشد رأی محتوا `needs_review`
  می‌شود (`CONTENT_FILL_ANSWER_NOT_EXACT`). اصلاح دستی پاسخ همان‌طور ممکن است و
  سؤال اصلاح‌شده دوباره تأیید می‌شود. بستهٔ `1.0.0` و سؤال دست‌ساز بانک همان قاعدهٔ گستردهٔ قبلی
  را دارند، پس دادهٔ قدیمی نه تغییر می‌کند و نه migration می‌خواهد. نسخهٔ پرامپت `3.0.9` است.
  (`src/core/cmq-prompt.js`، `src/core/cmq.js`، `src/core/cmq-source-evidence.js`،
  `tests/cmq-fill-answer.test.js`، `docs/CMQ_STANDARD_SPEC.md` §۵٫۳)

- **پرامپت اصلی CMQ: قاعدهٔ «درست و نادرست گروهی» یک منبع واحد شد و ساختار پردازش دسته‌ای
  دیگر به‌صورت متن خام رندر نمی‌شود.** قواعد سؤال `true_false` پیش‌تر در دو حالت پرامپت
  (`autoGradeOnly: true` و `false`) جداگانه و با عبارت‌های متفاوت نوشته شده بود و بخش
  چند PDF/ZIP هم در یک رشته با `\n`های تحت‌اللفظی آمده بود، پس در خروجی پرامپت به‌جای خطوط
  واقعی، `\n` دیده می‌شد. اکنون این قواعد فقط یک‌بار و در بخش مشترک «سؤال درست و نادرست:
  همیشه گروهی» نوشته می‌شوند و هر دو حالت آن را در خروجی دارند: ۳ تا ۶ گزاره (خوانده‌شده از
  `STATEMENT_LIMITS`)، پاسخ بولی واقعی هر گزاره فقط در `statements[].answer`، الزام
  `answer.provenance` در سطح سؤال، ممنوعیت `answer.value` در سطح سؤال، قاعدهٔ
  `explicit`/`inferred` بدون مقدار پیش‌فرض، حفظ عین کلید منبع، تصادفی‌سازی بدون الگوی
  قابل‌حدس، و ساخت گزارهٔ نادرست با تغییر هدفمند یک جزء مستند از همان PDF. بخش پردازش چند
  PDF/ZIP به خطوط واقعی تبدیل شد و ساختار `exam-batch.zip`، فیلدهای `batch-manifest.json`
  و ستون‌های `batch-report.md` را صریح می‌کند. نسخهٔ پرامپت `3.0.7` و نسخهٔ Schema همان
  `1.1.0` است. (`src/core/cmq-prompt.js`، `tests/cmq-prompt.test.js`)

- **اعتبارسنجی واقعی برای بسته‌های جدید CMQ: قاعدهٔ گروهی فقط در پرامپت نیست.** پیش‌تر یک
  بستهٔ `schemaVersion: 1.1.0` می‌توانست سؤال `true_false` تک‌گزاره‌ای، `answer.value` در
  سطح سؤال، پاسخ گزاره به‌صورت رشته یا عدد، یا نبودِ `answer.provenance` را وارد کند؛ پرامپت
  آن را منع می‌کرد ولی خوانندهٔ بسته آن را می‌پذیرفت. اکنون `structureIssues` برای بسته‌های
  ۱٫۱٫۰+ این شکل‌ها را رد می‌کند (`STATEMENT_GROUP_REQUIRED`،
  `STATEMENT_ANSWER_AT_QUESTION_LEVEL`، `STATEMENT_ANSWER_NOT_BOOLEAN`) و نبود منشأ پاسخ
  سؤال گروهی خطای خود سؤال است (`STATEMENT_PROVENANCE_REQUIRED`) که تأیید و ورود آن را
  می‌بندد. بستهٔ `1.0.0` و سؤال دست‌ساز بانک همان قاعدهٔ گستردهٔ قبلی را دارند، پس آزمون‌های
  منتشرشده و دادهٔ قدیمی نه تغییر می‌کنند و نه migration می‌خواهند. (`src/core/cmq.js`،
  `tests/cmq-import-grouped-tf-strict.test.js`)

- **ZIP مادر دسته‌ای (`exam-batch.zip`) در مسیر ورود واقعی شناخته می‌شود.** پیش‌تر رهاکردن
  خروجی چندآزمونی در صفحهٔ ورود CMQ فقط «manifest.json پیدا نشد» می‌داد و هر
  `packages/*.cmq.zip` هم به‌عنوان «محتوای اجرایی» گزارش می‌شد. اکنون بستهٔ مادر پیش از خواندن
  محتوای داخلی تشخیص داده می‌شود و گزارش، نام بسته‌های داخل `packages/` را فهرست می‌کند تا
  هرکدام جداگانه وارد شود؛ هر بستهٔ داخلی همچنان به‌تنهایی و بدون وابستگی به ZIP مادر وارد
  می‌شود. (`src/core/cmq.js`، `tests/cmq-package-paths.test.js`)

### Fixed

- **ادعای «تأیید معلم» در CMQ دیگر مجوز خودکار نیست.** پیش‌تر `provenance` یا
  `sourceProvenance: «teacher_confirmed»` که از بدنهٔ درخواست می‌آمد به‌عنوان منشأ قابل‌ردیابی
  پذیرفته می‌شد، پس یک درخواست مستقیم API می‌توانست بدون هیچ اقدام تأییدشده‌ای سؤالی را وارد
  حالت کاملاً خودکار کند. اکنون ادعا فقط در `sourceProvenance` برای سابقه نگه داشته می‌شود و
  مجوزی نمی‌دهد: تأییدِ درستیِ پاسخ یک اقدام جداگانه و احراز‌شده است
  (`POST /workspaces/:workspaceId/cmq-reviews/:reviewId/answers/:draftKey/confirm`) که رکوردی
  امضاشده با HMAC در جدول `cmq_answer_confirmations` می‌سازد و آن را به جلسهٔ بازبینی، پیش‌نویس،
  معلم، اثرانگشت پاسخِ نرمال‌شده و محتوای بازبینی‌شده گره می‌زند؛ همان رکورد در تأیید و در ورود
  نهایی از حافظه خوانده و بازبینی می‌شود، پس تغییر پاسخ یا محتوا آن را باطل می‌کند و درخواستی که
  فقط ادعا را همراه دارد با ۴۲۲ رد می‌شود. تأیید محتوا همچنان تصمیمی جدا از تأیید درستی پاسخ
  است. (`backend/src/modules/questions/cmq-provenance.ts`،
  `backend/src/modules/questions/questions.controller.ts`،
  `backend/src/database/migrations/1700000004600-CmqAnswerConfirmations.ts`،
  `backend/src/test/cmq-import-approval.test.ts`)

- **ورود نهایی CMQ دیگر از تأییدِ پاسخِ کهنه استفاده نمی‌کند.** مسیر ورود نهایی رکورد تأیید
  درستی پاسخ را پیش از گرفتن قفل جلسهٔ بازبینی می‌خواند و پس از قفل از همان نتیجهٔ پیش از
  تراکنش استفاده می‌کرد؛ اگر در همان فاصله درخواست تأیید دیگری رکورد را با رکوردی گره‌خورده به
  پاسخِ دیگر جایگزین می‌کرد، ورود همچنان با تأییدی که دیگر وجود نداشت سؤال می‌ساخت. اکنون
  رکوردها داخل همان تراکنش ورود، پس از قفل جلسه، با `pessimistic_write` خوانده و دوباره با
  جلسهٔ قفل‌شده و بدنهٔ اعتبارسنجی‌شده تطبیق داده می‌شوند؛ فقط همان رکورد روی سطر جدید امضا
  می‌شود و هر تأییدِ گم‌شده، جایگزین‌شده یا ناهم‌خوان، ورود را با ۴۲۲ رد می‌کند و هیچ سؤالی
  نوشته نمی‌شود. ترتیب معکوس هم پوشش دارد: تأییدی که پس از گرفتن قفل جلسه برسد، جلسه را بسته
  می‌یابد و چیزی را تغییر نمی‌دهد. (`backend/src/modules/questions/questions.controller.ts`،
  `backend/src/test/cmq-answer-confirmation-race.test.ts`)
- **شروع هم‌زمان آزمون دیگر خطای «تضاد پایگاه داده» نمی‌دهد.** `AttemptsService.start` ابتدا
  وجودِ Attempt را می‌خواند و بعد درج می‌کرد؛ دو درخواست هم‌زمان (دوبار لمس، تلاش دوباره پس از
  پاسخِ کند) هر دو از خواندن عبور می‌کردند و دومی روی قید یکتای
  `attempts_assignment_student_uq` به خطای عمومی ۴۰۹ «این داده با یک محدودیت پایگاه داده در
  تضاد است» می‌رسید. اکنون درجِ بازنده همان پاسخِ برنده را می‌دهد (ادامه/انقضا/شرکت‌کردهٔ قبلی) و
  هیچ Attempt دومی ساخته نمی‌شود. (`backend/src/modules/attempts/attempts.service.ts`،
  `backend/src/test/attempt-start-race.test.ts`)
- **دانش‌آموز بدون کلاس معتبر از مسیرهای عملیاتی آزمون بیرون می‌ماند.** قاعدهٔ محصول ۷ تا پیش از
  این فقط در مسیرهای ساخت/ویرایش/ورود اعمال می‌شد؛ رکوردهای قدیمی با `classId = NULL` و
  عضویت‌های دارای کلاسِ آرشیوشده هنوز می‌توانستند از طریق تخصیصِ مستقیم به دانش‌آموز، فهرست
  آزمون‌ها را ببینند و آزمون را شروع کنند. مرز اکنون در `operationalContexts` تصمیم گرفته
  می‌شود و هر دو مسیر (فهرست و شروع) با کد `CLASS_REQUIRED` پاسخ می‌دهند. Attemptهای در حال
  اجرا دست‌نخورده می‌مانند تا کارِ نیمه‌تمام دانش‌آموز از بین نرود، و هیچ رکوردی حذف یا بازنویسی
  نمی‌شود. (`backend/src/modules/auth/student-identity.ts`، `backend/src/common/errors.ts`)
- **فهرست پاسخ‌برگ‌های معلم از N+1 خارج شد.** `listSubmissions` برای هر Attempt سه کوئری
  (دانش‌آموز، نمره، نتیجهٔ منتشرشده) می‌زد؛ آزمون ۶۰ نفره حدود ۱۸۰ کوئری در هر بازکردنِ فهرست
  تولید می‌کرد و `report()` هم همین مسیر را مصرف می‌کند. اکنون سه کوئری دسته‌ای است و خروجی
  دقیقاً همان ردیف‌ها با همان ترتیب و همان فیلدهاست.
  (`backend/src/modules/attempts/attempts.service.ts`)

### Added

- **صفحه‌بندی واقعی و ترتیب پایدار در فهرست‌های معلم.** `GET /workspaces/:id/students`،
  `/classes`، `/members`، `/workspaces/:id/exams` و `/workspaces/:workspaceId/assignments`
  پارامترهای `page`/`pageSize` را می‌پذیرند (سقف ۱۰۰) و پاسخ پاکت
  `{ items, total, page, pageSize, totalPages }` می‌دهند؛ بدون این پارامترها همان آرایهٔ قبلی
  برگردانده می‌شود (با سقف ۱۰۰۰ ردیف) تا هیچ کلاینت فعلی نشکند. ترتیبِ SQL تای‌بریکر `id` دارد،
  پس صفحه‌بندی ردیف تکراری یا جاافتاده ندارد. `exams` از ۱+۲N کوئری به ۹ کوئریِ ثابت رسید
  (۱۳۰ آزمون: ۲۶۶ کوئری → ۹). (`backend/src/common/pagination.ts`،
  `backend/src/modules/exams/exams.controller.ts`، `backend/src/modules/workspaces/workspaces.controller.ts`،
  `backend/src/test/teacher-list-pagination.test.ts`)
- **Exam Center دیگر ایندکس‌پذیر نیست.** `/robots.txt` واقعی (متنی، `Disallow: /`) در هر چهار
  سرور سرو می‌شود، هر پاسخ HTML و API هدر `X-Robots-Tag: noindex, nofollow` دارد،
  `/sitemap.xml` به‌جای HTMLِ SPA پاسخ ۴۰۴ واقعی می‌دهد و `index.html` هم متای robots دارد.
  پیش از این هیچ‌کدام وجود نداشت: `/robots.txt` روی nginx همان HTML اپ را برمی‌گرداند و
  صفحات احراز هویت‌شده قابل ایندکس بودند. (`backend/src/common/static-frontend.ts`،
  `backend/src/main.ts`، `deploy/nginx.conf`، `deploy/robots.txt`، `tools/build-frontend.mjs`،
  `tools/dev-server.mjs`، `index.html`، `tests/seo-indexation.test.js`، `docs/SEO-INDEXATION.md`)
- **زنجیرهٔ اعتماد انتشار: Pin کامل Actionها و اثباتِ امضاشدهٔ انتشار.** هر `uses:` سوم‌شخص به
  SHA کاملِ ۴۰ نویسه pin شد (تگ قابل جابه‌جایی است). `report.json` در ریشهٔ FTP قرار دارد و خودِ
  همان اعتبارنامهٔ FTP می‌تواند بنویسدش؛ به همین دلیل انتشار دیگر با آن اعلام نمی‌شود: مرحلهٔ
  تازهٔ «Prove the published commit from the signed host state» وضعیتِ امضاشدهٔ عامل میزبان
  (Ed25519، کلید بیرون از chroot) را می‌خواند و فقط وقتی سبز می‌شود که همان commit، همان
  `run/attempt` و نتیجهٔ applied/noop در آن ثبت شده باشد. هیچ Gateای حذف یا ضعیف نشد.
  (`tools/verify-deployed-state.mjs`، `.github/workflows/publish.yml`،
  `.github/workflows/ci.yml`، `tests/release-trust-chain.test.js`، `tests/ftps-release.test.js`)
- **آزمون‌های E2E روی API واقعی.** ۴۰ تست جریان معلم و دانش‌آموز و مرزهای منفی/امنیتی
  (CSRF، نشست منقضی، Workspace دیگر، Answer Key، دانش‌آموز بدون کلاس، شروع و ارسال هم‌زمان،
  نوع فایل غیرمجاز، رضایت عکس) روی سرورِ در حال اجرا؛ داده‌های ساختگی در پایان پاک و پاک‌شدنشان
  بررسی می‌شود. مخزن ابزار مرورگری ندارد، بنابراین این لایه API-level است و پوشش DOM ندارد.
  (`tests/e2e/`، `docs/E2E.md`، `npm run test:e2e`)
- **طرح اجراییِ پشتیبان‌گیری مستقل PostgreSQL.** رمزنگاری، نگهداری بیرون از `public_html`،
  Retention روزانه/هفتگی/ماهانه، RPO/RTO صریح (بدون PITR) و تمرینِ بازیابی روی دیتابیس
  دورانداختنی، همراه با جدول «چه چیزی از مخزن اثبات‌شدنی است و چه چیزی فقط از هاست».
  (`docs/BACKUP-RECOVERY.md`)

## Unreleased — آمادگی انتشار و بازیابی (عامل میزبان و Disaster Recovery)

### Added

- **شناسهٔ نسخهٔ عامل میزبان.** `apply-release.mjs --version` قرارداد نصب‌شده روی میزبان را
  به‌صورت JSON برمی‌گرداند (`version`، `manifestFormat: 2`، `stateFormat: 2`، اسکیمای
  provenance) بی‌آنکه به پیکربندی میزبان نیاز داشته باشد؛ پیش از این، تنها راهِ فهمیدن اینکه
  کدام نسخه روی هاست نصب است، خواندنِ خودِ فایل بود که با FTP ممکن نیست.
  (`deploy/cpanel/agent/apply-release.mjs`)
- **ابزار بررسی ایمنِ کلید انتشار.** `tools/release-key-id.mjs` برای یک کلید **عمومی** همان
  `keyId`ی را می‌دهد که بستهٔ منتشرشده در `provenance.keyId` حمل می‌کند و همان fingerprintی که
  `openssl` چاپ می‌کند، تا کلیدِ نصب‌شده روی هاست با کلیدِ ماشین مورداعتماد مقایسه شود. کلید
  خصوصی را عمداً رد می‌کند تا هیچ مقدار مشتق‌شده از راز چاپ نشود. (`tools/release-key-id.mjs`)
- **تست‌های آمادگی انتشار.** `tests/release-readiness.test.js` قرارداد format 2، شناسه و
  fingerprint کلید، رد کلید خصوصی/غیر‌Ed25519/غایب، نگهداری آرشیو پشتیبان روی Volume نام‌دار
  بیرون از درخت سرو‌شده، و تضمین آفلاین بودن مجموعه‌تست (هیچ تستی ماژول شبکه بار نمی‌کند، هیچ
  تست Backend آدرس مطلق صدا نمی‌زند، هیچ Job تستی در CI راز نمی‌گیرد) را تثبیت می‌کند.
- **آزمون ماندگاری آرشیو پس از بازسازی Container در CI.** آرشیو در Volume نوشته می‌شود، یک
  Container تازه روی همان Volume بالا می‌آید و بایت‌ها بازخوانی می‌شوند؛ assertion قبلی فقط
  «اعلام» Volume را بررسی می‌کرد. (`.github/workflows/ci.yml`)
- **مستندات اجرایی انتشار و بازیابی:** `docs/PRODUCTION-RELEASE-READINESS.md` (ماتریس آمادگی و
  موانع مالک)، `docs/HOST-AGENT-UPGRADE-CHECKLIST.md` (نسخهٔ لازم، مسیر نصب کلید بیرون از
  chroot، روش بررسی fingerprint، ارتقا و بازگشت) و `docs/DISASTER-RECOVERY-REHEARSAL.md`
  (تمرین بازیابی روی کپی ایزوله و روش اندازه‌گیری RTO با برگهٔ ثبت).

### Fixed

- **پنجرهٔ «عکس دانش‌آموز» دیگر متن را حرف‌به‌حرف نمی‌شکند و اسکرول افقی ندارد.** چک‌باکس
  رضایت با کمک‌تابع ورودیِ متنی ساخته می‌شد و کلاس `.input` می‌گرفت؛ در نتیجه تمام عرض ردیف را
  برمی‌داشت و جملهٔ رضایت را به ستونی ۴۷ پیکسلی با ارتفاع ۸۳۱ پیکسل می‌فشرد و از لبهٔ مودال
  بیرون می‌زد. چک‌باکس اکنون کلاس `photo-consent-box` دارد، جمله فضای باقی‌مانده را با
  `flex: 1; min-width: 0` می‌گیرد و ردیف در موبایل راست‌چین می‌ماند.
  (`src/ui/server-teacher.js`، `src/styles/app.css`، `tests/photo-dialog-layout.test.js`)
- **Migration Gate دیگر baseline معتبر را «ناشناخته» نمی‌خواند.** مرحلهٔ «Read and verify the
  deployed baseline» مقدار `BASELINE_PROBLEM` را با تبدیل newline به فاصله می‌ساخت، پس یک
  verification موفق (problem خالی) به‌صورت یک فاصله به گیت می‌رسید و `evaluateGate` آن را
  truthy می‌دید؛ نتیجه، پیام `the deployed baseline is unknown ( )` و مسدودشدن یک انتشار
  migration‌ناپذیر بود (اجرای `50107851916`). تصمیم baseline (شکل SHA، وجود object، fetch از
  origin، ancestor بودن و diff مسیرهای migration) به `tools/resolve-migration-baseline.mjs`
  منتقل شد؛ گیت هر دو ورودی را trim می‌کند، فاصله تنها «مشکل» نیست و هیچ پیامی با دلیل خالی
  ساخته نمی‌شود. شکست واقعی fetch یا diff همچنان گیت را با علت دقیق می‌بندد.

### Changed

- **مرحلهٔ ارتقای عامل میزبان در runbook به چک‌لیست مستقل ارجاع می‌دهد** و بخش‌های بازیابی
  فاجعه به سند تمرین وصل شده‌اند؛ هیچ Cron، Workflow یا انتشار واقعی در این مرحله اجرا نشد.
- **عامل میزبان کلید خصوصی را به‌عنوان لنگر اعتماد رد می‌کند.** اگر `release-signing.pub`
  اشتباهاً حاوی کلید خصوصی باشد، عامل در startup با exit `2` متوقف می‌شود؛ پیش از این
  `crypto.createPublicKey` نیمهٔ عمومی را از آن مشتق می‌کرد و رازِ امضا روی هاست می‌ماند.
  خروجی موردانتظار dry-run در چک‌لیست ارتقا هم با رفتار واقعی (سکوت و exit `0` وقتی چیزی در
  صف نیست) هم‌تراز شد.

## Unreleased — فرمول‌های ریاضی، ضریب پایایی و وضعیت ارائه‌دهندهٔ هوش مصنوعی

### Added

- **نمایش فرمول در همهٔ سطوح نتیجه و تصحیح (R3).** منابع فرمول هر سؤال از snapshot آزمون
  خوانده می‌شود و همراه پاسخ‌برگ در جزئیات نتیجهٔ منتشرشده، بازبینی نتیجه، برگهٔ تصحیح معلم و
  انتخاب‌گر سؤال برگردانده می‌شود؛ رابط کاربری آن‌ها را با همان کمکی که در ۱۱ سطح دیگر استفاده
  می‌شد (KaTeX) حروف‌چینی می‌کند. پاسخ‌برگی که پیش از این تغییر ذخیره شده هم فرمول‌هایش را از
  snapshot می‌گیرد، پس هیچ نتیجهٔ قدیمی خام نمی‌ماند. (`attempts.service.ts`،
  `src/ui/student.js`، `src/ui/server.js`، `src/ui/server-teacher.js`،
  `tests/formula-surfaces.test.js`)
- **ضریب پایایی آزمون (R4).** KR-20 برای سؤال‌های دوگانه و آلفای کرونباخ وقتی دست‌کم یک سؤال
  نمرهٔ جزئی دارد، با آستانهٔ مستند ۱۰ پاسخ‌برگ و ۳ سؤال واجد شرایط، حذف پاسخ‌برگ ناقص به‌جای
  پرکردن با صفر، و گارد واریانس صفر. زیر آستانه یا با واریانس صفر، پاسخ ساخت‌یافتهٔ
  «در دسترس نیست» با دلیل فارسی و شمارش واقعی برمی‌گردد، نه یک عدد. ضریب از همان نمونهٔ
  فیلترشدهٔ سایر اعداد ساخته می‌شود و کارت آن در صفحهٔ تحلیل آزمون، همراه بازهٔ تفسیر و
  هشدار «همسانی درونی، نه روایی» نمایش داده می‌شود. (`src/core/analytics.js`،
  `analytics.service.ts`، `docs/EXAM-ANALYTICS.md` §۳)
- **وضعیت فقط‌خواندنی ارائه‌دهندهٔ هوش مصنوعی (R5).** مسیر `GET /api/v1/admin/ai/status` برای
  مدیر کل: ارائه‌دهنده، مدل، مهلت پاسخ، پیکربندی‌شده یا نه، دو کلید سرور، تازه‌ترین موفقیت و
  خطای دفتر مصرف و دستهٔ آخرین خطا. هیچ کلید، هدر، بدنهٔ ارائه‌دهنده یا هویت معلم/دانش‌آموز
  برنمی‌گردد و هیچ درخواستی به ارائه‌دهنده فرستاده نمی‌شود؛ «سالم» فقط از موفقیت ۲۴ ساعت
  گذشته و بدون خطای جدیدتر نتیجه می‌شود. (`ai-status.service.ts`،
  `src/ui/super-admin-ai.js`، `docs/AI-GATEWAY.md`)

### Fixed

- **نمونهٔ پایایی: پاسخ‌برگ ناقص از نمونه حذف می‌شود، نه سؤال.** پیش از این، نبودِ نمرهٔ یک
  سؤال روی یک پاسخ‌برگ همان سؤال را برای همهٔ دانش‌آموزان از ضریب حذف می‌کرد. اکنون مجموعهٔ
  سؤال‌های واجد شرایط از snapshot آزمون و رکوردهای تصحیح ساخته می‌شود، پاسخ‌برگ ناقص از کل
  نمونه کنار می‌رود و همهٔ آرایه‌های نمره دقیقاً به همان پاسخ‌برگ‌ها اشاره می‌کنند. صفر نمرهٔ
  واقعی است و تنها نبودِ نمره گمشده به‌حساب می‌آید؛ سؤال دستی تنها با نمرهٔ معتبر روی همهٔ
  پاسخ‌برگ‌ها وارد ضریب می‌شود. (`reliability-sample.ts`، `analytics.service.ts`،
  `reliability-sample.unit.test.ts`، `analytics-reliability.test.ts`،
  `docs/EXAM-ANALYTICS.md` §۳)
- **استایل و فونت فرمول‌ها روی میزبان تک‌فرآیندی (cPanel/Passenger).** لایهٔ سرو فایل استاتیک
  مسیر `/src/vendor/` را رد می‌کرد، در حالی که صفحهٔ ساخته‌شده برگهٔ استایل و فونت‌های KaTeX را
  دقیقاً از همان مسیر می‌خواند؛ نتیجه، صفحهٔ بدون استایل فرمول بود. این مسیر مثل nginx عمومی شد
  و یک تست تضمین می‌کند هر برگهٔ استایلی که خود صفحه لینک می‌کند سرو شود.
  (`backend/src/common/static-frontend.ts`، `static-frontend.unit.test.ts`)

## Unreleased — بازیابی فاجعه، پشتیبان‌های قدیمی و پایش شِما

### Added

- **بازگردانی پشتیبان‌های قدیمی‌تر.** دیگر لازم نیست شِمای پشتیبان دقیقاً با شِمای فعلی یکی
  باشد. پیش از تعویض، پشتیبان در یک شِمای موقت جداگانه (`cmec_restore_<12 hex>`) بازسازی
  می‌شود: مهاجرت‌های همین مخزن تا نسخهٔ پشتیبان اجرا می‌شوند، داده در آن شِما بارگذاری
  می‌شود، مهاجرت‌های باقی‌مانده روی دادهٔ واقعی اجرا و نتیجه اعتبارسنجی می‌شود (هم‌نسخه بودن
  شِما، مرز کارگاه‌ها و مالکیت، ارجاع دارایی‌ها)، و سپس در همان تراکنش به شِمای زنده منتقل
  می‌شود. هر خطا کل تراکنش را برمی‌گرداند و پایگاه داده دست‌نخورده می‌ماند.
  (`backend/src/modules/backup/backup-restore-forward.ts`)
- **رد صریح پشتیبان ناسازگار.** پشتیبانِ نسخهٔ جدیدتر (`SCHEMA_AHEAD`)، نسخهٔ ناشناخته
  (`UNKNOWN_SCHEMA_VERSION`) و پایگاه داده‌ای که با نسخهٔ کد هم‌خوان نیست (`SCHEMA_NOT_CURRENT`)
  پیش از هر تغییری با پیام قابل‌اقدام رد می‌شوند؛ مسیر بازگشت به عقب وجود ندارد.
- **گزارش «حالت بازیابی» در پیش‌بررسی.** گفت‌وگوی بازیابی مدیر پیش از تأیید نشان می‌دهد
  بازیابی هم‌نسخه است یا با مهاجرت رو به جلو و چند مهاجرت انجام می‌شود.
- **پایش وضعیت شِما در مرکز سلامت.** گزارش سلامت حالا `current`، `pending`، `inconsistent`،
  `uninitialised` یا `unavailable` را جدا از اتصال پایگاه داده و بر اساس **نام** مهاجرت‌ها
  برمی‌گرداند؛ مهاجرت جامانده یا مهاجرت ناشناختهٔ ثبت‌شده در پایگاه داده پنهان نمی‌ماند.
- **پاک‌سازی خودکار شِمای موقت جامانده.** اگر بازیابی بین تعویض و پاک‌سازی متوقف شود،
  شِمای `cmec_restore_*` در شروع سرویس حذف می‌شود؛ شِمای مربوط به بازیابی در حال اجرا هرگز
  حذف نمی‌شود.
- **مستند `docs/DISASTER-RECOVERY-CHECKLIST.md`** و تست `backend/src/test/backup-restore-history.test.ts`.
- **جداسازی شِمای زنده در تمام مدت بازپخش.** ساختار شِمای `public` (جدول‌ها، ستون‌ها، محدودیت‌ها،
  ایندکس‌ها، توالی‌ها، تریگرها، enum‌ها و توابع) و شمارندهٔ ردیف‌های همان تراکنش پیش از بازپخش
  ثبت می‌شود و پس از **هر** مهاجرت بازپخش‌شده، پس از بارگذاری آرشیو و پس از هر مهاجرت رو به
  جلو دوباره مقایسه می‌شود؛ هر اختلاف با نام مهاجرت و نام شیء بازیابی را متوقف می‌کند و چون
  همه‌چیز در یک تراکنش است چیزی ثبت نمی‌شود. اثر انگشت هر تابع، **تعریف** آن است نه فقط امضایش،
  پس تغییر بدنه یا تنظیمات یک تابع زنده هم دیده می‌شود. افزونه‌ای که به‌اشتباه داخل شِمای موقت
  نصب شود پیش از بارگذاری رد می‌شود، و اگر پایگاه داده شمارندهٔ ردیف جمع نکند (`track_counts`
  خاموش) بازیابی پیش از هر تغییری رد می‌شود تا گاردِ نیمه‌کاره اجرا نشود.
  (`backup-restore-forward.ts`: `schemaState`، `assertLiveSchemaUntouched`،
  `assertRowCountersEnabled`، `extensionsInSchema`)
- **برابری شِما با جزئیات، نه فقط نام.** نوع داده، nullability، identity/generated، پیش‌فرض‌ها،
  کلیدها و محدودیت‌ها (با تعریف)، ایندکس‌ها، توالی‌ها و تریگرها مقایسه می‌شوند و اختلاف‌های
  بازدارنده از اختلاف‌هایی که شِمای زنده هنگام ارتقا اعمال می‌کند جدا گزارش می‌شوند.
  (`compareSchemas`)
- **ایمنی ارتقا.** اگر `TRUNCATE … CASCADE` به جدولی بیرون از مجموعهٔ بازیابی برسد (تاریخچهٔ
  پشتیبان، جدول مهاجرت‌ها) رد می‌شود؛ شمارش جدول‌های حفظ‌شده پیش و پس مقایسه می‌شود؛ و توالی
  هر ستون بازیابی‌شده پس از کپی به بالاتر از بزرگ‌ترین شناسهٔ بازیابی‌شده منتقل می‌شود.
  همین دو تضمین — کاسکید بیرون از مجموعه و ثابت‌ماندن جدول‌های حفظ‌شده — در مسیر بازیابی
  هم‌نسخه هم اعمال می‌شود، چون آن مسیر هم `TRUNCATE … CASCADE` اجرا می‌کند.
  (`promoteStaging`، `restoreArchiveInto`، `cascadeExtraTables`، `resyncSequences`)
- **اعتبارسنجی رجیستری مهاجرت‌ها.** مهر زمانی تکراری یا ناموجود، کلاس تکراری، ترتیب ناسازگار با
  مهر زمانی و ناسازگاری فهرست ثبت‌شده با فایل‌های موجود، بازیابی را پیش از هر تغییری متوقف
  می‌کند. (`registeredMigrations`)
- **تست‌های `backend/src/test/backup-restore-isolation.test.ts` و
  `backend/src/test/migration-isolation.test.ts`**: اثبات این‌که بازپخش کامل مهاجرت‌ها و ارتقا،
  شِمای زنده را تغییر نمی‌دهد؛ مهاجرتی که به شیء زنده برسد با نام خودش رد می‌شود؛ و هیچ
  مهاجرت ثبت‌شده‌ای شیئی را که بازپخش نساخته است صدا نمی‌زند. اثبات ثابت مقصد جدولی
  ایندکس‌ها و تریگرها را هم بررسی می‌کند و شناسهٔ نقل‌قول‌شده یا هر شکلی را که نتواند دنبال
  کند، به‌جای نادیده‌گرفتن رد می‌کند. تست‌ها تغییر بدنهٔ یک تابع زنده، خاموش‌بودن
  `track_counts`، و رد کاسکید و تغییر جدول‌های حفظ‌شده در بازیابی هم‌نسخه را هم پوشش می‌دهند.

### Fixed

- **خرابی متن چندبایتی هنگام خواندن آرشیو.** اگر مرز یک بستهٔ رمزگشایی وسط یک نویسهٔ
  چندبایتی (فارسی یا ایموجی) می‌افتاد، آن نویسه به دو نویسهٔ جانشین تبدیل می‌شد و ردیف با
  متن خراب بازیابی می‌شد. خواندن آرشیو اکنون از `StringDecoder` استفاده می‌کند و نویسهٔ
  ناقص را تا بستهٔ بعدی نگه می‌دارد. (`backup.crypto.ts`)

### Changed

- **متن راهنمای بازیابی در پنل مدیر پلتفرم** روشن می‌کند که پشتیبان قدیمی‌تر پیش از تعویض
  به‌صورت خودکار با مهاجرت‌ها به‌روز می‌شود.
- **پیام‌های خطای بازیابی** برای مهاجرت ناموفق، نقض مرز کارگاه‌ها و خالی‌شدن جدول، کد و
  متن فارسی جداگانه دارند.
- **گزارش بازیابی** سه شمارندهٔ تازه دارد: `schemaColumnsCompared`، `schemaObjectsCompared` و
  `schemaReportedDifferences`، تا کارگزار بداند مقایسهٔ شِما چه چیزی را پوشش داده است.

### Notes

- **هیچ محیطی جز سندباکس محلی لمس نشد.** هیچ پایگاه دادهٔ تولید، حساب FTP، کرون یا سرویس
  میزبان در این مرحله خوانده یا تغییر داده نشد. بازآزمایی واقعی روی نسخه‌ای از دادهٔ تولید
  و اندازه‌گیری RTO همچنان کار عملیاتی باقی‌مانده است.

## Unreleased — داشبورد تحلیل حرفه‌ای آزمون

### Added

- **داشبورد تحلیل آزمون (`#/analytics`).** صفحهٔ تازهٔ معلم با فیلتر آزمون، کلاس، درس و
  بازهٔ تاریخ؛ کارت‌های خلاصه، نمودار ستونی توزیع درصد نمره‌ها، حلقهٔ مشارکت، نمودار روند
  کلاس، عملکرد هر کلاس، ماتریس درست/نادرست دانش‌آموزان در هر سؤال، کارت تحلیل هر سؤال،
  فهرست فردی دانش‌آموزان و پیشنهاد تدریس جلسهٔ آینده. همهٔ نمودارها SVG درون‌خطی و بدون
  کتابخانهٔ اضافه، راست‌به‌چپ و واکنش‌گرا.
- **تحلیل کلاس.** میانگین، میانه، بیشترین، کمترین و انحراف معیار درصد نمره‌ها، توزیع در پنج
  بازهٔ درصدی، درصد مشارکت و تعداد شرکت‌کنندگان، عملکرد تفکیک‌شدهٔ هر کلاس و مقایسه با
  آزمون‌های قبلی همان کلاس با نمایش پیشرفت یا افت.
- **تحلیل سؤال‌به‌سؤال.** تعداد پاسخ درست، نادرست و بی‌پاسخ، درصد پاسخ صحیح، میانگین نمرهٔ
  هر سؤال، فراوانی گزینه‌ها و گزینه‌های اشتباه پرتکرار، سطح دشواری، شاخص تمایز و نشانهٔ
  احتمالی ابهام (فقط با شواهد: گزینهٔ منحرف پرجذب یا تمایز ناچیز).
- **اتصال سؤال به taxonomy.** پایه، رشته، درس، فصل و مبحث هر سؤال از snapshot همان پاسخ‌برگ
  خوانده می‌شود، پس ویرایش بانک سؤال تحلیل گذشته را تغییر نمی‌دهد.
- **تحلیل فردی دانش‌آموز.** نمره، درصد، رتبه، نقاط قوت و ضعف بر اساس پاسخ‌های واقعی، مباحث
  مشکل‌دار، مقایسه با سابقهٔ خود دانش‌آموز و پنجرهٔ جزئیات پاسخ‌ها همراه کلید (فقط برای معلم
  همان فضای کاری).
- **پیشنهاد تدریس داده‌محور.** فقط از مبحث‌هایی که نمونهٔ کافی (دست‌کم ۳ پاسخ) و دقت زیر ۷۵٪
  دارند؛ همراه متن اقدام متناسب و فهرست صریح محدودیت‌ها (نمونهٔ کم، taxonomy ناقص، تصحیح دستی
  در انتظار، بدون داده). هیچ توصیهٔ عمومی بدون پشتوانهٔ داده ساخته نمی‌شود.
- **API تحلیل.** `GET /api/v1/analytics/exams/:examId` و
  `GET /api/v1/analytics/exams/:examId/students/:studentId`؛ فقط معلم عضو همان فضای کاری،
  فقط خواندنی، و فقط بر پایهٔ پاسخ‌برگ‌های ارسال‌شده/منقضی.
- **ماژول مشترک `src/core/analytics.js`.** محاسبات آماری یک منبع حقیقت برای API و رابط
  کاربری؛ سرور اعداد را تولید می‌کند و صفحه فقط نمایش می‌دهد.
- **مستند `docs/EXAM-ANALYTICS.md`** و تست‌های `tests/analytics.test.js` و
  `backend/src/test/analytics.test.ts`.

### Changed

- **صفحهٔ «نتایج و تصحیح» دست‌نخورده ماند**؛ تحلیل تازه در صفحهٔ مستقل ارائه می‌شود و هیچ
  قابلیت موجودی بازنویسی نشد.
- **فیلترهای تحلیل روی همهٔ بخش‌ها اثر می‌گذارند.** بازهٔ تاریخ یا کلاس انتخابی، پاسخ‌برگ را
  از میانگین، توزیع، تحلیل سؤال، تحلیل فردی و پیشنهاد تدریس همزمان حذف می‌کند.

### Notes

- **هیچ داده‌ای بازنویسی یا حذف نشد.** مسیرهای تحلیل فقط خواندنی‌اند؛ تست سرتاسری تأیید
  می‌کند که snapshot منتشرشده و رکوردهای تصحیح پس از فراخوانی تحلیل بیتغییر می‌مانند.

## Unreleased — بانک بازی همکاران و تشخیص محتوای تکراری

### Added

- **بانک بازی همکاران.** بازی منتشرشدهٔ یک معلم با «اشتراک در بانک» برای
  دیگران قابل مشاهده می‌شود و در فهرست بازی‌ها کنار بازی‌های خود معلم می‌آید؛
  جست‌وجو و فیلتر بر اساس عنوان، پایه، درس، فصل، موضوع، نوع بازی، فرمت، سطح و
  وضعیت، و نام سازنده روی هر کارت نمایش داده می‌شود (فقط نام نمایشی، بدون
  شناسه یا ایمیل).
- **پیش‌نمایش و دریافت نسخهٔ مستقل.** هر معلم می‌تواند بازی بانک را پیش از
  دریافت اجرا کند و سپس آن را به‌صورت کپی مستقل در فضای کاری خود دریافت کند؛
  ویرایش کپی اصل را تغییر نمی‌دهد و تغییر اصل هم کپی را. منشأ و شمارهٔ نسخهٔ
  دریافتی روی کارت می‌ماند.
- **انتشار نسخهٔ تازه و به‌روزرسانی با تأیید دریافت‌کننده.** سازنده می‌تواند
  ویرایش تازهٔ بازی منتشرشده را به‌عنوان نسخهٔ بعدی منتشر کند؛ دریافت‌کنندگان
  اطلاع می‌گیرند و فقط با پذیرش خودشان نسخهٔ تازه جایگزین می‌شود. رد کردن، کپی
  فعلی را دست‌نخورده نگه می‌دارد.
- **تشخیص محتوای تکراری برای سؤال، آزمون و بازی.** هنگام انتشار، محتوا با
  بانک عمومی همان نوع مقایسه می‌شود: نسخهٔ کاملاً یکسان از فهرست عمومی خارج
  می‌شود و به نسخهٔ اصلی ارجاع می‌دهد (بدون حذف یا ادغام، با حفظ مالک و
  سوابق)، و نسخهٔ مشابه فقط برای بررسی گزارش می‌شود. یافته‌ها در جدول
  `content_duplicates` با معیار، امتیاز و زمان ثبت می‌شوند و مدیر پلتفرم
  می‌تواند فهرست، بازبینی و اسکن محتوای قدیمی را اجرا کند.
- **مهاجرت `1700000002200-SharedGameBankDedup`.** ستون‌های افزایشی
  `publication_state`، `content_hash` و ارجاع به نسخهٔ اصلی روی بازی، آزمون
  اشتراکی و سؤال، جدول‌های `game_versions`، `game_imports`، `game_updates` و
  `content_duplicates`. همهٔ ردیف‌های موجود `active` می‌مانند و هیچ سابقه‌ای
  بازنویسی یا حذف نمی‌شود.

### Changed

- **تغییر بازی هرگز تخصیص‌ها و نتایج قبلی را عوض نمی‌کند.** تخصیص‌ها تصویر
  لحظهٔ تخصیص را نگه می‌دارند؛ ویرایش، انتشار نسخهٔ تازه، دریافت کپی یا پذیرش
  به‌روزرسانی به تخصیص، تلاش، امتیاز و گزارش قبلی دست نمی‌زند.
- **پیش‌نمایش بازی بانک از نسخهٔ منتشرشدهٔ همان لحظه اجرا می‌شود**، نه از
  ویرایش‌های ذخیره‌نشدهٔ سازنده.

## Unreleased — شاخه، رشته و دروس رسمی برنامهٔ درسی

### Added

- **یک منبع مشترک برای برنامهٔ درسی.** پایه‌ها، شاخه‌ها، رشته‌ها و درس‌های رسمی
  هر رشته در `src/core/curriculum.js` تعریف می‌شوند و تنظیمات دروس، بانک سؤال و
  آزمون‌ساز همه از همان فهرست می‌خوانند؛ پس درسی که در تنظیمات هست از بانک سؤال
  هم غایب نمی‌شود.
- **انتخاب شاخه و رشته در پایه‌های دهم تا دوازدهم.** نخست شاخه (نظری، فنی و
  حرفه‌ای، کاردانش) و سپس رشته انتخاب می‌شود و فهرست درس دقیقاً درس‌های رسمی همان
  رشته است. مهاجرت `1700000002000-CurriculumFields` این طبقه‌بندی را در سرور
  نگه می‌دارد و تاکسونومی سمت سرور هم شاخه/رشته را برمی‌گرداند.
- **مبحث‌های رسمی درس‌ها.** بخش‌هایی مانند «ستایش» و «نیایش» در فارسی به‌عنوان
  مبحث پیشنهاد می‌شوند؛ معلم همچنان می‌تواند مبحث تازه بسازد.
- **دروس هر رشته به تفکیک شاخه.** سه رشتهٔ هم‌نام («طراحی و دوخت»، «معماری داخلی»،
  «نقاشی») در فنی و حرفه‌ای و کاردانش درس‌های متفاوتی دارند؛ مهاجرت
  `1700000002100-CurriculumFieldSubjectsBranch` فهرست هر رشته را با کلید
  (شاخه، رشته) می‌سازد تا هر شاخه فقط درس‌های رسمی خودش را ببیند.

### Changed

- **فصل آزاد است.** فصل یک ورودی متنی با پیشنهاد است، نه فهرست بسته؛ شمارهٔ فصل
  یا نام آن هر دو پذیرفته می‌شود.
- **شمارهٔ گزینه‌ها از ۱.** گزینه‌های سؤال، کلید پاسخ و اجرای آزمون همه از ۱
  شماره می‌دهند.

### Fixed

- پیشنهادهای «مبحث» در فرم سؤال رندر نمی‌شد و فهرست همیشه خالی می‌ماند؛ حالا
  مبحث‌های درس انتخاب‌شده نمایش داده می‌شوند.
- **شاخه و رشته در فرم سؤال ذخیره نمی‌شد.** فرم بانک سؤال این دو مقدار را در
  درخواست نمی‌فرستاد و فیلترها هم آن‌ها را اعمال نمی‌کردند؛ حالا سؤال با شاخه و
  رشته ذخیره و با همان‌ها فیلتر می‌شود.
- **کلید پاسخ در ویرایش سؤال جابه‌جا می‌شد.** فهرست «گزینهٔ صحیح» پیش از رندر
  گزینه‌ها مقدار نداشت و به گزینهٔ ۱ برمی‌گشت؛ حالا ایندکس ذخیره‌شده حفظ می‌شود.
- **دروس یک رشتهٔ هم‌نام با شاخهٔ دیگر قاطی می‌شد.** درس‌های رشته‌ای که نامش در دو
  شاخه هست دیگر با فهرست شاخهٔ دیگر نمایش داده نمی‌شود.

## Unreleased — پروفایل دانش‌آموز و قواعد عضویت کلاس‌محور

### Added

- **پروفایل دانش‌آموز برای معلم.** `GET /students/:id/profile` شکل همان فهرست را
  با نام کلاس، نام فضای کاری و یک خلاصهٔ تحصیلی (تعداد تلاش، تحویل‌شده، تصحیح‌شده،
  میانگین درصد و آخرین تلاش) برمی‌گرداند. خواندن برای هر عضو فضای کاری (از جمله
  دستیار) مجاز است و برای معلم فضای کاری دیگر `403` می‌شود.
- **عکس دانش‌آموز خصوصی می‌ماند.** مسیر `GET /students/:id/photo` با عضویت فعال
  خوانده می‌شود و آپلود/حذف آن فقط با نقش مدیر/معلم انجام می‌شود؛ هیچ نشانی
  عمومی یا قابل اشتراکی برای تصویر وجود ندارد.
- **محدودیت سراسری کد ملی میان نقش‌ها.** کد ملی یک دانش‌آموز که روی حساب معلم
  ثبت شده باشد هم مانع ثبت می‌شود؛ هم در ساخت دانش‌آموز، هم در ورود گروهی و هم
  در تغییر کد ملی، با پیام خنثی و بدون افشای صاحب کد.

### Changed

- **هر عضویت کلاس دارد.** ساخت دعوت‌نامه کلاس را می‌گیرد (یا تنها کلاس فعال را
  به‌طور خودکار انتخاب می‌کند) و با چند کلاس فعال بدون `classId` پاسخ `422`
  می‌دهد؛ تأیید درخواست هم همان قاعده را دوباره اعمال می‌کند.
- **غیرفعال‌سازی حساب، حذف عضویت نیست.** `PATCH /students/:id` با
  `status: "inactive"` عضویت را `inactive` نگه می‌دارد تا همان معلم بتواند حساب
  را دوباره فعال کند؛ حذف عضویت (`DELETE`) همچنان `removed` است و فقط با
  دعوت‌نامهٔ تازه برمی‌گردد. حساب سراسری تنها وقتی غیرفعال می‌شود که هیچ عضویت
  فعال دیگری نماند، پس دانش‌آموز مشترک برای معلم دیگر فعال می‌ماند.
- مهاجرت `1700000001900-EnrollmentInactiveStatus` دامنهٔ وضعیت عضویت را با
  `inactive` گسترش می‌دهد (بدون بازنویسی هیچ ردیف موجود).

## Unreleased — پروفایل حرفه‌ای معلم و صفحه عمومی سازنده

### Added

- **پروفایل حرفه‌ای معلم.** نام نمایشی، نام کاربری، استان و شهر، مدرسه و عنوان شغلی،
  پایه‌ها و درس‌های تدریس‌شده، معرفی کوتاه، تخصص‌ها و راه ارتباطی پشتیبانی، همه از یک
  بخش تنظیمات قابل ویرایش و ذخیره‌اند. تکمیل هویت (نام، نام خانوادگی، کد ملی، تلفن) همان
  شرط باز شدن فضای کاری است و بقیه اطلاعات حرفه‌ای اختیاری‌اند؛ هر فیلد که فرستاده نشود
  مقدار قبلی خود را نگه می‌دارد.
- **عکس پروفایل معلم** با همان سیاست سخت‌گیرانهٔ عکس دانش‌آموز: مرورگر تصویر را پیش از
  ارسال به نسخهٔ مربعی ۵۱۲ پیکسلی برش می‌دهد و سرور فقط همان یک نسخه را به‌صورت خصوصی
  ذخیره می‌کند (فایل اصلی نگه داشته نمی‌شود)؛ نوع واقعی تصویر از ساختار بایت‌ها خوانده
  می‌شود (نه از MIME کلاینت)، سقف هر فایل ۵ مگابایت و سقف بدنهٔ همین مسیر ۸ مگابایت است.
- **صفحهٔ عمومی سازنده** روی مسیر `/c/{slug}`: نام نمایشی، تیتر، معرفی، تخصص‌ها، پایه‌ها،
  درس‌ها، عکس و محتوای منتشرشده. نام واقعی، کد ملی، تلفن و ایمیل خصوصی، مدرسه، شهر،
  فضای کاری و داده‌های دانش‌آموزان هرگز در این پاسخ نیستند؛ راه ارتباطی فقط وقتی منتشر
  می‌شود که معلم آن را عمومی کرده باشد.
- **مدیریت محتوای سازنده:** ساخت، ویرایش، انتشار، لغو انتشار و حذف محتوا (آزمون، بازی،
  یادداشت) با بررسی مالکیت در سرور و رویدادهای حسابرسی
  `creator.content.published` / `creator.content.unpublished`.

### Changed

- صفحهٔ تنظیمات معلم اکنون کارت «پروفایل حرفه‌ای» و بخش «صفحهٔ عمومی و محتوا» را در
  کنار هم دارد؛ فعال/غیرفعال کردن صفحه، انتخاب نشانی، تیتر عمومی و مدیریت انتشار
  محتوا از همان‌جا انجام می‌شود.
- قراردادهای API برای این مسیرها در `docs/API-CONTRACTS.md` (§۸ و §۹) مستند شد.

## Unreleased — نسخه‌بندی آزمون و جایگزینی با تأیید معلم

### Added

- **Exam versioning in the Shared Exam Bank.** Every publication is an immutable, numbered
  version with its own frozen snapshot (questions, order, options, answer keys, points,
  duration, settings). Version 1 is the first publication; each deliberate re-publish creates
  the next number and never rewrites an older one. See `docs/EXAM-VERSIONING.md`.
- **Version history and comparison for the designer:** publication date, question/score
  totals, how many workspaces received and accepted each version, a preview of any older
  version, and a content-based comparison (added, removed, modified, reordered) with Persian
  labels and visual markers.
- **Per-workspace update notices.** A new version notifies each workspace that already holds a
  copy, with the exam title, designer name, previous and new version, publication date, and
  the four actions: preview, compare, accept, dismiss («فعلاً نمی‌پذیرم»).
- **Approved replacement.** Accepting builds a new independent draft in the receiving
  workspace, linked to the copy it supersedes; the previous copy, its assignments, attempts,
  answers, grades, reports and student snapshots are never modified. Accepting never assigns
  or publishes anything by itself.
- Audit events `exam.bank_version_published`, `exam.bank_publish_unchanged`,
  `exam.shared_update_accepted` and `exam.shared_update_declined`.

### Changed

- Re-publishing an exam to the bank now publishes a **new version** instead of overwriting the
  entry. An identical re-publish (same content and metadata) creates no version, so repeated
  clicks, retries and concurrent requests stay idempotent.
- A re-publish that omits a metadata field keeps the value the entry already published.
- The exam payload reports `sourceSharedExamId` and `supersedesExamId`.

### Fixed

- **A positional shift is no longer reported as a reordering.** Adding or removing a question
  moves every later question one place; the comparison now reports a reordering only when the
  relative order of the questions both versions share actually changed.
- **A notice's decision is definitive under concurrent requests.** Accept and decline share the
  same row lock and transaction and write the status only while it is `pending`, so a rejection
  can no longer overwrite an acceptance that already built a successor copy, and a repeated
  rejection records one decision and one audit event.

### Database

- Additive, reversible migration `1700000001600-SharedExamVersioning`: tables
  `shared_exam_versions` and `shared_exam_updates`, plus nullable columns on `shared_exams`,
  `shared_exam_imports` and `exams`. Existing publications are backfilled as version 1 from the
  snapshot they already froze; no existing row is dropped or rewritten.

## 3.0.1 (matching answer-key and membership fixes) — 2026-12-16

Patch release built from the 3.0.0 tree plus PRs #101, #102, #103, #104 and #106. The published
3.0.0 artifacts, their ZIP, standalone HTML and SHA-256 manifest are **not** touched: the fixes
ship as new 3.0.1 artifacts and nothing was deployed or released.

### Fixed

- **Exam matching never discloses the pairing.** Each right-column item carries its own
  `rightId`, independent of the pair id, and the frozen snapshot always ships the right column in
  an order in which no item sits next to the left row it answers — including when `shuffleRight`
  is off. Grading accepts only a valid right-column id, so an answer that echoes pair ids scores
  nothing. Attempts and snapshots stored before the change keep grading by pair id.
- **Game matching uses its own right ids.** A game snapshot gives every pair a unique opaque
  `rightId` that is never a pair id; the student snapshot exposes the right column keyed by that
  id only, so neither the payload nor its order reveals the answer. Older snapshots without a
  `rightId` stay compatible, and the teacher's answer review reads the same ids it grades by.
- **The offline exam warns before it starts.** Starting an offline attempt first shows a dialog
  that names the graded question types and states that the answer key is readable in the browser
  and in `localStorage` (DevTools). Declining creates no attempt; confirming starts exactly one.
  Resuming an existing attempt is unaffected.
- **A removed membership stays removed.** The legacy single-workspace pointer no longer
  re-activates a `removed` membership, the student's account and their memberships in other
  workspaces survive the removal, and `docs/BACKUP-RECOVERY.md` now describes what a historical
  restore does to a removed membership exactly as the import implements it.

### Added

- **The photo pipeline runs on the server.** An upload is validated from its real bytes and then
  decoded and re-encoded: a 512×512 WebP square for the profile, the student list and the mobile
  avatar, plus a bounded (≤1600 px) full-frame reference copy. EXIF, GPS, XMP and ICC blocks are
  dropped, the EXIF orientation is applied to the pixels first, the aspect ratio is preserved
  (centre crop for the square, `inside` shrink for the reference), and both stored files are
  capped at 512 KB — so a 24-megapixel phone photo never reaches the database. A file that passes
  the header check but cannot be decoded is refused and nothing is stored.
  (`backend/src/modules/workspaces/student-photo-codec.ts`)
- **The student profile reports its own states.** The profile dialog shows a skeleton while it
  loads, an error with a retry action when it fails, a dashed placeholder when there is no photo,
  and a state line under the preview that names what is stored; the photo dialog keeps the chosen
  image visible when a save fails so the teacher can retry. The layout stacks on a phone and sits
  beside the details on a wide screen. (`src/ui/server-teacher.js`, `src/styles/app.css`)

### Security

- **The local offline preview is closed on the served site.** The production build marks its page
  with `data-runtime="server"`, and on such a page the client-only workspace has no entry point at
  all: no sign-in link, no offline-screen button, no `CM.app.startLocal` global, no demo callback
  passed to the server workspace, and the internal workspace renderer refuses to run. The
  standalone offline artifact keeps the workspace it exists for. (`src/core/runtime.js`,
  `src/ui/app.js`, `src/ui/server.js`, `src/ui/shell.js`, `tools/build-frontend.mjs`)

### Changed

- The photo upload contract is now `PUT /students/{id}/photo` with `{ original: { data } }` only:
  the browser no longer fabricates a "standardized" copy with a canvas, because the server would
  have to trust it. A `standardized` part from an older client is accepted and ignored.
  (`docs/API-CONTRACTS.md`)
- Version 3.0.1 in `package.json`, `package-lock.json`, `backend/package.json`,
  `backend/package-lock.json`, `backend/src/version.ts` and `src/core/version.js`.
- New release artifacts built from this tree: `dist/Xdars_v3.0.1.html` and
  `dist/xdars-3.0.1.zip`, with `docs/RELEASE-3.0.1-SHA256SUMS` and `docs/RELEASE-3.0.1.md`.
  `tests/release-hashes-3.0.1.test.js` pins the new pair and re-checks that both published 3.0.0
  files still hash to their own manifest.
- `tools/package-release.mjs` no longer packs the current release's own SHA-256 manifest into the
  ZIP: a manifest inside the archive could only carry a stale hash of that archive. The external
  `docs/RELEASE-3.0.1-SHA256SUMS` records both artifact hashes, and
  `tests/release-hashes-3.0.1.test.js` pins the rule.
- `tools/github-release.mjs` still lists only 3.0.0: publishing a GitHub Release is a separate,
  owner-approved step and this release does not add itself to that gate.

## 3.0.0 (global student identity and production release) — 2026-12-07

### Added

- **Global student identity.** A student is one person across Xdars, not one row per teacher:
  sign-in is national code + password, the national code is stored only as an HMAC-SHA256
  lookup value plus AES-256-GCM ciphertext and its last four digits, and one account can hold
  memberships in several teachers' workspaces. Existing accounts keep working: the legacy
  workspace/class/code columns stay and are backfilled into `student_enrollments`.
- **Multi-workspace memberships** (`student_enrollments`) with an explicit decision per
  request: `active`, `pending`, `rejected` or `removed`. A pending request never grants access.
- **Invitations** (`student_invites`): an expiring, single-purpose code a teacher issues.
- **Teacher approval workflow:** a new teacher registers as `pending` and cannot sign in until
  the super admin approves; a rejection carries a reason the teacher can read.
- **Super admin panel** for the platform overview, teacher approval/rejection/suspension/
  reactivation, and student search by masked national code.
- **Server workspace backup version 2:** memberships are exported and restored, including
  students who belong to a workspace only through `student_enrollments`.
- **Shared sign-in throttling** in PostgreSQL (`auth_rate_limits`), so two API instances see the
  same window instead of each allowing a full set of attempts.

### Changed

- **One super admin, enforced by the database.** A partial unique index refuses a second
  platform admin; the migration aborts instead of silently demoting an account when a database
  already contains more than one.
- **Workspace access is scoped to the principal** in every controller: a teacher cannot read
  another teacher's exams, answers, grades, question bank or students.
- Version 3.0.0 in `package.json`, `backend/package.json`, the lockfile, `src/core/version.js`
  and the API's `APP_VERSION`.
- Release artifacts rebuilt from this source: `dist/Xdars_v3.0.0.html` and
  `dist/xdars-3.0.0.zip`. The 2.2.1 artifacts were removed because they did not contain the
  version 2 backup logic and would have been shipped by mistake; 3.0.0 supersedes them.
  The older 2.0.0/2.2.0 files in `dist/` are untouched history and are not release candidates.

### Security

- The national code is never written in clear text to the database, a log or a backup; only its
  HMAC, its ciphertext and the last four digits are stored.
- **Persian, Arabic and ASCII digits, spaces and separators normalize to one identity**, so a
  rate limit cannot be multiplied by re-typing the same code in another digit script.
- The sign-in limiter is keyed by the HMAC of the national code, never by the code itself.
- An invalid code and a wrong password answer identically, so sign-in never reveals whether a
  national code exists.
- A production instance **refuses to start without `NATIONAL_CODE_HMAC_KEY` and
  `NATIONAL_CODE_ENC_KEY`** (at least 32 characters each) instead of booting and then failing
  every student sign-in with a 500.
- A backup can never reintroduce identity secrets: import rebuilds student rows from a
  whitelist and always writes both secret columns as `NULL`.
- A backup cannot restore a shared or published question state; restored questions are private.

### Operations

- Added `docs/PRODUCTION-DEPLOYMENT.md`, `docs/ENVIRONMENT-VARIABLES.md`,
  `docs/BACKUP-RECOVERY.md`, `docs/ROLLBACK.md` and `docs/RELEASE-3.0.0.md`; rewrote
  `docs/MIGRATION.md` around the real server migrations and corrected
  `docs/KNOWN-LIMITATIONS.md`, which still described a build without a backend.
- Migrations `1700000001200-AccountsAndIdentity` and `1700000001300-EnrollmentDecision` were
  cycled up → down → up on an isolated database holding sample workspaces, students, exams,
  attempts and results: every row survived, the backfill matched the legacy columns, and the
  documented rollback preconditions behaved as stated.

### Changed (interface and dashboard)

- **New brand identity and design system.** The interface follows the official Xdars
  violet–magenta identity on a light, calm surface: shared colour, type, spacing, radius,
  shadow and state tokens; restyled buttons, forms, tables, badges, notices, modals, toasts,
  loading and empty states; a deep-violet sidebar with an active-item accent; and the official
  logo in the sidebar, drawer, sign-in screens and student header. No workflow, route, API or
  stored-data shape changed. See [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md).
- **New dashboard** in both the standalone and the server workspace: a welcome hero with the
  workspace's real counters, recent exams, recent submissions, the focused pending-grading
  action and the everyday shortcuts. Every figure comes from stored records — no sample data.
- **Print styles** drop navigation and actions so reports and result sheets print cleanly.

### Fixed (interface and dashboard)

- **Readable answers for teachers and students.** A stored answer kept its machine value (an
  option index, a boolean, a pair map), so the grading screen showed `2`/`true` and the
  released result showed raw JSON. The API now projects the wording the student saw (option
  text, درست/نادرست, matched pairs, Persian digits) for the grading screen, the released
  result and results released before this change.
- **True/false answer key in the teacher preview** showed `false`/`true`; it now shows
  درست/نادرست.
- **CMQ import keeps the PDF score exactly.** A score stated in the package is no longer
  rounded to two decimals, clamped or reset to 1 anywhere on its way from the package to the
  question bank and the exam; `exam_questions.points` is stored as an unconstrained `numeric`
  so the database keeps every decimal digit and does not round it either. A missing score
  (`SCORE_MISSING`) and an unusable one (`SCORE_INVALID`) are reported separately, and neither
  is replaced silently: the import screen shows the value, its state and an editable field.
- **The builder's live total follows every score edit.** Changing one question's points now
  refreshes the total immediately, and the panel, the publish table and the stored values
  agree.
- **A rejected question no longer leaves a half-created exam.** The exam and its questions are
  validated first and written in one transaction, so an invalid score or a foreign question id
  cannot leave an empty draft behind.
- **Zero-point questions are rejected** by the API (and by the builder), so a question can no
  longer silently disappear from the exam total.
- The dashboard's **آزمون جدید** button opens the builder instead of only changing pages.

### Added (interface and dashboard)

- **Score panel in the exam builder:** the total is shown live against the default total of
  20, and **پیشنهاد تقسیم بارم** applies an even split only when the teacher asks for it.
- **Score-table confirmation before publishing:** every question, its type and its points are
  listed with the total, and a mismatch with 20 is stated explicitly.
- **Draft preview:** `GET /api/v1/exams/:id/preview` builds a preview from the current
  questions when the exam is not published yet, and the exam list offers پیش‌نمایش for drafts.
- **AI score suggestion for questions without a score:** the CMQ import screen asks the
  existing AI gateway for a suggested score from the question's type, difficulty and expected
  answer. The suggestion only fills the field as «پیشنهادی — تأیید کنید»; it becomes a real
  score only when the teacher transfers the question to the bank. With no AI service
  configured the field stays editable by hand.
- **Proportional rebalancing in the exam builder:** changing one question's score rebalances
  the other adjustable questions so the total reaches the target. A score stated by the PDF is
  locked and never moves, no question drops below 0.25 or above 100, and when the bounds make
  the target unreachable nothing changes and the teacher is told why. The even split also
  leaves PDF scores untouched, and the target total (default 20) stays editable.

## 2.2.1 (release maintenance) — 2026-12-05

### Fixed

- **HTML5 migration registration.** `Html5GamePackages1700000000700` was missing from the
  application's migration list, so a database prepared through the app module alone lacked
  `game_packages`, `game_package_files` and `game_content_tokens`. The application and
  `npm run migrate` now read one registry (`backend/src/database/migrations/index.ts`), and a
  test fails when a migration file is unregistered, duplicated or out of order.
- **CORS preflight for HTML5 uploads.** `X-File-Name` is an allowed header now, so uploading a
  package from a frontend served on a different allowed origin is no longer blocked by the
  browser. The origin allow-list, credentials and every other allowed header are unchanged.
- **Expired game content tokens are removed.** A small in-process job deletes
  `game_content_tokens` rows whose `expires_at` has passed (once at startup, then every 15
  minutes; `GAME_CONTENT_TOKEN_CLEANUP_MINUTES`, `0` disables). It never deletes active tokens
  or package files, skips a tick while a run is in flight, and logs database errors instead of
  failing the API.

### Changed

- Version 2.2.1 in `package.json`, `backend/package.json`, the lockfile, `src/core/version.js`
  and the API's `APP_VERSION`.
- Release artifacts: `dist/Xdars_v2.2.1.html` and `dist/xdars-2.2.1.zip`.
- `docs/TEST-REPORT.md` and `docs/AUDIT.md` are marked as historical reports.

## 2.2.0 (uploaded HTML5 games) — 2026-12-05

### Added

- **HTML5 game packages.** A teacher uploads a ZIP bundle or a single `.html` file; the
  browser and the API validate it with the same module (extension **and** magic bytes, entry,
  path and compression limits, static JavaScript syntax check) and store it in PostgreSQL
  (`game_packages`, `game_package_files`) so backups keep games and results together.
- **Sandboxed playback.** Students play in an iframe on an opaque origin (no session cookie,
  `connect-src 'none'`), reading files through a short-lived capability token and reporting
  through a versioned `postMessage` bridge. Result modes: `self_reported` (stored and labelled
  as untrusted) and `none` (participation only).
- **Teacher preview** with a 30-minute token and an **AI prompt generator** that produces a
  compatible game (`src/core/html5-prompt.js`).
- Docs: `docs/HTML5-GAMES.md`; `docs/KNOWN-LIMITATIONS.md` updated for 2.2.0.

### Fixed

- The student player threw `ReferenceError: G is not defined` when opening an uploaded game
  («ادامه بازی» in «بازی‌های من»), leaving a blank screen; the shared engine is now bound in
  the player, with a regression test.
- Single-file HTML uploads stored `size_bytes` as `undefined`, which failed the insert; both
  upload paths now carry the size, covered by an integration test.
- Teacher game preview iframes 404'd because the preview attempt id was not a UUID; the
  player now correlates attempts by UUID.

## 2.1.0 (educational games) — 2026-12-05

### Added

- **Educational game ecosystem** for the server workspace: a game bank, a teacher builder,
  publishing/assignment, student gameplay, server-side scoring and analytics, on three new
  tables (`games`, `game_assignments`, `game_attempts`) and a shared engine
  (`src/core/game-engine.js`) used by both the browser and the NestJS API.
- Five game types: multiple-choice, true/false, matching pairs, word/answer and timed quiz.
- Immutable published snapshots: an assignment never changes when its game is edited.
  Student answers are stored on the server and graded from the frozen snapshot — the client
  never sends a score. Duplicate submissions are rejected, and attempt limits and deadlines
  are enforced server-side.
- Teacher bank with search/filter/sort, draft/published/archived badges, preview, duplicate,
  share and archive; assignment reports with participation/completion rates, averages, best
  scores, per-stage performance, the not-participated list and CSV export.
- Student portal: assigned games with instructions, attempt limits, resume-in-progress,
  autosave with offline queueing, and a result screen with a per-stage breakdown.
- **Exam question analytics:** the exam report aggregates per-question performance from
  persisted grading records (`questions[]`, `mostMissed`, `mostCorrect`) and renders a
  «تحلیل سؤال‌ها» card in the teacher's results view. Manually graded questions are excluded
  from the accuracy ratio.
- Legacy workspace game metadata endpoints are preserved for offline clients.

## 2.0.0 (Xdars brand identity) — 2026-12-05

### Changed

- **Product renamed to Xdars** (اکس‌درس, Xdars.ir) across the UI, page titles, browser
  metadata, sidebar/drawer brand, login and student screens, API identification and the
  production image. No layout or workflow was redesigned.
- **Build artifacts** are now `dist/Xdars_v<version>.html` and `dist/xdars-<version>.zip`;
  the release tooling still refuses legacy `ClassManager_Exam_Center_v*.html` binaries.
- **One version source** (`src/core/version.js`), cross-checked by the build and tests
  against `package.json` and the API, so releases cannot drift between artifacts and UI.
- Technical identifiers are unchanged for compatibility: storage keys (`cmec_*`), backup
  formats (`cmec-backup*`), the CMQ format id (`classmanager-cmq`), API routes and the
  `CMEC_*` environment variables.

## 1.5.2 (super admin foundation) — 2026-12-05

### Added

- **Platform `super_admin` role** (`users.is_platform_admin`), independent of workspace
  membership, with a server-side permission catalog for the future central management
  panel (`admin.overview.view`, user/teacher/student/workspace/content/report/settings
  management).
- **One-time, secret-protected bootstrap** (`POST /api/v1/admin/bootstrap`): disabled
  without `SUPER_ADMIN_BOOTSTRAP_SECRET`, refuses once an admin exists, hashes the password
  with the project's scrypt helper, forces a password change on first sign-in and never
  returns or logs the password or secret.
- **`GET /api/v1/admin/overview`** guarded by `SessionGuard` + `PermissionsGuard`, plus a
  minimal read-only admin landing page with identity, granted permissions, platform counts
  and the existing question-report queue.

### Security

- Admin routes resolve the role from the database on every request; forged roles in headers,
  query strings or bodies are ignored. Existing moderation and taxonomy admin routes now use
  the same `PlatformAdminService` check.
- Changing a password keeps the session that performed the change and revokes every other
  session; `must_change_password` is cleared atomically.

### Database

- Migration `1700000000500-SuperAdmin`: adds `users.must_change_password` and a partial
  index for the platform-admin lookup. It creates no account.

## 1.5.1 (student accounts owned by the teacher) — 2026-12-05

### Fixed

- **Student sign-in now uses the credentials the teacher set.** Account creation and login
  share one contract: the teacher chooses a globally unique username and the initial
  password, and the student signs in with exactly those values. The previous flow minted a
  random `ST######` code plus a random PIN on the server and then required a workspace slug
  at login, so a freshly created student could not sign in with anything the teacher knew.
- **Deactivation and password reset end open sessions.** Disabling an account or resetting
  its password revokes every session of that student; the session guard also re-checks the
  account status on every request.

### Added

- Standalone Persian/RTL student portal with username + password, press-and-hold password
  reveal and a clear inline error; it always lands in the student environment.
- Teacher account management in the student list: username (unique, case-insensitive),
  account status, last sign-in, password reset with a teacher-chosen password, and
  activate/deactivate.
- Migration `1700000000300-StudentAccounts`: adds `students.username` (globally unique,
  backfilled from the existing code) and `students.last_login_at`, and renames the
  credential columns to `password_hash`/`password_salt`. Existing accounts and hashes are
  preserved; legacy workspace + code + PIN sign-in keeps working.
- Backend tests for duplicate usernames, wrong passwords, password reset, session
  revocation and deactivation.

## 1.5.0 (real backend, authentication and server-side security) — 2026-12-04

Phase 1.5 adds an optional multi-user server mode next to the standalone application. The
standalone v1.4.0 build and its `localStorage` workspace keep working unchanged.

### Added

- **NestJS API + PostgreSQL** (`backend/`) with migrations, TypeORM entities and a versioned
  REST surface under `/api/v1` (`docs/API-CONTRACTS.md`).
- **Real authentication.** Teacher registration/login and student login with codes/PINs
  issued by the server; passwords and PINs are stored as salted scrypt hashes, sessions as
  httpOnly cookies with a CSRF double-submit token (`docs/SECURITY.md`).
- **Workspace tenancy.** Every query is scoped to the caller's workspace, so a teacher in one
  workspace can never read or modify another workspace's data.
- **Server-side exam execution.** Attempt start/expiry, answer autosave, flags, submission
  and grading all happen on the server; the answer key never reaches the student browser.
- **Server-mode UI** (`src/ui/server.js`): teacher workspace (overview, classes, students,
  question bank, exams, assignments, grading) and a student portal with a server-timed
  runner and result view, including manual grading, finalization and release.
- Backend test suites: unit tests plus integration tests against real PostgreSQL
  (`npm test` in `backend/`, 29 tests), alongside the existing 142 frontend tests.

### Changed

- The sandbox/dev stack now runs PostgreSQL, a one-shot install + migration step, the API and
  a static web server that proxies `/api/*` so session cookies stay first-party.
- The DOM table helper accepts a column definition form (`{ columns, rows }`) used by the
  server-mode screens, while keeping the existing array form.

## 1.4.0 (workflow and timing reliability) — 2026-12-04

Schema stays `1.1.0`: this release changes behavior and documentation, not the stored
structure, so 1.1.0/1.2.0/1.3.0 documents and backups load unchanged.

### Fixed

- **Admission deadline vs attempt duration.** The assignment deadline now controls new
  entries only. A student admitted before the deadline keeps the full configured exam
  duration even when the deadline passes mid-attempt (`expiresAt = startedAt + duration`).
  An exam without a duration is still bounded by the deadline.
- **Resume after the admission deadline.** The student portal offers «ادامه آزمون» for an
  in-progress attempt even when the assignment window has closed, instead of showing a
  disabled «مهلت پایان یافته» button, the card badge reads «در حال اجرا», and the
  portal greeting counts the in-progress attempt as an open exam.
- **Device clock manipulation.** Every attempt stores `lastSeenAt`, and all timing checks
  use a monotonic effective time (`max(now, lastSeenAt)`), so moving the system clock
  backwards cannot extend an active attempt or reopen an expired one. A forward jump still
  expires the attempt. Reloading the page keeps the stored `startedAt`/`expiresAt`, so a
  refresh never resets the timer.
- Answers, flags, navigation and submission were re-verified end to end in the browser:
  eight question types, autosave, resume after a store reload, duplicate-submit guard,
  manual grading with score-range validation, finalization/release, CSV export and
  backup/restore.

### Tests

- Two regression tests added to `tests/assignment.test.js`: full duration after admission
  (late-entry rejection and resume visibility included) and the monotonic clock guard.
  Full suite: 142 tests passing.

## 1.3.0 (all question types) — 2026-12-04

All eight question types now work through the whole lifecycle: creation and
editing, the question bank, exam building, publishing, the student runner,
answer saving and submission, automatic and manual grading, score calculation
and results. Schema stays `1.1.0` — the new answer fields are additive, so
1.1.0/1.2.0 documents, backups and v0.7.0 imports load unchanged.

### Added

- **Multiple select** (`multi`) — `correctIndexes` answer key, order-independent
  exact-set grading (all-or-nothing), option editor and student checkboxes.
- **Matching** (`matching`) — `pairs` with a stable id per pair, optional
  right-column shuffling, proportional partial credit per correct pair, and a
  student answer map keyed by pair id so resume keeps the same right order.
- **Numeric** (`numeric`) — `numericAnswer` plus an absolute `tolerance`;
  Persian/Arabic digits, `٫`/`,` decimal separators and thousands separators are
  normalized before comparison.
- Fill-in-the-blank and short answer accept an explicit `acceptedAnswers` list
  with a per-question `caseSensitive` switch.
- CMQ import maps all eight interchange types (`single_choice`, `multiple_select`,
  `true_false`, `essay`, `fill_blank`, `matching`, `numeric`, `short_answer`) in
  both directions, including the review workspace editors.

### Changed

- Question bank and exam builder offer all eight types; the multiple-choice label
  is now «تک‌گزینه‌ای» to distinguish it from multiple select.
- Answer display in results and reports renders selections, pairs and numeric
  answers (with the accepted tolerance) instead of raw values.
- Manual grading summary shows live earned/pending totals while essays are scored.
- Backup validation and restore keep multiple-select, matching and numeric
  structures; restoring a backup never finalizes a saved grading draft.

## 1.2.0 (Jalali calendar) — 2026-12-04

A real Persian (Jalali) calendar now drives every date the app shows or accepts.
Schema stays `1.1.0` — no data shape changed, so existing documents, backups and
v0.7.0 imports load unchanged.

### Added

- **`src/core/jalali.js`** — 33-year leap-cycle conversion in both directions,
  leap years, month lengths, Persian month/weekday names, Persian-digit
  formatting, typed-input parsing (Persian, Arabic and Latin digits) and local
  date-only keys.
- **`src/ui/datepicker.js`** — RTL calendar popover with month navigation across
  year boundaries, today and selected markers, hour/minute selects, today/clear
  actions, keyboard entry and a mobile bottom sheet.
- Assignment start/deadline fields and report from/to filters now use the Jalali
  picker instead of the browser's native date inputs.

### Changed

- `util.formatDate` / `formatDateTime` render Jalali dates with Persian digits
  instead of relying on the browser's `fa-IR` locale.
- Report date filters read date-only values as local calendar days (previously
  UTC midnight), so a filter can no longer drop or add a day.
- Backup filenames use the local date key.
- App version `1.2.0`; the standalone artifact and release ZIP follow it.

### Compatibility

- Stored timestamps remain ISO-8601 instants and are never reinterpreted;
  date-only values stay `YYYY-MM-DD` keys.

## 1.1.0 (CMQ import) — 2026-12-02

AI-extracted questions can now enter Exam Center through a formal, versioned interchange
format, with a review gate that no package can bypass. Schema `1.1.0` adds an `imports`
collection (additive migration; existing data untouched).

### Added

- **CMQ — ClassManager Question Format 1.0.0** (`src/core/cmq.js`): ZIP reader (stored and
  deflate), `manifest.json` + `questions.json` validation, schema-version gate, asset
  validation, optional SHA-256 integrity check, and eight question types (single choice,
  multiple select, true/false, essay, fill-in-the-blank, matching, numeric, short answer).
- **Answer provenance and confidence**: `explicit` / `inferred` / `teacher_confirmed` /
  `unknown`, per-field confidence, and three review states (`high`, `review`, `invalid`)
  with configurable thresholds (defaults 0.85 / 0.50). High confidence never equals approval.
- **Archive hardening**: ZIP Slip and absolute-path rejection, executable/active content
  rejection (HTML, JS, SVG, XML, archives, binaries), entry-count, per-entry, total-size and
  compression-ratio limits, duplicate-entry detection, encrypted/ZIP64 rejection.
- **Review workspace** (`src/ui/teacher-import.js`): upload/drop, validation report, batch
  history, filters, side-by-side source panel on wide screens (stacked on phones), editable
  text/type/options/answer/score/subject/topic/difficulty/explanation, reorder, delete,
  manual question, individual and bulk approval, and transfer of approved questions to the
  question bank with CMQ metadata.
- **Standardized extraction prompt** (`src/core/cmq-prompt.js`, v1.0.0), copyable and
  downloadable from the import page; provider-independent.
- **Import batches** (`src/core/import-service.js`) stored in the state document, included in
  backups, sanitized on restore, and locked after commit.
- Asset images from a package are persisted as embedded `data:` URLs (≤ 200 KB each,
  ≤ 1.5 MB per package) and rendered in the review workspace, the teacher preview and the
  student runner.
- Documentation: `docs/CMQ_STANDARD_SPEC.md`, `docs/PDF_TO_EXAM_WORKFLOW.md`,
  `docs/CLASSMANAGER_INTEGRATION_SPEC.md`,
  `docs/SECURITY_LIMITATIONS_AND_BACKEND_ROADMAP.md`.

### Fixed

- `D.textarea()` set `value` as an attribute, so textareas rendered empty. The helper now
  sets the property; every textarea-based form shows its initial value.
- Architecture document claimed the storage key `cmec_state_v2` and `meta.schemaVersion`;
  corrected to the actual `cmec_state_v1` and top-level `schemaVersion`.

### Removed

- The legacy standalone `ClassManager_Exam_Center_v0.7.0.html` is no longer in the repository
  or in the release ZIP; v1.1.0 is the only shipped executable. Nothing else changed: the
  v0.7.0 migration code, the legacy `localStorage` keys and old-backup import all remain
  active and tested.

### Tests

- 37 new tests in `tests/cmq.test.js` (96 total, all passing): valid/deflated/integrity
  packages, invalid manifest/questions, unsupported version, duplicate ids, missing assets,
  unsupported types, invalid answers, provenance and confidence, path traversal, absolute
  paths, executable content, oversize entries, compression-ratio bombs, duplicate entries,
  review workflow (edit/reorder/delete/add/approve/commit), snapshot immutability, backup
  round-trip and migration.

### Not implemented (unchanged status)

- Direct PDF upload with server-side AI extraction (no backend, no fake extraction).
- ClassManager synchronization (specification only).
- Jalali (Persian) calendar conversion and picker (next phase).

## 1.0.0 (hardening update) — 2026-12-02

Security, data-integrity, responsive-navigation and typography work on top of the 1.0.0
release. The app version string is unchanged; the standalone artifact is rebuilt (507 KB).

### Security

- Student-safe submission projection (`toStudentSubmission`). `getAttempt`, `submitAttempt`,
  `saveAttemptAnswer` (expiry) and `startAttempt` (auto-submit) no longer return the stored
  submission with its answer key and `examSnapshot`; marks, correctness and feedback appear
  only after release (practice, or graded).
- CSV formula injection neutralised in every export (`=`, `+`, `-`, `@`, tab, CR prefixed
  with `'`); numeric cells keep their numeric form.
- Concurrent tabs: writes carry a revision guard; a stale tab gets `CONFLICT` instead of
  overwriting, a `storage` listener reloads the document and notifies the user.

### Fixed

- Class participation: eligible students come from active, non-deleted assignments, are
  de-duplicated, exclude inactive students, and no longer depend on report filters.
- Assignment statistics count distinct participating students instead of attempts.

### Responsive navigation

- Mobile drawer with **all ten modules** plus the student panel, grouped like the sidebar,
  with focus trap, `Escape`, focus restore and scroll lock.
- Bottom bar keeps four primary destinations plus «بیشتر»; it is never the only way in, and
  «بیشتر» is marked active on drawer-only routes.
- Dedicated tablet layout (214px sidebar, two-column stats), desktop sidebar collapse to 78px
  (persisted), phone breakpoint at 767px, 44–48px touch targets, content padding that clears
  the bottom bar, horizontal table scrolling with momentum.

### Typography

- Vazirmatn variable font (OFL-1.1) bundled locally with its licence and inlined into the
  standalone build; type-scale and weight tokens in `:root`; readable minimum sizes for table
  cells, labels and captions.

### Tests and docs

- 10 new tests in `tests/hardening.test.js` (59 total, all passing).
- New: `docs/SECURITY.md`, `docs/API-CONTRACTS.md`, `docs/MIGRATION.md`,
  `docs/RESPONSIVE-DESIGN.md`, `docs/TYPOGRAPHY.md`, `docs/MODERNIZATION.md`,
  `docs/UPGRADE-REPORT.md`; rewritten `docs/ARCHITECTURE.md`, `docs/TEST-REPORT.md`.

### Not changed

- No React/TypeScript/Vite conversion and no backend implementation. The incremental plan and
  the API contracts are documented; the code is still plain HTML/CSS/JavaScript.

## 1.0.0 — 2026-12-02

Stable standalone release.

### Added

- Versioned state document (`cmec_state_v1`, schema `1.0.0`) with workspace scoping on every
  record and preservation of unknown fields.
- Storage adapter layer, atomic store (clone → validate → persist → verify), quota handling,
  corrupt-data preservation and diagnostics.
- Automatic migration of the four v0.7.0 localStorage keys, without deleting or modifying them.
- Classes: CRUD with duplicate-name checks, student counts and deletion guards.
- Students: stable internal ID, school code, multiple class membership, active/inactive
  status, search/filter, CSV import/export, per-student history, optional PBKDF2 PIN.
- Question bank: full filters (subject, grade, chapter, topic, type, difficulty, skill,
  search), duplicate detection, version counter, immutable exam snapshots, add-one/add-many to
  the builder or an existing draft exam.
- Exam builder: metadata (subject, grade, chapter, topic, type, duration, instructions),
  create/edit/duplicate/delete/archive/publish/unpublish, question reordering, per-question
  score, total-score consistency validation, student-safe preview, session draft persistence.
- Persistent assignment system: exam + class, practice/graded, start/deadline window,
  active flag, deadline policy, instructions; edit/activate/deactivate/soft delete;
  participation, completion and pending-grading statistics.
- Student portal: code (+PIN) sign-in, class/assignment-filtered exam list, distinct visual
  design, result history.
- Examination runner: durable attempt with stored snapshot, deadline-derived countdown,
  autosave, resume, question palette, flagging, submit confirmation, duplicate-submission
  protection, timeout auto-submit, deadline “block” policy, result release rules.
- Grading: explicit-rule auto-grading for MCQ/TF/short/fill, configurable normalization,
  atomic manual essay scoring, partial-progress saving, finalize guard, reopen.
- Reports: filters (exam, class, student, subject, date range, grading status), graded-only
  averages, highest/lowest, participation, question-level statistics, CSV export.
- Backup v2: complete JSON, full validation, merge/replace modes, v0.7.0 import, pre-restore
  safety snapshot and undo, rollback on failure.
- Games integration foundation: metadata library only, with execution explicitly labelled
  unavailable.
- 49 automated tests covering migration, assignments, attempts, grading, reports, backup,
  rollback and security boundaries.
- Documentation: audit, architecture, backup/migration compatibility, test report, known
  limitations, user guide, README.
- Build script producing the single-file standalone artifact.

### Changed

- Replaced the ad-hoc localStorage access with a repository/service architecture.
- Replaced decorative dashboard/assignment/game controls with real operations or explicit
  “unavailable” labels.
- Student access is now derived from class membership, active assignments, publication state
  and time windows.
- Submissions carry assignment, attempt, student and class identifiers plus an exam snapshot.

### Fixed

- Exam creation no longer creates a decorative table row.
- Assignments are persisted and enforced instead of being a demo row.
- Manual grading validates all scores before writing; partial mutation is impossible.
- A submitted attempt cannot be edited or submitted twice.
- The runner restores answers and remaining time from storage.
- Student results cannot be read by another student session.
- Backup validation rejects malformed files before any write and can be undone.

### Preserved

- The v0.7.0 localStorage keys are read, migrated and left intact.
- The v0.7.0 data format stays importable (localStorage and backup files); only the old
  standalone executable was dropped from the repository in 1.1.0.

## Phase history (included in 1.0.0)

- **0.8.0** — Persistent assignment system, class-aware student access, assignment statistics.
- **0.9.0** — Classes, students, stable IDs, CSV import/export, student history.
- **0.10.0** — Durable attempt engine, autosave, resume, deadline policies, duplicate protection.
- **0.11.0** — Grading completion, partial scoring, reports, participation, question analytics, CSV.
- **0.12.0** — Backup v2, validation, merge/replace, legacy migration, rollback, undo.
- **0.13.0** — Games integration foundation (metadata only, execution unavailable).
- **0.14.0** — Security/quality pass: safe DOM construction, input limits, authorization checks,
  atomic grading, corrupt-data handling.
- **1.0.0** — Release: standalone artifact, documentation, test report, known limitations.
