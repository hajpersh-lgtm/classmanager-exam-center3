# پذیرش پایلوت معلمان — Xdars (R9)

این سند هر بند پایلوت را به **شاهد واقعی** وصل می‌کند. سه وضعیت داریم و هیچ بندی بالاتر از
شاهدش علامت نمی‌خورد:

- **تست خودکار (سرور):** روی PostgreSQL 16 در همین شاخه با `node --test` اجرا شد و سبز است.
- **تست خودکار (رابط):** `node --test tests/*.test.js` در همین شاخه سبز است (بررسی ساختاری/CSS، بدون مرورگر واقعی).
- **بازبینی کد:** فقط سورس خوانده شده است؛ اجرا نشده.
- **نیازمند Staging:** بدون هاست، دامنه و دیتابیس Staging قابل تأیید نیست.

> نتیجه‌ی عددی هر مجموعه و SHA شاخه در [R9-STAGING-READINESS.md](R9-STAGING-READINESS.md) ثبت شده است.

## ۱. ورود معلم و احراز هویت

| بند | شاهد | وضعیت |
| --- | --- | --- |
| ثبت‌نام معلم تا تأیید ادمین `pending` است | `integration` → «teacher registration is pending until a platform admin approves it» | تست خودکار (سرور) |
| پیام خطای ورود، حساب را افشا نمی‌کند | `integration` → «login failures are generic and never enumerate accounts» | تست خودکار (سرور) |
| چرخش refresh و ابطال خانواده‌ی توکن در استفاده‌ی مجدد | `integration` → «refresh tokens rotate and a reused token revokes the family» | تست خودکار (سرور) |
| خروج، توکن دسترسی را باطل می‌کند | `integration` → «logout revokes the access token» | تست خودکار (سرور) |
| محدودیت نرخ ورود | `integration` → «login attempts are rate limited» | تست خودکار (سرور) |
| رخدادهای احراز هویت ثبت می‌شوند | `auth-events` | تست خودکار (سرور) |

## ۲. Bootstrap و نقش‌های مدیریتی

| بند | شاهد | وضعیت |
| --- | --- | --- |
| بدون کلید یا با کلید غلط، ۴۰۳ | `integration` → «super admin bootstrap: the secret is mandatory and wrong secrets are rejected» | تست خودکار (سرور) |
| فقط یک ادمین و اجرای دوم ۴۰۹ | `integration` → «creates exactly one account and cannot run twice» + ایندکس یکتای `users_single_platform_admin_uq` | تست خودکار (سرور) |
| حذف کلید، مسیر را کامل می‌بندد | `integration` → «removing the bootstrap secret closes the endpoint completely» | تست خودکار (سرور) |
| ثبت‌نام عمومی نمی‌تواند نقش ادمین بگیرد | `integration` → «public registration cannot create or claim a super admin role» | تست خودکار (سرور) |
| نقش عضویت به ادمین ارتقا نمی‌دهد | `integration` → «membership roles cannot be used to escalate to super admin» | تست خودکار (سرور) |
| مسیرهای ادمین برای ناشناس/معلم/دانش‌آموز بسته است | `integration` → «admin routes reject anonymous, teacher and student callers» | تست خودکار (سرور) |
| ادمین بدون فضای کاری وارد می‌شود | `integration` → «super admin signs in and reads the platform overview without a workspace» | تست خودکار (سرور) |
| اجرای واقعی روی هاست Staging | — | **نیازمند Staging** |

## ۳. کلاس و مدیریت دانش‌آموز

| بند | شاهد | وضعیت |
| --- | --- | --- |
| ساخت فضای کاری، کلاس و دانش‌آموز | `integration` → «workspace, class and student creation» | تست خودکار (سرور) |
| دانش‌آموز همیشه در یک کلاس ثبت می‌شود | `integration` → «a student is always registered in a class» | تست خودکار (سرور) |
| مدیریت کلاس/دانش‌آموز در سطح فضای کاری | `class-student-management`، `admin-students` | تست خودکار (سرور) |
| اعتبارسنجی DTO و رد فیلدهای اضافی | `integration` → «validation rejects fields the DTO does not declare» | تست خودکار (سرور) |

## ۴. یکتایی کد ملی و حفاظت از آن

