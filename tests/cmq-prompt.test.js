'use strict';
/*
 * The CMQ extraction prompt is built, not stored: the teacher's choice about
 * essay questions has to change what the AI is told, and the copied text, the
 * downloaded file and the on-screen preview have to be the same text. These
 * tests pin the builder and the one place the UI renders it from.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const KEEP_MARK = 'سؤال‌های تشریحی (حالت فعلی: حفظ سؤال تشریحی)';
const CONVERT_MARK = 'سؤال‌های تشریحی (حالت فعلی: تبدیل به سؤال قابل تصحیح خودکار)';
const AUTO_TYPES = ['single_choice', 'multiple_select', 'true_false', 'fill_blank', 'short_answer', 'matching', 'numeric'];

const prompt = CM.CMQ_PROMPT;

test('essay questions are preserved by default', () => {
  assert.equal(prompt.options.essayStaysAsIs, true);
  const text = prompt.build();
  assert.ok(text.indexOf(KEEP_MARK) >= 0, 'the default prompt keeps essay questions');
  assert.equal(text.indexOf(CONVERT_MARK), -1, 'the default prompt does not ask for conversion');
  assert.match(text, /نوع را "essay" بگذار/);
  assert.match(text, /این سؤال دستی تصحیح می‌شود/);
});

test('turning the option off adds the conversion instruction and its rules', () => {
  const text = prompt.build({ essayStaysAsIs: false });
  assert.ok(text.indexOf(CONVERT_MARK) >= 0, 'the conversion mode is stated');
  assert.equal(text.indexOf(KEEP_MARK), -1, 'the keep rule is gone');
  AUTO_TYPES.forEach((type) => {
    assert.ok(text.indexOf('- ' + type + ':') >= 0, type + ' is offered as a target type');
  });
  assert.match(text, /مفهوم علمی و آموزشی سؤال، سطح آن و بارم آن را تغییر نده/);
  assert.match(text, /پاسخ نامطمئن یا ساختگی ممنوع است/);
  assert.match(text, /گزینه‌های تازه و انحرافیِ علمی و بی‌ابهام ساخت/);
  assert.match(text, /هیچ استثنایی برای خروجی تشریحی وجود ندارد/);
  assert.match(text, /type برابر \"essay\" برای هیچ سؤال خروجی مجاز نیست/);
  assert.match(text, /ZIP نهایی نساز/);
  assert.match(text, /answer.value برابر null یا provenance برابر unknown برای سؤال تبدیل‌شده مجاز نیست/);
  assert.match(text, /برای سؤال غیرتشریحی پاسخ نساز و provenance را "unknown" بگذار؛ برای سؤال تشریحیِ در حال تبدیل هم پاسخ را فقط از کلید یا متن منبع بردار/);
  assert.doesNotMatch(text, /نبود کلید پاسخ: هیچ پاسخی نساز؛ provenance برابر "unknown" و warning بده/);
  assert.doesNotMatch(text, /آن را \"essay\" نگه دار/);
  assert.doesNotMatch(text, /تبدیل نکن؛ سؤال تشریحی با warning بهتر/);
});

test('the option really changes the prompt instead of only its label', () => {
  const keep = prompt.build({ essayStaysAsIs: true });
  const convert = prompt.build({ essayStaysAsIs: false });
  assert.notEqual(keep, convert);
  assert.ok(keep.split('\n')[0] === convert.split('\n')[0], 'the header is shared');
  assert.ok(Math.abs(keep.length - convert.length) > 200, 'the rule block itself differs, not only a label');
  assert.ok(keep.split('\n').length > 50, 'the prompt keeps its full contract');
});

test('the prompt asks for difficulty, marks, subject and lesson per question', () => {
  const text = prompt.build();
  assert.match(text, /"difficulty": "medium"/);
  assert.match(text, /"totalScore": 20/);
  assert.match(text, /"lesson": 3/);
  assert.match(text, /"lessonTo": null/);
  assert.match(text, /"chapter": "فصل ۲ — کسرها"/);
  assert.match(text, /مجموع score همهٔ سؤال‌ها باید دقیقاً برابر totalScore باشد/);
  assert.match(text, /سطح قطعی جعلی نساز/);
  assert.match(text, /یک بلوک کوتاه و یک‌باره از پرسش‌ها/);
});

test('the prompt allows no source other than the uploaded document', () => {
  const keep = prompt.build();
  const convert = prompt.build({ essayStaysAsIs: false });
  [keep, convert].forEach((text) => {
    assert.match(text, /## منبع مطلق \(غیرقابل‌مذاکره\)/);
    assert.match(text, /استفاده از دانش عمومی، حافظهٔ مدل، اینترنت، وب‌سایت یا هر منبع بیرونی/);
    assert.match(text, /اگر در فایل بارگذاری‌شده وجود ندارد، نباید در سؤال، گزینه، پاسخ یا توضیح بیاید/);
    assert.match(text, /دامنهٔ اطلاعات سؤال را گسترش نده/);
    assert.match(text, /برچسب‌های explicit و inferred به‌تنهایی دلیل اعتبار نیستند/);
    assert.doesNotMatch(text, /با دانش علمی معتبر و متناسب با پایهٔ تحصیلی مستقل حل کن/);
    assert.doesNotMatch(text, /پاسخ را با دانش علمی معتبر حل کن/);
  });
});

test('the prompt asks for a per-question content report before the ZIP', () => {
  const text = prompt.build();
  assert.match(text, /## اعتبارسنجی محتوایی و گزارش پیش از تحویل ZIP/);
  assert.match(text, /خطای محتوایی یک سؤال، کل بسته را رد نمی‌کند/);
  assert.match(text, /هیچ سؤالی بی‌صدا حذف نمی‌شود/);
  assert.match(text, /تعداد کل سؤال‌های استخراج‌شده، تعداد تأییدشده، تعداد ردشده/);
  assert.match(text, /خطاهای ساختاری و امنیتی همچنان کل بسته را متوقف می‌کنند/);
  assert.match(text, /فقط سؤال‌های معتبر و تأییدشده در بستهٔ نهایی باشند/);
});

test('the prompt collects the package information from the teacher instead of claiming the app extracts the file', () => {
  const stated = prompt.build({ packageInfo: { grade: 'ششم', subject: 'ریاضی', chapter: 'فصل ۲ — کسرها' } });
  const bare = prompt.build();
  // The package information is what the teacher states before generating the
  // file, and the assistant must copy it verbatim — never invent it.
  assert.match(stated, /## اطلاعات قطعی این بسته \(از معلم\)/);
  assert.match(stated, /این مقادیر را عیناً در manifest\.source \(grade و subject\) و در فیلد grade و subject و chapter تک‌تک سؤال‌ها ثبت کن/);
  assert.match(stated, /پایه تحصیلی: «ششم»/);
  assert.match(stated, /درس: «ریاضی»/);
  assert.match(stated, /فصل یا مبحث: «فصل ۲ — کسرها»/);
  // What the teacher did not state is asked for before any output, not guessed.
  assert.match(bare, /اگر پایه در پرامپت و در فایل مشخص نیست، پیش از هر خروجی و فقط یک بار از معلم بپرس/);
  assert.match(bare, /## پرسش‌های تکمیلی از معلم/);
  assert.match(bare, /فیلدهای اجباری که اگر مشخص نیستند باید پرسیده شوند: پایه تحصیلی، درس، فصل یا مبحث، بارم کل آزمون و محدودهٔ درس/);
  assert.equal(bare.indexOf('پایه تحصیلی: «'), -1);
  [bare, stated].forEach((text) => {
    // The teacher's own review is the final decision, so the prompt must not
    // claim the app extracts or verifies the uploaded file itself, and must not
    // ask for the package page text as a stand-in: that text proves nothing.
    assert.match(text, /تأیید نهایی را خودِ معلم انجام می‌دهد/);
    assert.match(text, /هیچ فیلدی را برای «اثبات از منبع» یا «تطبیق با فایل» پر نکن/);
    assert.match(text, /## شناسنامهٔ سند منبع در منیفست \(source\)/);
    assert.match(text, /آرایهٔ source\.pages لازم نیست/);
    assert.match(text, /source\.sha256/);
    assert.doesNotMatch(text, /لازم برای تطبیق خودکار/);
    assert.doesNotMatch(text, /"pages": \[/);
  });
});

test('the prompt version is bumped and carried in the text', () => {
  assert.equal(prompt.version, '1.8.0');
  assert.notEqual(prompt.version, '1.7.0', 'the policy change ships under a new prompt version');
  assert.ok(prompt.build().indexOf('نسخهٔ پرامپت: ' + prompt.version) >= 0);
  assert.ok(prompt.build({ essayStaysAsIs: false }).indexOf('promptVersion": "' + prompt.version) >= 0);
});

test('the production CMQ screen uses one essay-choice builder for copy, download and preview', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'server-teacher.js'), 'utf8');
  const start = ui.indexOf('async function renderImport(body)');
  const end = ui.indexOf('Opens the server-side review session', start);
  const screen = ui.slice(start, end);
  assert.ok(start >= 0 && end > start, 'the server-rendered CMQ import screen exists');
  assert.match(screen, /const promptChoice = h\('input', \{ type: 'checkbox', checked: true \}\)/, 'the option starts enabled');
  assert.match(
    screen,
    /prompt\.build\(\{ essayStaysAsIs: promptChoice\.checked, packageInfo: packageInfo\(\) \}\)/,
    'the selected state and the stated package information build the actual prompt'
  );
  // The package information is the teacher's own input, collected on the same
  // screen and required before the prompt is copied or downloaded.
  assert.match(
    screen,
    /const packageInfo = \(\) => \(\{\s*grade: infoGrade\.value,\s*subject: infoSubject\.value\.trim\(\),\s*chapter: infoChapter\.value\.trim\(\)\s*\}\);/,
    'the screen collects grade, subject and chapter from the teacher'
  );
  assert.match(screen, /if \(!info\.grade\) return/, 'the grade is a mandatory package field');
  assert.match(screen, /if \(!info\.subject\) return/, 'the subject is a mandatory package field');
  assert.match(screen, /copyText\(selectedPromptText\(\)\)/, 'copy uses the selected prompt');
  assert.match(screen, /selectedPromptText\(\), 'text\/plain'\)/, 'download uses the selected prompt');
  assert.match(screen, /promptPreview\.textContent = selectedPromptText\(\)/, 'preview uses the selected prompt');
  assert.match(screen, /CM\.CMQ\.autoGradeConversionIssues\(parsed\.questions\)/, 'conversion mode rejects non-gradable package output');
  assert.match(ui, /autoGradeOnly: autoGradeOnly === true/, 'the review session retains the selected conversion mode');
  assert.equal(screen.includes('prompt.text'), false, 'Production has no fixed-string fallback');
});

test('the prompt never permits an empty question score in the final ZIP', () => {
  const text = prompt.build();
  assert.match(text, /هیچ بارمی نباید خالی بماند/);
  assert.match(text, /score خالی، null، صفر، منفی یا غیرعددی مطلقاً ممنوع است/);
  assert.match(text, /تا دریافت پاسخ، استخراج را متوقف کن و ZIP نهایی نساز/);
  assert.match(text, /تا پیش از تأیید، ZIP نهایی نساز/);
  assert.doesNotMatch(text, /score سؤال‌ها را خالی بگذار/);
});

test('the default text is the default build, for callers that only need a string', () => {
  assert.equal(prompt.text, prompt.build({ essayStaysAsIs: true }));
  assert.equal(prompt.text, prompt.build());
});
