'use strict';
/*
 * The CMQ Xdars extraction prompt is built, not stored: the teacher's choice
 * about the fully automatic mode has to change what the AI is told, and the
 * copied text, the downloaded file and the on-screen preview have to be the
 * same text. These tests pin the builder and the one place each UI renders it
 * from.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const AUTO_MARK = '## حالت تولید: تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار';
const KEEP_MARK = '## حالت تولید: حفظ نوع اصلی سؤال‌ها';
// The six package types the live grader scores by itself.
const AUTO_TYPES = ['single_choice', 'multiple_select', 'true_false', 'fill_blank', 'matching', 'numeric'];

const prompt = CM.CMQ_PROMPT;

test('the fully automatic mode is the default (requirement 1)', () => {
  assert.equal(prompt.options.autoGradeOnly, true);
  const text = prompt.build();
  assert.ok(text.indexOf(AUTO_MARK) >= 0, 'the default prompt asks for automatic formats');
  assert.equal(text.indexOf(KEEP_MARK), -1, 'the default prompt does not offer the keep-types mode');
  assert.equal(prompt.text, prompt.build());
});

test('the default prompt never allows short_answer (requirement 2)', () => {
  const text = prompt.build();
  assert.equal(text.indexOf('- short_answer:'), -1, 'short answer is not offered as a target type');
  assert.match(text, /دو نوع زیر در این حالت مطلقاً ممنوع‌اند: short_answer و essay/);
  assert.match(text, /حتی اگر پاسخ سؤال فقط یک واژه باشد، سؤال پاسخ کوتاه نساز/);
  assert.match(text, /هر سؤال خروجی که essay یا short_answer باشد.*فقط همان سؤال را از ZIP نهایی حذف کن/);
});

test('auto-grade mode keeps valid questions when an individual question cannot be converted', () => {
  const text = prompt.build();
  assert.match(text, /فقط همان سؤال را از ZIP نهایی حذف کن/);
  assert.match(text, /سایر سؤال‌های معتبر را حفظ کن/);
  assert.match(text, /questionCount، تعداد انواع سؤال، totalScore و مجموع بارم‌ها/);
  assert.match(text, /اگر حداقل یک سؤال معتبر باقی مانده است، ZIP را با همان سؤال‌ها تولید کن/);
  assert.match(text, /فقط اگر هیچ سؤال معتبری باقی نمانده است ZIP تولید نکن/);
  assert.doesNotMatch(text, /اگر حتی یک سؤال خروجی essay یا short_answer داشته باشد.*ZIP نهایی را تولید نکن/);
});

test('the default prompt can not produce an essay output (requirement 3)', () => {
  const text = prompt.build();
  assert.equal(text.indexOf('- essay:'), -1, 'essay is not offered as a target type');
  assert.match(text, /تمام سؤال‌های تشریحی منبع را جداگانه بررسی کن/);
  assert.match(text, /نوع اصلی سؤال را در originalType نگه دار/);
});

test('the six auto-gradable types are the conversion targets (requirement 4)', () => {
  const text = prompt.build();
  AUTO_TYPES.forEach((type) => {
    assert.ok(text.indexOf('- ' + type + ':') >= 0, type + ' is offered as a target type');
  });
  assert.deepEqual(prompt.autoGradeTypes, AUTO_TYPES);
});

test('the prompt does not push single-choice or short answers as the default (requirement 5)', () => {
  const text = prompt.build();
  assert.match(text, /به‌صورت پیش‌فرض همهٔ سؤال‌ها را تک‌گزینه‌ای نساز/);
  assert.match(text, /تا حد امکان در یک بسته از چند نوع سؤال مختلف استفاده کن/);
  assert.doesNotMatch(text, /همهٔ سؤال‌ها را تک‌گزینه‌ای بساز/);
  assert.doesNotMatch(text, /پاسخ کوتاه بهترین گزینه/);
  assert.match(text, /هیچ نوع سؤال را به‌صورت تصادفی انتخاب نکن/);
});

test('each type is chosen from the concept and the educational goal (requirement 6)', () => {
  const text = prompt.build();
  assert.match(text, /ابتدا مفهوم، هدف آموزشی، سطح دشواری و پاسخ مورد انتظار را تشخیص بده/);
  assert.match(text, /multiple_select: وقتی مفهوم سؤال واقعاً چند پاسخ صحیح مستقل دارد/);
  assert.match(text, /true_false: وقتی می‌توان یک گزارهٔ روشن، دقیق و قابل داوری ساخت/);
  assert.match(text, /matching: وقتی سؤال شامل ارتباط چند مفهوم/);
  assert.match(text, /numeric: وقتی سؤال واقعاً با محاسبه و پاسخ عددی مشخص قابل سنجش است/);
  assert.match(text, /نوع سؤال باید با هدف آموزشی تناسب داشته باشد/);
});

test('the answer structure follows the real CMQ contract (requirements 5 and 7)', () => {
  const text = prompt.build();
  assert.match(text, /fill_blank: پاسخ در answer\.value و تمام صورت‌های جایگزین معتبر در فیلد acceptedAnswers/);
  assert.match(text, /برای هر سؤال فقط یک جای خالی بساز/);
  assert.match(text, /matching: آرایهٔ جفت‌های کامل با دو طرف مشخص و حداقل دو جفت/);
  assert.match(text, /numeric: مقدار عددی واقعی و قابل خواندن/);
  assert.match(text, /هیچ سؤال خودکاری نباید answer\.value برابر null یا provenance برابر "unknown" داشته باشد/);
  assert.match(text, /هیچ شاخص پاسخ صحیحی نباید بیرون از محدودهٔ گزینه‌ها باشد/);
  assert.match(text, /بارم، سطح دشواری، پایه و سایر اطلاعات اجباری سؤال‌ها دست‌نخورده و کامل باقی بمانند/);
});

test('an impossible conversion is reported instead of being forced (requirement 4 of the master prompt)', () => {
  const text = prompt.build();
  assert.match(text, /### حالت ناممکن/);
  assert.match(text, /آن سؤال را برای تصمیم معلم نگه دار/);
  assert.match(text, /به دلیل مشکل یک سؤال، کل فایل را رد نکن/);
  assert.match(text, /اگر هیچ سؤال معتبری قابل تولید نیست، بستهٔ نهایی قابل ورود تولید نکن/);
});

test('turning the option off keeps each source question type (requirement 11)', () => {
  const keep = prompt.build({ autoGradeOnly: false });
  assert.ok(keep.indexOf(KEEP_MARK) >= 0, 'the keep-types mode is stated');
  assert.equal(keep.indexOf(AUTO_MARK), -1, 'the automatic instruction is gone');
  assert.match(keep, /سؤال تشریحی را به نوع دیگری تبدیل نکن/);
  assert.match(keep, /answer\.value سؤال تشریحی را null و answer\.provenance را "unknown" بگذار/);
  assert.match(keep, /سؤال پاسخ کوتاه را به نوع دیگری تبدیل نکن/);
  assert.match(keep, /- essay:/, 'essay stays an allowed output type');
  assert.match(keep, /- short_answer:/, 'short answer stays an allowed output type');
  const auto = prompt.build({ autoGradeOnly: true });
  assert.notEqual(keep, auto);
  assert.ok(Math.abs(keep.length - auto.length) > 200, 'the rule block itself differs, not only a label');
});

test('the prompt is CMQ Xdars and keeps the technical format id (requirement 15)', () => {
  const text = prompt.build();
  assert.match(text, /سامانهٔ Xdars/);
  assert.match(text, /استاندارد CMQ Xdars/);
  assert.doesNotMatch(text, /ClassManager Question Format/);
  // The package contract id is a technical identifier, not the brand.
  assert.match(text, /"format": "classmanager-cmq"/);
});

test('the prompt keeps every source-only rule and the per-question report', () => {
  [prompt.build(), prompt.build({ autoGradeOnly: false })].forEach((text) => {
    assert.match(text, /## منبع مطلق \(غیرقابل‌مذاکره\)/);
    assert.match(text, /استفاده از دانش عمومی، حافظهٔ مدل، اینترنت، وب‌سایت یا هر منبع بیرونی/);
    assert.match(text, /## اعتبارسنجی محتوایی و گزارش پیش از تحویل ZIP/);
    assert.match(text, /خطای محتوایی یک سؤال، کل بسته را رد نمی‌کند/);
    assert.match(text, /هیچ بارمی نباید خالی بماند/);
    assert.match(text, /سطح قطعی جعلی نساز/);
    assert.match(text, /فیلدهای اجباری که اگر مشخص نیستند باید پرسیده شوند: پایه تحصیلی، درس، فصل یا مبحث، بارم کل آزمون و محدودهٔ درس/);
  });
});

test('the package information the teacher states is copied verbatim', () => {
  const stated = prompt.build({ packageInfo: { grade: 'ششم', subject: 'ریاضی', chapter: 'فصل ۲ — کسرها' } });
  assert.match(stated, /## اطلاعات قطعی این بسته \(از معلم\)/);
  assert.match(stated, /پایه تحصیلی: «ششم»/);
  assert.match(stated, /درس: «ریاضی»/);
  assert.match(stated, /این مقادیر را عیناً در manifest\.source \(grade و subject\) و در فیلد grade و subject و chapter تک‌تک سؤال‌ها ثبت کن/);
});

test('the prompt version is bumped and carried in the text', () => {
  assert.equal(prompt.version, '1.9.1');
  assert.notEqual(prompt.version, '1.9.0', 'the per-question rejection correction ships under a new prompt version');
  assert.ok(prompt.build().indexOf('نسخهٔ پرامپت: ' + prompt.version) >= 0);
  assert.ok(prompt.build({ autoGradeOnly: false }).indexOf('promptVersion": "' + prompt.version) >= 0);
});

test('the production CMQ Xdars screen renders one builder for copy, download and preview', () => {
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
  // The grade comes from the shared context and the subject from the shared
  // taxonomy of that grade — never a free-text subject.
  assert.match(screen, /CM\.teacherDefaults\.defaultGrade\(/);
  assert.match(screen, /CM\.taxonomy\.subjectsForGrade\(infoGrade\.value, null\)/);
  assert.equal(screen.includes('prompt.text'), false, 'Production has no fixed-string fallback');
  assert.equal(/essayStaysAsIs/.test(ui), false, 'no old inverted flag survives in the production screen');
});

test('the offline CMQ screen uses the same option, mode and builder', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-import.js'), 'utf8');
  assert.match(ui, /const promptState = \{ autoGradeOnly: true \};/, 'the option starts enabled');
  assert.match(ui, /h\('span', \{ text: 'تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار' \}\)/);
  assert.match(ui, /CM\.CMQ_PROMPT\.build\(\{ autoGradeOnly: autoGradeOnly !== false \}\)/, 'one builder serves the screen');
  assert.match(ui, /'xdars-cmq-prompt-v' \+ CM\.CMQ_PROMPT\.version \+ \(autoGradeOnly !== false \? '-auto-grade' : '-keep-types'\)/);
  assert.match(ui, /I\.createBatch\(result, \{ fileName: name, size: file\.size, autoGradeOnly: promptState\.autoGradeOnly \}\)/, 'the batch keeps the selected mode');
  assert.match(ui, /Q\.AUTO_GRADE_BLOCK_MESSAGE/, 'the blocked question says why it can not be approved');
  assert.match(ui, /CM\.taxonomy/);
  assert.equal(/essayStaysAsIs/.test(ui), false, 'no old inverted flag survives in the offline screen');
});