| بند | شاهد | وضعیت |
| --- | --- | --- |
| یک کد ملی = یک دانش‌آموز در کل پلتفرم | `integration` → «a national code belongs to exactly one student across the platform» | تست خودکار (سرور) |
| ورود با کد ملی، بدون ذخیره‌ی متن ساده | `integration` → «students sign in with a national code that is never stored in plain text» | تست خودکار (سرور) |
| محدودکننده‌ی ورود، کد ملی خام نگه نمی‌دارد | `integration` → «the sign-in limiter never stores a raw national code» | تست خودکار (سرور) |
| معلم نمی‌تواند کد ملی موجود را به خود وصل کند (takeover) | `admin-students` → «a teacher cannot attach an existing national code (takeover)» | تست خودکار (سرور) |
| اصلاح کد ملی: reauth + یکتایی + پوشاندن در audit | `admin-students` → «national-code correction needs reauth, uniqueness and masks the audit» | تست خودکار (سرور) |
| خروجی دانش‌آموزان، کد ملی را ماسک می‌کند | `admin-foundation` → «student export masks the national code and never leaks ciphertext» | تست خودکار (سرور) |
| audit، کد ملی/گذرواژه/توکن را redact می‌کند | `security-audit-center` → «audit detail redacts passwords, tokens and national codes» | تست خودکار (سرور) |
| کلیدهای واقعی Staging جدا از Production | — | **نیازمند تصمیم مالک** (چک‌لیست ماتریس محیط) |

## ۵. یک دانش‌آموز با چند معلم

| بند | شاهد | وضعیت |
| --- | --- | --- |
| یک شخص، دو معلم، عضویت‌های مستقل | `admin-students` → «multi-teacher integrity: one person, two teachers, independent memberships» | تست خودکار (سرور) |
| داده‌ی دانش‌آموز معلم دیگر افشا نمی‌شود | `admin-students` → «another teacher's student never leaks» | تست خودکار (سرور) |

## ۶. حذف دانش‌آموز فقط از فضای کاری همان معلم

| بند | شاهد | وضعیت |
| --- | --- | --- |
| حذف/تعلیق، حساب سراسری را از بین نمی‌برد | `student-profile` → «the global account stays active for the other teacher» | تست خودکار (سرور) |
| تعلیق نیازمند reauth و دلیل است و «هرگز حذف نمی‌کند» | `admin-students` → «suspend needs reauth and a reason, ends sessions and never deletes» | تست خودکار (سرور) |
| دسترسی cross-workspace با شناسه‌ی معتبر هم رد می‌شود | `integration` → «cross-workspace access is refused even with valid ids» | تست خودکار (سرور) |

## ۷. ساخت، ذخیره، انتشار و تخصیص آزمون

| بند | شاهد | وضعیت |
| --- | --- | --- |
| انتشار، snapshot تغییرناپذیر می‌سازد | `integration` → «question bank and exam publishing build an immutable snapshot» | تست خودکار (سرور) |
| snapshot دانش‌آموز کلید پاسخ/توضیح ندارد | `integration` → «student snapshot never contains answer keys or explanations» | تست خودکار (سرور) |
| تخصیص کلاس دیگر دیده نمی‌شود و شروع نمی‌شود | `integration` → «assignments for another class are not visible and cannot be started» | تست خودکار (سرور) |
| قواعد نمره‌دهی فضای کاری به آزمون منتشرشده ارث می‌رسد | `integration` → «published exams inherit the workspace auto-grading rules» | تست خودکار (سرور) |

## ۸. ورود دانش‌آموز با کد ملی و گذرواژه

| بند | شاهد | وضعیت |
| --- | --- | --- |
| ورود دانش‌آموز فقط با کد ملی | `student-login-contract` → «a national code and the correct password sign the student in» | تست خودکار (سرور) |
| مسیرهای بازنشسته (username و workspace+code+PIN) همیشه ۴۰۱ | `student-login-contract` → «every retired shape stays refused while the old setting is set» | تست خودکار (سرور) |
| ورود دانش‌آموز از مرورگر واقعی روی Staging | — | **نیازمند Staging** |

## ۹. اجرای آزمون، ثبت پاسخ، ارسال و محاسبه‌ی نتیجه

| بند | شاهد | وضعیت |
| --- | --- | --- |
| ادامه‌ی آزمون همان attempt سروری را برمی‌گرداند | `integration` → «resume returns the same server-side attempt» | تست خودکار (سرور) |
| پاسخ‌ها با snapshot سؤال اعتبارسنجی می‌شوند | `integration` → «answers are validated against the question snapshot» | تست خودکار (سرور) |
| ارسال، سمت سرور و idempotent است | `integration` → «submission is server-graded and idempotent» | تست خودکار (سرور) |
| هر هشت نوع سؤال سمت سرور نمره می‌گیرد | `integration` → «all eight question types validate and grade server-side» | تست خودکار (سرور) |
| نتیجه تا انتشار معلم پنهان است | `integration` → «results stay hidden until a teacher releases them» | تست خودکار (سرور) |
| انقضا سروری است و ورود دیرهنگام رد می‌شود | `integration` → «server timing: expiry is authoritative and late entry is rejected» | تست خودکار (سرور) |
| رقابت هم‌زمان: یک برگه‌ی پایدار | `student-portal-r6` → «parallel saves and submits deliver exactly one stable sheet» | تست خودکار (سرور) |
| فرمول ریاضی در برگه‌ی آزمون | `question-formulas` | تست خودکار (سرور) |
| اجرای کامل در مرورگر روی Staging | — | **نیازمند Staging** |

