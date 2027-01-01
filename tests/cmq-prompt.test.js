'use strict';
/*
 * CMQ prompt contract tests: verify the builder, both modes, score policy,
 * source-only constraints and the production/offline screens that consume it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const AUTO_MARK = '## حالت تولید: تبدیل سؤال‌ها به قالب‌های قابل تصحیح خودکار';
const KEEP_MARK = '## حالت تولید: حفظ نوع اصلی سؤال‌ها';
const AUTO_TYPES = ['single_choice', 'multiple_select', 'true_false', 'fill_blank', 'matching', 'numeric'];
const prompt = CM.CMQ_PROMPT;

test('automatic conversion remains the default and both prompt surfaces use the same builder', () => {
  assert.equal(prompt.options.autoGradeOnly, true);
  const text = prompt.build();
  assert.ok(text.includes(AUTO_MARK));
  assert.equal(text.includes(KEEP_MARK), false);
  assert.equal(prompt.text, prompt.build());
});

test('automatic mode permits exactly the six live auto-gradable CMQ types', () => {
  const text = prompt.build();
  for (const type of AUTO_TYPES) assert.ok(text.includes('- ' + type + ':'));
  assert.deepEqual(prompt.autoGradeTypes, AUTO_TYPES);
  assert.match(text, /short_answer و essay/);
  assert.match(text, /short_answer و essay\. هیچ سؤال خروجی را با این دو نوع ثبت نکن/);
  assert.doesNotMatch(text, /- short_answer:/);
  assert.doesNotMatch(text, /- essay:/);
});

test('type selection is a global three-stage process, not a per-question default', () => {
  const text = prompt.build();
  assert.match(text, /روش اجباری سه‌مرحله‌ای/);
  assert.match(text, /مرحله A — فهرست‌برداری/);
  assert.match(text, /مرحله B — گزینه‌های تبدیل/);
  assert.match(text, /مرحله C — انتخاب سراسری/);
  assert.match(text, /تنوع و تعادل نوع‌ها در کل آزمون/);
  assert.match(text, /اگر برای یک سؤال چند تبدیل به یک اندازه وفادار و معتبر وجود دارد، نوعی را انتخاب کن که در مجموعه کمتر استفاده شده است/);
  assert.match(text, /هیچ حداقل تعداد، سهمیه، درصد یا سقف اجباری برای نوع‌ها وجود ندارد/);
  assert.match(text, /جای خالی را نوع پیش‌فرض یا راه‌حل تبدیل سؤال‌های دشوار، تشریحی یا پاسخ کوتاه قرار نده/);
  assert.match(text, /اگر یک نوع در خروجی غالب است، باید در گزارش توضیح بدهی/);
});

test('the prompt evaluates all six types by their real structural requirements', () => {
  const text = prompt.build();
  assert.match(text, /single_choice: دقیقاً یک گزینهٔ صحیح و دست‌کم یک گزینهٔ انحرافیِ قطعاً نادرست/);
  assert.match(text, /محدودیت «فقط از PDF» به معنی ممنوعیت ساخت گزینهٔ غلط نیست/);
  assert.match(text, /جابه‌جایی ویژگی‌ها یا پاسخ‌های دو مفهوم/);
  assert.match(text, /نبودنِ یک ادعا در سند، به‌تنهایی اثبات نادرستی آن نیست/);
  assert.match(text, /دقیقاً یکی باید درست و تمام گزینه‌های دیگر باید به‌طور مستند نادرست باشند/);
  assert.match(text, /اگر همهٔ گزینه‌های منبع صحیح‌اند/);
  assert.match(text, /حداقل دو گزینهٔ صحیحِ مستقل و قابل اثبات و حداقل یک گزینهٔ انحرافیِ قطعاً نادرست/);
  assert.match(text, /true_false: فقط به‌صورت گروهی مجاز است/);
  assert.match(text, /هر سؤال true_false باید ۳ تا ۶ گزارهٔ مستقل/);
  assert.match(text, /گزارهٔ نادرست نباید پرت، مضحک، بی‌معنی/);
  assert.match(text, /به‌صورت تصادفی یا شبه‌تصادفی تصمیم بگیر هر واقعیت را/);
  assert.match(text, /صرفاً برای ایجاد تنوع، کلید آن‌ها را تغییر نده/);
  assert.match(text, /نادرستی آن با همان سند اثبات شود/);
  assert.match(text, /fill_blank: فقط وقتی انتخاب کن که پاسخ دقیق حداکثر یک یا دو واژه باشد/);
  assert.match(text, /matching: فقط وقتی استفاده کن که دست‌کم دو جفت کامل و صریح/);
  assert.match(text, /numeric: فقط وقتی استفاده کن که داده‌ها و عملیات لازم/);
});

test('the two-word limit applies only to copied auto-grade prompts', () => {
  const automatic = prompt.build();
  const originalTypes = prompt.build({ autoGradeOnly: false });
  assert.match(automatic, /پاسخ هر جای خالی باید دقیقاً یک یا دو واژه باشد/);
  assert.match(automatic, /پاسخ سه واژه یا بیشتر مطلقاً برای fill_blank مجاز نیست/);
  assert.match(automatic, /از هر سؤال اصلی منبع حداکثر یک سؤال جای‌خالی بساز/);
  assert.doesNotMatch(originalTypes, /پاسخ سه واژه یا بیشتر مطلقاً برای fill_blank مجاز نیست/);
  assert.match(originalTypes, /محدودیت دوواژه‌ای مخصوص تبدیل به تصحیح خودکار اعمال نمی‌شود/);
});

test('essay and short-answer sources are evaluated individually and never forced into blanks', () => {
  const text = prompt.build();
  assert.match(text, /تمام سؤال‌های تشریحی منبع را جداگانه بررسی کن/);
  assert.match(text, /به‌صورت پیش‌فرض به جای خالی تبدیل نکن/);
  assert.match(text, /هدف آموزشی را استخراج و نامزدهای معتبر را بررسی کن/);
  assert.match(text, /originalType باید نوع واقعی سؤال در سند را نشان بدهد/);
  assert.match(text, /فقط همان سؤال را از ZIP نهایی حذف کن/);
});

test('the answer structures match CMQ 1.0.0', () => {
  const text = prompt.build();
  assert.match(text, /answer\.value رشته یا آرایه‌ای از پاسخ‌های دقیق پذیرفته‌شده/);
  assert.match(text, /فیلد acceptedAnswers جداگانه را به‌عنوان منبع پاسخ استفاده نکن/);
  assert.match(text, /answer\.value آرایه‌ای از اشیای \{left,right\}/);
  assert.match(text, /true_false: فقط به‌صورت گروهی و با ۳ تا ۶ گزاره مجاز است/);
  assert.match(text, /answer\.provenance در سطح اصلی سؤال اجباری است/);
  assert.match(text, /answer\.value در سطح اصلی سؤال نباید وجود داشته باشد/);
  assert.match(text, /answer\.value عدد واقعی/);
  assert.match(text, /کلید پاسخ باید کامل و قابل‌ردیابی باشد و provenance نباید unknown باشد/);
  assert.match(text, /provenance را inferred قرار بده/);
});

test('an impossible conversion drops only that question and reports the reason', () => {
  const text = prompt.build();
  assert.match(text, /### حالت ناممکن/);
  assert.match(text, /فقط همان سؤال را از ZIP نهایی حذف کن/);
  assert.match(text, /شماره اصلی، صفحه و علت دقیق حذف را در گزارش ثبت کن/);
  assert.match(text, /سایر سؤال‌های معتبر را حفظ کن/);
  assert.match(text, /برای جبران سؤال حذف‌شده، سؤال جدید نساز/);
  assert.match(text, /اگر هیچ سؤال معتبری باقی نماند، ZIP تولید نکن/);
});

test('true/false remains grouped in both prompt modes, including original-type mode', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.match(text, /درست و نادرست تک‌گزاره‌ای مجاز نیست/);
    assert.match(text, /۳ تا ۶ گزاره/);
    assert.match(text, /گزارهٔ نادرست تازه‌ای از محتوای سند می‌سازی، گزارهٔ نادرستِ ساخته‌شده در هر تبدیل مجاز باید با تغییر هدفمند/);
    assert.match(text, /برای ایجاد تنوع، کلید آن‌ها را تغییر نده/);
    assert.match(text, /پرت، مضحک، بی‌معنی، مبهم/);
    assert.match(text, /answer\.provenance/);
  }
  const keep = prompt.build({ autoGradeOnly: false });
  assert.match(keep, /اگر مجموعهٔ معتبر ۳ تا ۶ گزاره‌ای شکل نمی‌گیرد، سؤال را به‌صورت تک‌گزاره‌ای خروجی نده/);
  assert.match(keep, /دست‌کم یکی از پاسخ‌ها با استدلال قطعی/);
});

test('the grouped true/false answer contract is written once and reaches both modes', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.ok(text.includes('## سؤال درست و نادرست: همیشه گروهی (قاعدهٔ قطعی)'), 'one shared section states the rule');
    // The answer lives on the statements, is a real boolean, and the question
    // level carries the provenance only.
    assert.match(text, /پاسخ هر گزاره فقط در statements\[\]\.answer قرار می‌گیرد/);
    assert.match(text, /باید بولی واقعی true یا false باشد/);
    assert.match(text, /رشته‌هایی مانند "true"، "false"، "درست"، "نادرست" یا مقادیر ۰ و ۱ مجاز نیستند/);
    assert.match(text, /در سطح اصلی سؤال، answer\.provenance اجباری است و مقدار آن فقط explicit یا inferred است/);
    assert.match(text, /در سطح اصلی سؤال answer\.value وجود ندارد/);
    // explicit only when every answer is stated; one inference makes the whole
    // question inferred — and provenance is never defaulted to pass validation.
    assert.match(text, /اگر همهٔ پاسخ‌های گزاره‌ها مستقیماً از PDF یا پاسخ‌نامه استخراج شده‌اند، provenance برابر explicit است/);
    assert.match(text, /اگر دست‌کم یکی از پاسخ‌ها با استدلال قطعی از همان PDF به دست آمده، provenance کل سؤال inferred است/);
    assert.match(text, /provenance را هرگز به‌صورت پیش‌فرض یا برای عبور از اعتبارسنجی explicit یا inferred نگذار/);
    // An unprovable statement is never guessed and never silently shipped.
    assert.match(text, /اگر پاسخ یک گزاره از همان سند قابل اثبات نیست، حدس نزن/);
    assert.match(text, /برای هر گزارهٔ نادرست، در بازبینی داخلی مشخص کن کدام عبارت، داده یا رابطهٔ همان PDF نادرستی آن را اثبات می‌کند/);
    // No predictable true/false pattern, and the marks are quarters that add up.
    assert.match(text, /ترکیب پاسخ‌ها نباید الگوی ثابت و قابل حدس داشته باشد/);
    assert.match(text, /بارم هر گزاره مضربی از ۰٫۲۵ و مجموع بارم گزاره‌ها دقیقاً برابر بارم همان سؤال است/);
    assert.match(text, /هم گزارهٔ درست و هم گزارهٔ نادرست داشته باشد/);
    // The statement bound is the one the bank and the package reader enforce.
    const limits = CM.schema.STATEMENT_LIMITS;
    assert.ok(text.includes(CM.util.faNum(limits.min) + ' تا ' + CM.util.faNum(limits.max) + ' گزاره'), 'the 3–6 bound is read from the shared constant');
    assert.doesNotMatch(text, /۴ تا ۶ گزاره|۳ تا ۷ گزاره/);
  }
});

test('no prompt section still permits a single-statement true/false question', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.doesNotMatch(text, /- true_false: answer\.value فقط true یا false واقعی/);
    assert.doesNotMatch(text, /یک گزارهٔ روشن و تک‌موضوعی بساز/);
    assert.doesNotMatch(text, /می‌توانی یک سؤال «درست و نادرست گروهی» بسازی/);
    assert.doesNotMatch(text, /به‌جای answer\.value، آرایهٔ statements/);
    // The batch rules are real lines, not a single string with escaped breaks.
    assert.equal(text.includes('\\n'), false, 'no literal backslash-n escapes in the built prompt');
  }
});

test('the batch contract names the outer ZIP layout and every per-file report field', () => {
  const text = prompt.build();
  assert.match(text, /├── packages\//);
  assert.match(text, /01-riazi-sheshom-dars-1\.cmq\.zip/);
  // A single package is named from the real subject, grade and lesson of that
  // package, written in Finglish ASCII so the file opens on every system.
  assert.match(text, /riazi-sheshom-dars-1\.cmq\.zip/);
  // The lesson/chapter part is filled only from the package's own fields: an
  // unknown lesson is never invented, and the name stops at grade when the
  // source carries no lesson or chapter.
  assert.match(text, /riazi-sheshom-fasl-2\.cmq\.zip/);
  assert.match(text, /riazi-panjom\.cmq\.zip/);
  assert.match(text, /شمارهٔ درس، فصل یا پایه را هرگز حدس نزن/);
  // A batch can span several grades and subjects, so only the inner packages
  // carry the per-package name.
  assert.match(text, /نام بستهٔ مادر \(exam-batch\.zip\) عمومی می‌ماند/);
  assert.doesNotMatch(text, /همهٔ نام‌های فارسی را با کدگذاری UTF-8 در ZIP بنویس/);
  assert.match(text, /├── batch-manifest\.json/);
  assert.match(text, /└── batch-report\.md/);
  for (const field of ['sourceFile', 'outputPackage', 'status', 'questionCount', 'grade', 'subject', 'chapter']) {
    assert.ok(text.includes(field), 'batch-manifest states ' + field);
  }
  assert.match(text, /مقادیر نامشخص را null بگذار؛ هرگز حدس نزن/);
  assert.match(text, /تعداد سؤال‌های استخراج‌شده، تعداد سؤال‌های نهایی، تعداد سؤال‌های ردشده، بارم آزمون \(۲۰\) و نام بستهٔ خروجی/);
  assert.match(text, /مجموع بارم آزمون‌های داخل ZIP مادر می‌تواند بیشتر از ۲۰ باشد/);
  assert.match(text, /ZIP خالی یا گمراه‌کننده نساز/);
  assert.match(text, /ZIPهای تو در تو را باز نکن/);
  assert.match(text, /هیچ فایل اجرایی یا محتوای فعال را اجرا نکن/);
});

test('every CMQ package file name in the prompt is Finglish ASCII with the exact .cmq.zip suffix', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    // Every name the prompt shows, wherever it appears, is bare ASCII.
    const names = [...text.matchAll(/[^\s"'«»()`؛:،\/\\]+\.cmq\.zip/g)].map((match) => match[0]);
    assert.ok(names.length >= 6, 'the prompt shows the package names it asks for');
    for (const name of names) {
      assert.match(name, /^[a-z0-9-]*\.cmq\.zip$/, name + ' is lowercase ASCII with the exact suffix');
      assert.doesNotMatch(name, /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/, name + ' carries no Persian or Arabic letter');
      assert.doesNotMatch(name, /[\u0660-\u0669\u06F0-\u06F9]/, name + ' carries no Persian or Arabic digit');
      assert.equal(name.includes(' '), false, name + ' carries no space');
      assert.ok(name.endsWith('.cmq.zip'), name + ' keeps the exact .cmq.zip suffix');
      assert.doesNotMatch(name, /[A-Z]/, name + ' is lowercase only');
    }
    for (const expected of [
      'riazi-sheshom-dars-1.cmq.zip',
      'riazi-sheshom-dars-3-ta-5.cmq.zip',
      'riazi-sheshom-fasl-2.cmq.zip',
      'riazi-panjom.cmq.zip',
      '02-oloom-hashtom-fasl-2.cmq.zip',
      '01-riazi-sheshom-dars-1.cmq.zip'
    ]) {
      assert.match(expected, /^[a-z0-9-]+\.cmq\.zip$/);
      assert.ok(names.includes(expected), 'the prompt shows ' + expected);
    }
    // The inner packages of a batch ZIP are numbered and stay unique.
    const inner = [...text.matchAll(/[├└]── ([a-z0-9-]+\.cmq\.zip)/g)].map((match) => match[1]);
    assert.ok(inner.length >= 2, 'the batch layout lists numbered inner packages');
    assert.equal(new Set(inner).size, inner.length, 'no two inner packages share a name');
    assert.match(text, /هیچ دو بسته‌ای در یک خروجی نام یکسان نگیرند/);
    // The manifest points at the real file inside the ZIP, character for character.
    assert.match(text, /مقدار outputPackage باید مو‌به‌مو با مسیر و نام واقعی همان فایل داخل packages\/ یکی باشد/);
    assert.match(text, /"packages\/01-riazi-sheshom-dars-1\.cmq\.zip"/);
    // The old Persian-name rule is gone from every instruction line.
    assert.doesNotMatch(text, /با نام فارسی|همهٔ نام‌های فارسی را با کدگذاری UTF-8/);
    assert.doesNotMatch(text, /ریاضی ششم - درس|ریاضی ششم - فصل|ریاضی ششم\.cmq\.zip/);
    assert.match(text, /نام فایل همیشه فینگلیش است/);
    assert.match(text, /فقط حروف کوچک لاتین \(a-z\)، ارقام لاتین \(0-9\) و خط تیره مجاز است/);
    assert.match(text, /پسوند دقیقاً \.cmq\.zip است و هیچ بخشی بعد از آن نمی‌آید/);
    // Only the file name changes: the visible content stays Persian.
    assert.match(text, /این قاعده فقط برای نام فایل و مسیر خروجی است؛ متن فارسی سؤال‌ها، manifest، گزارش معلم و عنوان‌های نمایشی بدون تغییر و فارسی می‌مانند/);
  }
});

test('the original-type mode still preserves essays and short answers', () => {
  const keep = prompt.build({ autoGradeOnly: false });
  assert.ok(keep.includes(KEEP_MARK));
  assert.equal(keep.includes(AUTO_MARK), false);
  assert.match(keep, /سؤال تشریحی را به نوع دیگری تبدیل نکن/);
  assert.match(keep, /answer\.value سؤال تشریحی را null و answer\.provenance را "unknown" بگذار/);
  assert.match(keep, /سؤال پاسخ کوتاه را به نوع دیگری تبدیل نکن/);
  assert.match(keep, /توضیح مستقل و دانش‌آموزپسند در فیلد explanation/);
  assert.doesNotMatch(keep, /آن را در فیلد explanation استخراج کن/);
  assert.match(keep, /- essay:/);
  assert.match(keep, /- short_answer:/);
  assert.notEqual(keep, prompt.build());
  assert.match(keep, /بارم نهایی طبق بخش بارم‌بندی کل آزمون بین همه سؤال‌های باقی‌مانده به ۲۰ نمره تنظیم می‌شود/);
});

test('both modes always set the final exam total to 20 without asking the teacher', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.match(text, /بارم کل هر آزمون مستقل، بدون استثنا ۲۰ نمره است/);
    assert.match(text, /هرگز بارم کل یا بارم سؤال‌ها را از معلم نپرس/);
    assert.match(text, /سؤال‌های حذف‌شده، ناخوانا، تکراری یا غیرقابل‌تبدیل همان آزمون هیچ سهمی از ۲۰ نمرهٔ آن آزمون ندارند/);
    assert.match(text, /مقدار manifest\.totalScore را دقیقاً ۲۰ ثبت کن/);
    assert.match(text, /مجموع score تمام سؤال‌های موجود در questions\.json هر بستهٔ مستقل باید دقیقاً ۲۰ باشد/);
    assert.doesNotMatch(text, /بارم کل آزمون را بپرس/);
    assert.doesNotMatch(text, /تأیید بارم‌های پیشنهادی/);
  }
  const text = prompt.build();
  const questionFileSection = text.slice(text.indexOf('## questions.json'), text.indexOf('## انواع سؤال و شکل answer.value'));
  assert.doesNotMatch(questionFileSection, /"totalScore"/);
  assert.match(text, /حداقل مجاز هر سؤال ۰٫۲۵ و حداکثر مجاز ۱۰۰/);
  assert.match(text, /بیش از ۸۰ است/);
  assert.match(text, /بزرگ‌ترین باقیمانده/);
});

test('manifest metadata is generated from the final package, not the available type list', () => {
  const text = prompt.build();
  assert.match(text, /questionCount، questionTypes و assetCount را بر اساس محتوای واقعاً نهایی محاسبه کن/);
  assert.match(text, /questionTypes فقط انواعی را فهرست کند که حداقل یک سؤال از آن‌ها واقعاً در ZIP وجود دارد/);
  assert.match(text, /grade در قرارداد فعلی فیلد سطح بسته است/);
  assert.match(text, /grade در سطح manifest\.source ثبت می‌شود، نه در هر سؤال/);
  assert.match(text, /اگر امکان محاسبه SHA-256 نداری، فیلد integrity را حذف کن/);
  const manifest = text.slice(text.indexOf('## manifest.json'), text.indexOf('## شناسنامهٔ سند منبع'));
  assert.match(manifest, /\"questionCount\": 1/);
  assert.match(manifest, /\"assetCount\": 0/);
  assert.match(manifest, /\"totalScore\": 20/);
  assert.match(manifest, /\"questionTypes\": \[\"single_choice\"\]/);
  const questions = text.slice(text.indexOf('## questions.json'), text.indexOf('## انواع سؤال و شکل answer.value'));
  assert.match(questions, /\"score\": 20/);
});

test('difficulty is determined per question and not left missing', () => {
  const text = prompt.build();
  assert.match(text, /دقیقاً یکی از این سه مقدار را در فیلد difficulty بگذار/);
  assert.match(text, /difficulty را برای سؤال نهایی خالی نگذار/);
});

test('the prompt keeps source-only constraints and transparent per-question reporting', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.match(text, /## منبع مطلق \(غیرقابل‌مذاکره\)/);
    assert.match(text, /استفاده از دانش عمومی، حافظهٔ مدل، اینترنت، وب‌سایت یا هر منبع بیرونی/);
    assert.match(text, /## اعتبارسنجی محتوایی و گزارش پیش از تحویل ZIP/);
    assert.match(text, /خطای محتوایی یک سؤال، کل بسته را رد نمی‌کند/);
    assert.match(text, /هیچ بارمی نباید خالی بماند/);
    assert.match(text, /شماره و علت رد آن در گزارش می‌آید/);
  }
});

test('batch input processes every PDF independently and emits one outer ZIP with separate CMQ packages', () => {
  const text = prompt.build();
  assert.match(text, /ورودی می‌تواند یکی از این سه حالت باشد: یک PDF مستقل، چند PDF مستقل، یا یک فایل ZIP شامل چند PDF/);
  assert.match(text, /هر PDF را از ابتدا تا انتها و مستقل از بقیه تحلیل کن/);
  assert.match(text, /هرگز سؤال‌ها، صفحات، پاسخ‌ها، تصاویر، توضیحات یا شواهد دو فایل را با یکدیگر ترکیب نکن/);
  assert.match(text, /هر PDF یک آزمون مستقل است/);
  assert.match(text, /پرسش تکمیلی دسته‌ای/);
  assert.match(text, /فقط یک بلوک «پرسش تکمیلی دسته‌ای» و یک‌باره بپرس/);
  assert.match(text, /هر آزمون مستقل باید بارم کل ۲۰ نمرهٔ خودش را داشته باشد/);
  assert.match(text, /نام دقیق فایل و فیلد نامشخص/);
  assert.match(text, /اگر فقط یک PDF معتبر وجود دارد/);
  assert.match(text, /exam-batch\.zip/);
  assert.match(text, /batch-manifest\.json/);
  assert.match(text, /batch-report\.md/);
  assert.match(text, /هر آزمون مستقل باید بارم کل ۲۰ نمرهٔ خودش را داشته باشد/);
  assert.match(text, /بدون تغییر ساختار یا نیاز به ویرایش دستی/);
  assert.match(text, /فقط همان فایل را ناموفق یا نیازمند بررسی ثبت کن/);
});

test('teacher-supplied package information is not silently applied to every file in a batch', () => {
  const text = prompt.build({ packageInfo: { grade: 'ششم', subject: 'ریاضی', chapter: 'فصل ۲ — کسرها' } });
  assert.match(text, /اگر ورودی یک ZIP حاوی چند PDF مستقل است/);
  assert.match(text, /این اطلاعات را خودکار به همهٔ PDFها تعمیم نده/);
  assert.match(text, /نام فایل و فیلد نامشخص را در یک فهرست پرسش تکمیلی دسته‌ای از معلم بپرس/);
});

test('teacher-supplied package information is placed in the actual CMQ fields', () => {
  const stated = prompt.build({ packageInfo: { grade: 'ششم', subject: 'ریاضی', chapter: 'فصل ۲ — کسرها' } });
  assert.match(stated, /## اطلاعات قطعی این بسته \(از معلم\)/);
  assert.match(stated, /پایه تحصیلی: «ششم»/);
  assert.match(stated, /درس: «ریاضی»/);
  assert.match(stated, /manifest\.source\.grade و manifest\.source\.subject/);
  assert.match(stated, /فیلد grade جداگانه‌ای ندارد/);
  assert.doesNotMatch(stated, /فیلد grade تک‌تک سؤال‌ها/);
});

test('prompt version 3.10.0 is carried into both built prompt modes', () => {
  assert.equal(prompt.version, '3.10.0');
  assert.ok(prompt.build().includes('نسخهٔ پرامپت: ' + prompt.version));
  assert.ok(prompt.build({ autoGradeOnly: false }).includes('promptVersion": "' + prompt.version));
});

test('the source answer sheet is the authority, and a conflict with it is reported', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    // The two shapes a source can arrive in, and the rule for each of them.
    assert.match(text, /منبع راه‌حل تشریحی کامل دارد/);
    assert.match(text, /منبع فقط جواب نهایی ۴۹ را دارد/);
    assert.match(text, /در حالت دوم فقط همان جواب نگه داشته می‌شود و روش تازه‌ای ساخته نمی‌شود/);
    // A generated answer that disagrees with the source is reported, never
    // swapped in for it.
    assert.match(text, /اگر نتیجهٔ محاسبهٔ تو با پاسخ پاسخ‌نامهٔ منبع یکی نبود/);
    assert.match(text, /هرگز پاسخ خودت را جای پاسخ منبع نگذار/);
    // Simplifying the language may not change the method, the steps or the result.
    assert.match(text, /فقط زبان، جمله‌بندی و واژگان آن را برای پایهٔ دانش‌آموز ساده‌تر کن/);
    assert.match(text, /ترتیب مراحل، رابطه‌های ریاضی، اعداد، استدلال و نتیجه نباید تغییر کند/);
  }
});

test('student-facing explanations are clear, source-free and format maths left-to-right in both modes', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.match(text, /## توضیح آموزشی قابل نمایش به دانش‌آموز \(قاعدهٔ قطعی\)/);
    assert.match(text, /فیلد explanation متن نهایی‌ای است که ممکن است پس از انتشار نتیجه مستقیماً به دانش‌آموز نمایش داده شود/);
    assert.match(text, /هرگز در explanation به «پاسخ‌نامه»، «کلید پاسخ»، شمارهٔ صفحه، PDF، فایل، سند یا منبع استخراج ارجاع نده/);
    assert.match(text, /منشأ پاسخ، شمارهٔ صفحه، روش تبدیل سؤال، میزان اطمینان، ابهام OCR و هر توضیح دربارهٔ کار مدل را فقط در بخش داخلی\/گزارش مربوط ثبت کن/);
    assert.match(text, /با \$\.\.\.\$ برای فرمول درون‌خطی یا \$\$\.\.\.\$\$ برای فرمول مستقل محصور کن/);
    assert.match(text, /چپ‌به‌راست و با ترتیب استاندارد ریاضی/);
    assert.match(text, /ترتیب عملوندها و عملگرها را هرگز برای راست‌چین شدن متن فارسی برعکس نکن/);
    assert.ok(text.includes(String.fromCharCode(36) + '۳۹' + '\\times ۲+۱=۷۹' + String.fromCharCode(36)));
    // A display formula keeps a line of its own, and a written calculation stays
    // real LaTeX instead of degrading to OCR text or «عدد/عدد».
    assert.match(text, /فرمول مستقل یا چندخطی را در خط جداگانه و بین دو \$\$ بگذار/);
    assert.match(text, /کسر را با \\frac بنویس، توان را با \^ و پرانتزها را کامل بگذار/);
    assert.ok(
      text.includes(String.fromCharCode(36, 36) + '۳۹ \\times ۲ + ۱ = ۷۹' + String.fromCharCode(36, 36)),
      'the worked example shows the display formula between the Persian sentences'
    );
    assert.doesNotMatch(text, /روش تبدیل را در explanation کوتاه توضیح بده/);
  }
});


test('the answer sheet in the uploaded file outranks every other rule', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.ok(text.includes('## پاسخ‌نامهٔ منبع: مرجع اصلی و الزام‌آور (قاعدهٔ قطعی)'), 'one section states the rule in both modes');
    assert.match(text, /همان پاسخ‌نامه مرجع اصلی تولید پاسخ است/);
    assert.match(text, /مدل حق ندارد پاسخ متفاوت، نتیجهٔ دیگر یا روش حل دیگری را با اتکا به دانش خودش جایگزین کند/);
    // The steps of the source solution are kept, in order.
    assert.match(text, /همهٔ مراحل و منطق آن را به همان ترتیب حفظ کن/);
    // Simplification is about language only.
    assert.match(text, /فقط زبان، جمله‌بندی و واژگان آن را برای پایهٔ دانش‌آموز ساده‌تر کن/);
    assert.match(text, /محتوای علمی، ترتیب مراحل، رابطه‌های ریاضی، اعداد، استدلال و نتیجه نباید تغییر کند/);
    assert.match(text, /ساده‌سازی به معنای حذف مرحلهٔ مهم یا جایگزین‌کردن روش منبع با یک روش دلخواه نیست/);
    // A final answer alone stays exactly that answer.
    assert.match(text, /اگر پاسخ‌نامه فقط جواب نهایی دارد، همان جواب را دقیقاً نگه دار و روش حلی از خودت نساز/);
    // Nothing is guessed, and a conflict is reported instead of silently fixed.
    assert.match(text, /ناقص، ناخوانا، مبهم یا متناقض است، آن را با حدس یا دانش خودت کامل نکن/);
    assert.match(text, /تعارض را گزارش کن؛ پاسخ را بی‌صدا اصلاح نکن/);
    // Where the answer came from belongs to the teacher, not to the student.
    assert.match(text, /اطلاعات مربوط به صفحه، فایل، PDF، OCR، مدل و فرایند تبدیل فقط در گزارش داخلی معلم/);
    assert.match(text, /هرگز وانمود نکن که پاسخ از منبع استخراج شده است/);
  }
});

test('the source answer sheet outranks the general explanation rules in both modes', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    // The precedence is stated where the answer sheet is defined…
    assert.match(text, /اولویت این بخش بر همهٔ دستورهای عمومی توضیح آموزشی/);
    assert.match(text, /در حالت فقط جواب نهایی الزام‌آور نیست/);
    // …and again where the explanation rules are, so neither section can be read alone.
    assert.match(text, /این بخش تابع بخش «پاسخ‌نامهٔ منبع: مرجع اصلی و الزام‌آور \(قاعدهٔ قطعی\)» است/);
  }
});

test('«why is this right» is required only when the source states a solution', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.match(text, /اگر پاسخ‌نامهٔ منبع راه‌حل یا استدلال دارد، در پایان روشن بگو چرا این پاسخ درست است/);
    assert.match(text, /در این حالت توضیحی که فقط جواب نهایی را تکرار کند قابل قبول نیست/);
    // The unconditional demand that contradicted the final-answer-only shape is gone.
    assert.doesNotMatch(text, /- در پایان روشن بگو چرا این پاسخ درست است؛/);
    // A source that states only the answer is explained without inventing a method.
    assert.match(text, /اگر پاسخ‌نامهٔ منبع فقط جواب نهایی دارد، این الزام بر آن اعمال نمی‌شود/);
    assert.match(text, /هیچ دلیل، روش، فرمول، رابطه یا استدلال تازه‌ای نساز/);
    assert.match(text, /کوتاه‌بودن توضیح در این حالت نقص نیست/);
  }
});

test('the computational instruction is subordinated to the source answer sheet in both modes', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    // The general «explain the relation, substitute the data, show the
    // calculation» order is conditional on the shape of the source sheet.
    assert.match(text, /دستور محاسباتی همین بخش هم تابع پاسخ‌نامهٔ منبع است و به‌تنهایی اجرا نمی‌شود/);
    assert.match(text, /اگر منبع راه‌حل تشریحی دارد، قاعده یا رابطهٔ منبع را به زبان ساده توضیح بده، داده‌های منبع را در همان رابطه جای‌گذاری کن/);
    // With a final answer only, the order cannot be carried out at all.
    assert.match(text, /اگر منبع فقط جواب نهایی دارد، این دستور اجرا نمی‌شود و فقط همان جواب را با یک جملهٔ روشن و دانش‌آموزفهم بیان می‌کنی/);
    assert.match(text, /هیچ رابطه، جای‌گذاری، محاسبه، فرمول یا استدلال تازه‌ای نمی‌سازی/);
    // No source sheet, an unclear one, and a contradictory one each have a rule.
    assert.match(text, /اگر پاسخ‌نامهٔ منبع وجود ندارد، توضیح آموزشی متناسب با پایه و محتوای سؤال مجاز است/);
    assert.match(text, /اگر پاسخ‌نامهٔ منبع مبهم یا متناقض است، آن را برای بررسی معلم گزارش کن/);
    // And no other general instruction may override the final-answer-only rule.
    assert.match(text, /هیچ دستور عمومی دیگری در این پرامپت .* نمی‌تواند قاعدهٔ «فقط جواب نهایی» را نقض کند/);
    // The unconditional order it replaced is gone, so the two cannot be read
    // against each other.
    assert.doesNotMatch(
      text,
      /- در سؤال‌های محاسباتی، قاعده یا رابطهٔ مورد استفاده را به زبان ساده توضیح بده، داده‌ها را در رابطه جای‌گذاری کن و محاسبه را تا نتیجهٔ نهایی نشان بده؛/
    );
  }
});

test('visible numbers are Persian everywhere, and a formula keeps its order', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.match(text, /با ارقام فارسی \(۰ ۱ ۲ ۳ ۴ ۵ ۶ ۷ ۸ ۹\) نوشته می‌شوند/);
    assert.match(text, /داخل فرمول هم رقم فارسی بنویس/);
    assert.match(text, /فارسی‌بودن ارقام هرگز جهت ریاضی را تغییر نمی‌دهد/);
    assert.match(text, /فقط ارقام عوض می‌شوند؛ هیچ عدد یا عملگری جابه‌جا و معکوس نمی‌شود/);
    assert.match(text, /مقادیر عددی داده‌های سامانه .* همچنان عدد لاتین می‌مانند/);
    // No LaTeX command may reach the student outside a formula.
    assert.match(text, /هیچ دستور LaTeX خام نباید بیرون از محدودهٔ فرمول بیاید/);
    assert.match(text, /برای سه‌نقطه از نویسهٔ … استفاده کن/);
    assert.match(text, /«۵، ۹، ۱۳، ۱۷، …»/);
    // The old instruction that asked for Latin digits inside formulas is gone.
    assert.doesNotMatch(text, /داخل عبارت ریاضی از رقم‌های لاتین/);
  }
});

test('the acceptance fixture states the source sheet, the explanation and both source shapes', () => {
  for (const text of [prompt.build(), prompt.build({ autoGradeOnly: false })]) {
    assert.ok(text.includes('## نمونهٔ مرجع پذیرش پاسخ‌نامه (قاعدهٔ قطعی)'));
    assert.match(text, /پاسخ نهایی: ۴۹/);
    assert.match(text, /اختلاف هر دو جملهٔ پیاپی ۴ است/);
    assert.match(text, /از جملهٔ اول تا جملهٔ دوازدهم، ۱۱ فاصله داریم/);
    assert.match(text, /\$\$۵ \+ ۱۱ \\times ۴ = ۴۹\$\$/, 'the display formula is Persian and left-to-right');
    assert.match(text, /\(۱\) منبع راه‌حل تشریحی کامل دارد؛ \(۲\) منبع فقط جواب نهایی ۴۹ را دارد/);
    assert.match(text, /در هیچ‌کدام پاسخ نهایی یا روش معتبر منبع تغییر نمی‌کند/);
    assert.match(text, /هیچ دستور LaTeX خام و هیچ علامت \$ بی‌جفت بیرون از فرمول در خروجی نماند/);
  }
});

test('the prompt declares the package version the reader exports', () => {
  // One package-format version in code: the prompt reads it from the reader, so
  // a built package can never declare a contract the reader does not know.
  assert.equal(prompt.schemaVersion, '1.1.0');
  assert.equal(prompt.schemaVersion, CM.CMQ.SCHEMA_VERSION);
  assert.ok(prompt.build().includes('"schemaVersion": "' + prompt.schemaVersion + '"'));
  assert.ok(prompt.build({ autoGradeOnly: false }).includes('"schemaVersion": "' + prompt.schemaVersion + '"'));
});

test('the production CMQ screen renders one builder for copy, download and preview', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'server-teacher.js'), 'utf8');
  const start = ui.indexOf('async function renderImport(body)');
  const end = ui.indexOf('Opens the server-side review session', start);
  const screen = ui.slice(start, end);
  assert.ok(start >= 0 && end > start, 'the server-rendered CMQ import screen exists');
  assert.match(screen, /const promptChoice = h\('input', \{ type: 'checkbox', checked: true \}\)/, 'the option starts enabled');
  assert.match(screen, /h\('span', \{ text: 'تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار' \}\)/, 'the option carries the new title');
  assert.match(screen, /پاسخ کوتاه و تشریحی در این حالت مجاز نیستند/, 'the explanation under the option is shown');
  assert.match(
    screen,
    /prompt\.build\(\{ autoGradeOnly: promptChoice\.checked === true, packageInfo: packageInfo\(\) \}\)/,
    'the selected state and the stated package information build the actual prompt'
  );
  assert.match(screen, /const autoGradeOnly = promptChoice\.checked === true;/, 'the ZIP is checked in the selected mode');
  assert.match(screen, /copyText\(selectedPromptText\(\)\)/, 'copy uses the selected prompt');
  assert.match(screen, /selectedPromptText\(\), 'text\/plain'\)/, 'download uses the selected prompt');
  assert.match(screen, /promptPreview\.textContent = selectedPromptText\(\)/, 'preview uses the selected prompt');
  assert.match(screen, /'xdars-cmq-prompt-v' \+ prompt\.version \+ \(promptChoice\.checked \? '-auto-grade' : '-keep-types'\)/, 'the downloaded file is named after the mode');
  assert.match(ui, /autoGradeOnly: autoGradeOnly === true/, 'the review session retains the selected mode');
  assert.match(ui, /autoGradeOnly: session\.autoGradeOnly === true/, 'each review card is gated in the same mode');
  assert.match(screen, /CM\.CMQ\.autoGradeConversionIssues\(parsed\.questions\)/, 'the package output is checked against the mode');
  assert.match(screen, /CM\.teacherDefaults\.defaultGrade\(/);
  assert.match(screen, /CM\.taxonomy\.subjectsForGrade\(infoGrade\.value, null\)/);
  assert.equal(screen.includes('prompt.text'), false, 'Production has no fixed-string fallback');
  assert.equal(/essayStaysAsIs/.test(ui), false, 'no old inverted flag survives in the production screen');
});

test('the offline CMQ screen uses the same option, mode and builder', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-import.js'), 'utf8');
  assert.match(ui, /const promptState = \{ autoGradeOnly: true \};/);
  assert.match(ui, /h\('span', \{ text: 'تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار' \}\)/);
  assert.match(ui, /CM\.CMQ_PROMPT\.build\(\{ autoGradeOnly: autoGradeOnly !== false \}\)/);
  assert.match(ui, /'xdars-cmq-prompt-v' \+ CM\.CMQ_PROMPT\.version \+ \(autoGradeOnly !== false \? '-auto-grade' : '-keep-types'\)/);
  assert.match(ui, /I\.createBatch\(result, \{ fileName: name, size: file\.size, autoGradeOnly: promptState\.autoGradeOnly \}\)/);
  assert.match(ui, /Q\.AUTO_GRADE_BLOCK_MESSAGE/);
  assert.match(ui, /CM\.taxonomy/);
  assert.equal(/essayStaysAsIs/.test(ui), false);
});