## ۱۰. «عملکرد من» و عناوین مشارکت

| بند | شاهد | وضعیت |
| --- | --- | --- |
| عملکرد دانش‌آموز و هم‌پوشانی آزمون‌های چند معلم | `student-performance` → «five own exams, the second sitting and the other teacher exam» | تست خودکار (سرور) |
| عناوین مشارکت | `student-titles` و `student-titles.unit` | تست خودکار (سرور) |
| نمایش در رابط سرور | — | **نیازمند Staging** (نیاز به حساب دانش‌آموز واقعی) |

## ۱۱. حفظ آزمون منتشرشده و سوابق تاریخی

| بند | شاهد | وضعیت |
| --- | --- | --- |
| snapshot تاریخی با ویرایش بانک سؤال تغییر نمی‌کند | `integration` → «historical snapshots survive edits to the question bank» | تست خودکار (سرور) |
| نسخه‌های آزمون اشتراکی | `shared-exam-versions` → «rejecting changes nothing and never affects another teacher» | تست خودکار (سرور) |
| قواعد snapshot | `exam-snapshot.unit` | تست خودکار (سرور) |

## ۱۲. کنترل دسترسی بین معلمان

| بند | شاهد | وضعیت |
| --- | --- | --- |
| دسترسی cross-workspace رد می‌شود | `integration` → «cross-workspace access is refused even with valid ids» | تست خودکار (سرور) |
| معلم دیگر نمی‌تواند تصحیح/انتشار کند | `integration` → «a teacher from another workspace cannot grade or release» | تست خودکار (سرور) |
| دانش‌آموز به برگه‌ی دیگری دسترسی ندارد | `integration` → «a student cannot read or answer another student’s attempt» | تست خودکار (سرور) |
| معلم واردشده از مسیرهای دانش‌آموز رد می‌شود | `student-portal-r6` → «a signed-in teacher is refused by every student route» | تست خودکار (سرور) |
| CORS: origin بیگانه هیچ `Access-Control-Allow-Origin` نمی‌گیرد | بررسی زنده‌ی همین شاخه (curl) | تست خودکار (سرور) |

## ۱۳. رابط فارسی و RTL در موبایل و دسکتاپ

| بند | شاهد | وضعیت |
| --- | --- | --- |
| `dir="rtl"` و ساختار فارسی صفحه | `tests/creator-profile.test.js` → «the creator profile page is RTL and has a real mobile breakpoint»؛ `tests/shared-exams.test.js` → «the bank page keeps the Persian, RTL-first wording» | تست خودکار (رابط) |
| صفحه‌ی ورود سرور: `dir="rtl"`، `lang="fa"` | بررسی زنده‌ی پیش‌نمایش این شاخه در سه عرض | تست خودکار (مرورگر) |
| نبود سرریز افقی | `tests/responsive.test.js` (سه تست: ستون شبکه، شبکه‌ی تبلت/موبایل، اسکرول جدول) + بررسی هندسی زنده: ۳۷۵/۷۶۸/۱۲۸۰ با `scrollWidth == clientWidth` | تست خودکار (رابط + مرورگر) |
| داشبورد موبایل روی آرتیفکت مستقل | اصلاح `minmax(0, 1fr)` در R8 و بررسی هندسی در مرورگر واقعی (۳۷۵ و ۱۲۸۰) | تست خودکار (مرورگر، نسخه مستقل) |
| پنل‌های داخلی روی موبایل واقعی | — | **نیازمند Staging** (نیاز به حساب واقعی) |

## ۱۴. معیار امضای پایلوت

پایلوت تنها وقتی «آماده‌ی شروع» است که همه‌ی موارد زیر انجام شده باشد:

- [ ] دامنه و گواهی TLS Staging تأیید و نصب شده است.
- [ ] دیتابیس و role مستقل Staging ساخته و `migrate.sh --yes` موفق بوده است.
- [ ] bootstrap ادمین یک‌بار اجرا و کلید آن حذف شده است.
- [ ] `curl /api/v1/health/ready` روی Staging مقدار ok می‌دهد.
- [ ] دود-تست §۹ رانبوک روی Staging با موفقیت انجام شده است.
- [ ] یک پشتیبان گرفته و `verify` شده است.
- [ ] مالک، فهرست معلمان پایلوت و سیاست داده‌ی آزمایشی را تأیید کرده است.
- [ ] تأیید صریح مالک برای شروع پایلوت ثبت شده است.

تا وقتی این جعبه‌ها خالی‌اند، وضعیت پایلوت «آماده‌ی بررسی، منتظر هاست» است، نه «آماده‌ی اجرا».
