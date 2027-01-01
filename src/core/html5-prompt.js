/*
 * Prompt generator for teachers: builds a ready-to-copy instruction for an
 * external AI tool that produces an HTML5 game compatible with the Xdars game
 * bridge implemented in this repository.
 *
 * The bridge snippet below is the exact protocol the player and the API accept
 * (see docs/HTML5-GAMES.md): channel "xdars-game", version 1, and the six
 * message types. No paid AI API is involved; the prompt is built locally.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const BRIDGE_VERSION = 1;
  const CHANNEL = 'xdars-game';

  const BRIDGE_SNIPPET = [
    '<script>',
    '(function () {',
    "  var params = new URLSearchParams(window.location.search);",
    "  var nonce = params.get('nonce') || '';",
    "  var attemptId = params.get('attemptId') || '';",
    '  function send(type, payload) {',
    '    try {',
    '      window.parent.postMessage({',
    "        channel: 'xdars-game',",
    '        version: 1,',
    '        type: type,',
    '        nonce: nonce,',
    '        attemptId: attemptId,',
    '        payload: payload || {}',
    "      }, '*');",
    '    } catch (error) {}',
    '  }',
    '  window.Xdars = {',
    "    ready: function () { send('game_ready', {}); },",
    "    started: function () { send('game_started', {}); },",
    '    progress: function (percent, message) {',
    "      send('game_progress', { percent: Number(percent) || 0, message: message || '' });",
    '    },',
    '    completed: function (result) {',
    '      var payload = result || {};',
    '      send(\'game_completed\', {',
    '        score: payload.score == null ? null : Number(payload.score),',
    '        maxScore: payload.maxScore == null ? null : Number(payload.maxScore),',
    "        durationSeconds: payload.durationSeconds == null ? null : Number(payload.durationSeconds),",
    "        summary: String(payload.summary || '')",
    '      });',
    '    },',
    '    score: function (score, maxScore) {',
    "      send('game_score', { score: Number(score), maxScore: Number(maxScore) });",
    '    },',
    '    error: function (message) {',
    "      send('game_error', { message: String(message || 'خطای نامشخص') });",
    '    }',
    '  };',
    '  window.Xdars.ready();',
    '})();',
    // Escaped so the standalone build can inline this module inside a script
    // element; the string still carries the real closing tag at runtime.
    '<\/script>'
  ].join('\n');

  const DEFAULTS = {
    subject: '',
    grade: '',
    topic: '',
    objective: '',
    idea: '',
    difficulty: 'متوسط',
    language: 'فارسی',
    durationMinutes: 5,
    scoring: 'self_reported'
  };

  function clean(value, max) {
    return String(value == null ? '' : value).trim().slice(0, max || 300);
  }

  /**
   * fields: { subject, grade, topic, objective, idea, difficulty, language,
   *           durationMinutes, scoring: 'self_reported'|'none' }
   */
  function buildPrompt(fields) {
    const f = Object.assign({}, DEFAULTS, fields || {});
    const scoring = f.scoring === 'none' ? 'none' : 'self_reported';
    const language = clean(f.language, 40) || 'فارسی';
    const isPersian = /فارسی|persian|farsi|fa/i.test(language);
    const minutes = Math.max(1, Math.min(60, Number(f.durationMinutes) || 5));
    const lines = [];

    lines.push('یک بازی آموزشی کامل با فناوری HTML5 برای پلتفرم «ایکس درس» بساز.');
    lines.push('');
    lines.push('## مشخصات آموزشی');
    lines.push('- درس: ' + (clean(f.subject, 80) || '[درس را وارد کنید]'));
    lines.push('- پایهٔ تحصیلی: ' + (clean(f.grade, 60) || '[پایه را وارد کنید]'));
    lines.push('- مبحث: ' + (clean(f.topic, 120) || '[مبحث را وارد کنید]'));
    lines.push('- هدف یادگیری: ' + (clean(f.objective, 400) || '[هدف یادگیری را وارد کنید]'));
    lines.push('- ایدهٔ بازی: ' + (clean(f.idea, 600) || 'یک بازی تعاملی کوتاه که همین هدف را تمرین می‌کند.'));
    lines.push('- سطح دشواری: ' + (clean(f.difficulty, 40) || 'متوسط'));
    lines.push('- زبان رابط بازی: ' + language);
    lines.push('- مدت تقریبی بازی: حدود ' + minutes + ' دقیقه');
    lines.push('- مدل نتیجه: ' + (scoring === 'none' ? 'بدون امتیاز (فقط شرکت و تکمیل ثبت می‌شود)' : 'امتیاز خودگزارش‌شده از طریق پل ایکس درس'));
    lines.push('');

    lines.push('## خروجی مورد انتظار');
    lines.push('همهٔ فایل‌های لازم را در یک بستهٔ ZIP با ساختار زیر برگردان:');
    lines.push('```');
    lines.push('index.html');
    lines.push('assets/…   (تصویر، صدا، فونت و استایل محلی)');
    lines.push('```');
    lines.push('فایل ورودی باید دقیقاً index.html در ریشهٔ بسته باشد. همهٔ فایل‌های جانبی باید در همان بسته باشند و با مسیرهای نسبی معتبر (بدون / ابتدایی و بدون ..) ارجاع داده شوند.');
    lines.push('');

    lines.push('## قواعد فنی');
    lines.push('1. بازی باید فقط با HTML، CSS و JavaScript محلی کار کند؛ به سرور، پایگاه داده یا API بیرونی نیاز نداشته باشد.');
    lines.push('2. برای تصویر و صدا از فایل‌های محلی داخل بسته یا data URI استفاده کن؛ از لینک اینترنتی استفاده نکن.');
    lines.push('3. صفحه واکنش‌گرا باشد و در موبایل، تبلت و دسکتاپ بدون اسکرول افقی نمایش داده شود.');
    lines.push(isPersian
      ? '4. رابط بازی فارسی و راست‌به‌چپ (dir="rtl") باشد؛ اعداد و متن‌ها فارسی و خوانا باشند.'
      : '4. رابط بازی با زبان خواسته‌شده و چیدمان خوانا باشد.');
    lines.push('5. تگ <meta name="viewport" content="width=device-width, initial-scale=1"> را در index.html قرار بده.');
    lines.push('6. هیچ رمز، کلید، توکن یا آدرس API خصوصی در کد قرار نده.');
    lines.push('7. از کتابخانه‌های بیرونی فقط در صورت ضرورت و به‌صورت فایل محلی داخل بسته استفاده کن.');
    lines.push('8. خطاها را مدیریت کن: اگر فایلی بارگذاری نشد یا بازی ادامه پیدا نکرد، پیام روشن نمایش بده و رویداد game_error را بفرست.');
    lines.push('9. یک صفحهٔ پایان با پیام تشکر و خلاصهٔ نتیجه داشته باش.');
    lines.push('10. کد را خوانا و بدون کد مرده بنویس.');
    lines.push('');

    lines.push('## پل ارتباطی ایکس درس (الزامی)');
    lines.push('این قطعه را در index.html (یا فایل JS محلی که در index.html بارگذاری می‌شود) قرار بده. پروتکل دقیقاً همین است و نباید تغییر کند:');
    lines.push('```html');
    lines.push(BRIDGE_SNIPPET);
    lines.push('```');
    lines.push('');
    lines.push('رویدادها را در این لحظه‌ها بفرست:');
    lines.push('- پس از آماده‌شدن رابط: Xdars.ready() — که در قطعه به‌صورت خودکار فراخوانی می‌شود.');
    lines.push('- هنگام شروع واقعی بازی توسط دانش‌آموز: Xdars.started()');
    lines.push('- هنگام پیشرفت: Xdars.progress(درصد ۰ تا ۱۰۰، پیام اختیاری)');
    lines.push('- هنگام پایان: Xdars.completed({ score, maxScore, durationSeconds, summary })');
    if (scoring === 'none') {
      lines.push('- این بازی امتیاز ندارد؛ در پایان فقط Xdars.completed({ durationSeconds, summary }) را بدون score بفرست.');
    } else {
      lines.push('- امتیاز را در پایان با Xdars.completed({ score: عدد, maxScore: عدد, durationSeconds: ثانیه }) بفرست. این امتیاز «خودگزارش‌شده» است و ایکس درس آن را تأییدشده اعلام نمی‌کند.');
      lines.push('- اگر امتیاز در طول بازی تغییر می‌کند، می‌توانی Xdars.score(score, maxScore) را هم بفرستی؛ مقدار نهایی همان مقدار ارسالی در completed است.');
    }
    lines.push('- در صورت خطای جدی: Xdars.error("پیام خطا")');
    lines.push('');
    lines.push('پیام‌ها همیشه با ساختار { channel: "xdars-game", version: 1, type, nonce, attemptId, payload } ارسال می‌شوند. nonce و attemptId به‌صورت خودکار از آدرس صفحه خوانده می‌شوند؛ آن‌ها را تغییر نده.');
    lines.push('');
    lines.push('## تحویل نهایی');
    lines.push('در پایان، فهرست فایل‌ها و ساختار ZIP را بنویس و مطمئن شو index.html در ریشهٔ بسته قرار دارد.');
    return lines.join('\n');
  }

  // ==========================================================================
  // Game preparation studio — two dedicated generators.
  //
  //   buildConversionPrompt(...)  an existing game is repaired, not replaced.
  //   buildCreationPrompt(...)    an XML specification the AI turns into a new
  //                               single-file HTML5 game.
  //
  // Both use the bridge above verbatim: the channel, version, nonce and
  // attemptId are the protocol the player and the API actually accept.
  // ==========================================================================

  const CREATION_SPEC_VERSION = '1.0';

  /**
   * Escapes a teacher value for an XML text node or attribute value.
   * Control characters that XML 1.0 forbids are dropped, `&` is escaped first
   * so a teacher's own entity cannot survive as markup, and the value is
   * trimmed and bounded so one field cannot flood the document.
   */
  function escapeXml(value, max) {
    return String(value == null ? '' : value)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
      .trim()
      .slice(0, max || 400)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function xmlTag(name, value, max) {
    return '<' + name + '>' + escapeXml(value, max) + '</' + name + '>';
  }

  /**
   * A nested element. Multi-line children keep their own layout; a CDATA block
   * is never re-indented, so the bridge snippet stays byte-identical to the
   * protocol the player implements.
   */
  function xmlBlock(name, lines) {
    const body = [];
    lines.forEach((line) => {
      const text = String(line);
      if (text.indexOf('<![CDATA[') >= 0) {
        body.push(text);
        return;
      }
      text.split('\n').forEach((part) => body.push('  ' + part));
    });
    return ['<' + name + '>'].concat(body).concat(['</' + name + '>']).join('\n');
  }

  function xmlList(name, itemName, values) {
    return xmlBlock(name, values.map((value) => xmlTag(itemName, value)));
  }

  function oneOf(value, allowed, fallback) {
    const text = clean(value, 80);
    return allowed.indexOf(text) >= 0 ? text : fallback;
  }

  function boolText(value, fallback) {
    if (value === true || value === 'true' || value === 'yes') return 'yes';
    if (value === false || value === 'false' || value === 'no') return 'no';
    return fallback;
  }

  function formatSize(bytes) {
    const size = Number(bytes) || 0;
    if (size <= 0) return 'نامشخص';
    if (size < 1024) return size + ' بایت';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' کیلوبایت';
    return (size / 1024 / 1024).toFixed(1) + ' مگابایت';
  }

  /** The local findings of a validation report, as one readable sentence. */
  function inspectionSummary(report) {
    if (!report || !Array.isArray(report.checks)) {
      return 'بررسی ساختاری انجام نشد؛ ساختار بسته را خودت بررسی کن.';
    }
    const summary = report.summary || {};
    const parts = [
      'موفق: ' + (summary.passed || 0),
      'هشدار: ' + (summary.warning || 0),
      'ناموفق: ' + (summary.failed || 0),
      'بررسینشده: ' + (summary.notVerifiable || 0)
    ];
    const notes = report.checks
      .filter((row) => row && row.message && row.status !== 'passed')
      .slice(0, 6)
      .map((row) => row.label + ': ' + row.message);
    return parts.join(' · ') + (notes.length ? ' — ' + notes.join(' | ') : '');
  }

  const CONVERSION_DEFAULTS = {
    fileName: '',
    fileSize: 0,
    kind: 'zip',
    entryPath: 'index.html',
    fileCount: 0,
    title: '',
    subject: '',
    grade: '',
    topic: '',
    objective: '',
    difficulty: 'متوسط',
    language: 'فارسی',
    scoring: 'self_reported'
  };

  /**
   * Prompt for path 1: the teacher has a game and wants the same game repaired
   * for Xdars. The file itself is never uploaded by Xdars in this version — the
   * teacher attaches it to their own AI tool, and the prompt says so.
   */
  function buildConversionPrompt(fields) {
    const f = Object.assign({}, CONVERSION_DEFAULTS, fields || {});
    const scoring = f.scoring === 'none' ? 'none' : 'self_reported';
    const language = clean(f.language, 40) || 'فارسی';
    const isZip = f.kind === 'zip';
    const lines = [];

    lines.push('تو یک مهندس ارشد بازی‌های آموزشی HTML5 هستی که بازی‌های آمادهٔ معلمان را برای پلتفرم «ایکس‌درس» سازگار می‌کند.');
    lines.push('');
    lines.push('## مأموریت');
    lines.push('فایل بازی پیوست‌شده را کامل تحلیل کن و **همان بازی** را برای اجرا در ایکس‌درس اصلاح کن.');
    lines.push('این کار «تبدیل» است، نه «ساخت بازی جدید»: منطق، مراحل، قوانین، مکانیک‌ها، محتوای علمی، سؤال‌ها و پاسخ‌های درست همان چیزی بماند که هست.');
    lines.push('بازی را به یک پروژهٔ ساده یا نمونهٔ نمایشی تقلیل نده. اگر کد ضعیف یا نامنظم است، می‌توانی آن را بازآرایی کنی، به شرطی که رفتار بازی حفظ شود.');
    lines.push('');
    lines.push('## فایل پیوست');
    lines.push('- نام فایل: ' + (clean(f.fileName, 160) || '[فایل بازی را پیوست کن]'));
    lines.push('- حجم فایل: ' + formatSize(f.fileSize));
    lines.push('- نوع بسته: ' + (isZip ? 'ZIP (نقطهٔ ورود: ' + (clean(f.entryPath, 120) || 'index.html') + ')' : 'یک فایل HTML مستقل'));
    if (isZip) lines.push('- تعداد فایل‌های بسته: ' + (Number(f.fileCount) || 0));
    lines.push('- بررسی محلی ایکس‌درس (فقط ساختاری، بدون اجرا): ' + inspectionSummary(f.report));
    lines.push('');
    lines.push('اگر فایل پیوست نشده است، همین حالا متوقف شو و از من بخواه فایل بازی را پیوست کند؛ بازی را از روی حدس نساز.');
    lines.push('');
    lines.push('## مشخصات آموزشی (برای متن‌های داخل بازی)');
    lines.push('- نام بازی: ' + (clean(f.title, 120) || '[اختیاری — نام فعلی بازی را نگه دار]'));
    lines.push('- درس: ' + (clean(f.subject, 80) || '[در صورت نیاز]'));
    lines.push('- پایهٔ تحصیلی: ' + (clean(f.grade, 60) || '[در صورت نیاز]'));
    lines.push('- مبحث: ' + (clean(f.topic, 120) || '[در صورت نیاز]'));
    lines.push('- هدف یادگیری: ' + (clean(f.objective, 400) || '[در صورت نیاز]'));
    lines.push('- سطح دشواری: ' + (clean(f.difficulty, 40) || 'متوسط'));
    lines.push('- زبان رابط بازی: ' + language);
    lines.push('- مدل نتیجه: ' + (scoring === 'none' ? 'بدون امتیاز (فقط شرکت و تکمیل ثبت می‌شود)' : 'امتیاز خودگزارش‌شده از طریق پل ایکس‌درس'));
    lines.push('');
    lines.push('## ۱) حفظ بازی اصلی');
    lines.push('- منطق بازی، مراحل، قوانین، مکانیک‌ها و تعامل‌ها حفظ شوند.');
    lines.push('- محتوای علمی، سؤال‌ها و پاسخ‌های صحیح تغییر نکنند و اشتباه بازنویسی نشوند.');
    lines.push('- تصاویر، انیمیشن‌ها و جلوه‌های بصری خوب حفظ شوند.');
    lines.push('- بازی به یک پروژهٔ ساده یا نمونهٔ نمایشی تقلیل پیدا نکند.');
    lines.push('- هیچ مرحله، سؤال یا قابلیتی حذف نشود مگر آنکه حذف آن برای امنیت یا سازگاری فنی ضروری باشد؛ در آن صورت در پایان دقیقاً بگو چه حذف شد و چرا.');
    lines.push('');
    lines.push('## ۲) حذف مشخصات اختصاصی معلم و مدرسه');
    lines.push('- نام معلم، مدرسه، آموزشگاه و کلاس از محتوای سفارشی بازی حذف شود.');
    lines.push('- لوگو، واترمارک و سربرگ اختصاصی مدرسه یا معلم حذف شود.');
    lines.push('- تلفن، ایمیل، شناسهٔ شبکه‌های اجتماعی و نشانی شخصی حذف شود.');
    lines.push('- اطلاعات شخصی در متادیتا، عنوان صفحه، توضیحات، نام فایل‌ها، متن‌ها و کامنت‌های غیرضروری بررسی و حذف شود.');
    lines.push('- نام دانش‌آموزان و هر دادهٔ شخصی احتمالی حذف شود.');
    lines.push('- محتوای آموزشی حذف نشود؛ فقط هویت شخصی و مدرسه‌ای پاک شود.');
    lines.push('- اعلان‌های قانونی، متن مجوز کتابخانه‌ها و انتساب‌های الزامی مالکیت فکری حفظ شوند.');
    lines.push('- هیچ محتوای متعلق به دیگران به نام ایکس‌درس بازنشر یا جعل مالکیت نشود.');
    lines.push('');
    lines.push('## ۳) یکپارچه‌سازی با هویت بصری ایکس‌درس');
    lines.push('- رابط کاربری روشن، تمیز، مدرن و مناسب محیط آموزشی باشد.');
    lines.push('- رنگ‌بندی متناسب با بنفش و صورتی روشن ایکس‌درس باشد (بنفش #6d3bf5، صورتی #e64a8d، سطوح روشن و سفید).');
    lines.push('- نام برندهای شخصی یا مدرسه‌ای در رابط بازی دیده نشود.');
    lines.push('- لوگوی رسمی را فقط در صورت وجود دارایی تأییدشدهٔ پروژه به کار ببر؛ در غیر این صورت فقط نام «ایکس‌درس» را با متن بنویس.');
    lines.push('- خوانایی و جذابیت بصری بازی حفظ شود و بازی با موبایل و دسکتاپ سازگار باشد.');
    lines.push('');
    lines.push('## ۴) سازگاری فنی');
    lines.push('- تمام منابع ضروری (تصویر، صدا، فونت، استایل، اسکریپت) داخل بسته باشند.');
    lines.push('- وابستگی‌های خارجی غیرضروری حذف یا محلی‌سازی شوند؛ هیچ CDN، فونت اینترنتی یا اسکریپت بیرونی باقی نماند.');
    lines.push('- برای عملکرد اصلی بازی هیچ API یا سرویس اینترنتی لازم نباشد و هیچ درخواست شبکهٔ خارجی باقی نماند.');
    lines.push('- ارجاع‌های بیرونی را در HTML، CSS و JavaScript جست‌وجو کن و همه را محلی کن.');
    lines.push('- مسیرها نسبی و ایمن باشند (بدون مسیر مطلق، بدون ..، بدون فایل مخفی).');
    lines.push('- منبع گم‌شده یا کتابخانهٔ شکسته باقی نماند؛ هر فایل ارجاع‌داده‌شده باید در بسته موجود باشد.');
    lines.push('- از localStorage، sessionStorage و IndexedDB استفاده نکن؛ بازی در محیط sandbox با Origin مبهم اجرا می‌شود.');
    lines.push('');
    lines.push('## ۵) اتصال به ایکس‌درس');
    lines.push('قرارداد رسمی پل بازی را عیناً به کار ببر. پروتکل، channel، version، nonce و attemptId نباید تغییر کند:');
    lines.push('```html');
    lines.push(BRIDGE_SNIPPET);
    lines.push('```');
    lines.push('- پس از آماده‌شدن رابط، آماده‌بودن بازی اعلام شود.');
    lines.push('- هنگام شروع واقعی بازی توسط دانش‌آموز، شروع اعلام شود.');
    lines.push('- پیشرفت واقعی بازی گزارش شود.');
    lines.push('- پایان واقعی بازی یک‌بار و فقط یک‌بار با Xdars.completed ثبت شود و خلاصه و زمان بازی ارسال شود.');
    if (scoring === 'none') {
      lines.push('- این بازی امتیاز ندارد: در پایان فقط Xdars.completed({ durationSeconds, summary }) را بدون score بفرست و هیچ امتیازی نساز.');
    } else {
      lines.push('- امتیاز را فقط از نتیجهٔ واقعی بازی محاسبه کن و در پایان با Xdars.completed({ score, maxScore, durationSeconds, summary }) بفرست.');
      lines.push('- امتیاز هرگز ساختگی یا غیرواقعی نباشد؛ این امتیاز «خودگزارش‌شده» است و ایکس‌درس آن را تأییدشده توسط سرور اعلام نمی‌کند.');
    }
    lines.push('- خطاهای مهم با Xdars.error("پیام") گزارش شوند.');
    lines.push('- پس از پایان، نتیجه نمایش داده شود و امکان شروع مجدد کنترل‌شده وجود داشته باشد.');
    lines.push('');
    lines.push('## ۶) نوع خروجی');
    lines.push('اولویت اول، خروجی تک‌فایلی است: یک فایل `index.html` مستقل که HTML، CSS و JavaScript در همان فایل باشد، بدون فایل جانبی و بدون وابستگی به اینترنت.');
    lines.push('اگر و فقط اگر تک‌فایلی بودن به دلیل حجم یا محدودیت فنی واقعی ممکن نبود، یک بستهٔ ZIP استاندارد با `index.html` در ریشه و منابع محلی بده و در پایان صریحاً بگو چرا تک‌فایلی ممکن نشد. ZIP استثناست، نه حالت معمول.');
    lines.push('');
    lines.push('## تحویل نهایی');
    lines.push('1. فایل خروجی را کامل و قابل دریافت بده (فایل HTML یا ZIP).');
    lines.push('2. فهرست کوتاهی از تغییرات بنویس: چه چیزی پاک شد، چه چیزی محلی شد، و پل چطور وصل شد.');
    lines.push('3. هر چیزی که نتوانستی تأیید کنی (مثلاً منبعی که پیدا نشد) را صریح بگو؛ آن را «تست‌شده» معرفی نکن.');
    return lines.join('\n');
  }

  const CREATION_DEFAULTS = {
    grade: '',
    subject: '',
    topic: '',
    objective: '',
    audience: '',
    idea: '',
    genre: 'ماجراجویی',
    mechanic: 'ترکیبی',
    stages: 5,
    minutes: 5,
    difficulty: 'متوسط',
    replay: true,
    artStyle: 'کارتونی حرفه‌ای',
    story: '',
    animation: 'متوسط',
    sfx: 'ملایم',
    characters: '',
    playMode: 'solo',
    hints: true,
    screens: true,
    scoring: 'self_reported',
    language: 'فارسی'
  };

  const GENRES = ['ماجراجویی', 'معمایی', 'مسابقه‌ای', 'پلتفرمر', 'کارتی', 'حافظه', 'کشف و جست‌وجو', 'داستان تعاملی', 'جورچین', 'شبیه‌سازی', 'رقابتی', 'سایر'];
  const MECHANICS = ['انتخاب پاسخ', 'کشیدن و رهاکردن', 'مرتب‌سازی', 'حل معما', 'ساختن', 'تطبیق', 'حرکت', 'زمان‌سنجی', 'ترکیبی'];
  const ART_STYLES = ['کارتونی حرفه‌ای', 'فانتزی', 'علمی', 'مینیمال', 'فضایی', 'طبیعت', 'تاریخی', 'هندسی'];
  const ANIMATION_LEVELS = ['کم', 'متوسط', 'زیاد'];
  const PLAY_MODES = ['فردی', 'رقابتی'];

  /**
   * Prompt for path 2: a full XML specification the AI turns into a new game
   * from scratch. Every teacher value is escaped, so `<`, `>` and `&` in an
   * answer can never break the document or inject a directive tag.
   */
  function buildCreationPrompt(fields) {
    const f = Object.assign({}, CREATION_DEFAULTS, fields || {});
    const scoring = f.scoring === 'none' ? 'none' : 'self_reported';
    const language = clean(f.language, 40) || 'فارسی';
    const isPersian = /فارسی|persian|farsi|fa/i.test(language);
    const minutes = Math.max(1, Math.min(60, Number(f.minutes) || 5));
    const stages = Math.max(1, Math.min(20, Number(f.stages) || 5));
    const genre = oneOf(f.genre, GENRES, CREATION_DEFAULTS.genre);
    const mechanic = oneOf(f.mechanic, MECHANICS, CREATION_DEFAULTS.mechanic);
    const artStyle = oneOf(f.artStyle, ART_STYLES, CREATION_DEFAULTS.artStyle);
    const animation = oneOf(f.animation, ANIMATION_LEVELS, CREATION_DEFAULTS.animation);
    const playMode = oneOf(f.playMode, PLAY_MODES, CREATION_DEFAULTS.playMode);
    const difficulty = clean(f.difficulty, 40) || 'متوسط';
    const replay = boolText(f.replay, 'yes');
    const hints = boolText(f.hints, 'yes');
    const screens = boolText(f.screens, 'yes');
    const sfx = clean(f.sfx, 40) || CREATION_DEFAULTS.sfx;
    const grade = clean(f.grade, 60);
    const subject = clean(f.subject, 80);
    const topic = clean(f.topic, 120);
    const objective = clean(f.objective, 400);
    const lines = [];

    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<xdars_game_creation_spec version="' + CREATION_SPEC_VERSION + '" lang="fa" dir="rtl">');

    lines.push(xmlBlock('role', [
      xmlTag('title', 'طراح بازی آموزشی، طراح تجربهٔ کاربری، متخصص یادگیری و برنامه‌نویس ارشد HTML5'),
      xmlList('expertise', 'skill', [
        'طراحی بازی آموزشی متناسب با پایه و هدف یادگیری',
        'طراحی تجربهٔ کاربری موبایل‌محور و راست‌به‌چپ',
        'برنامه‌نویسی HTML5، CSS و JavaScript بدون هیچ وابستگی بیرونی',
        'ارزیابی کیفیت آموزشی و فنی بازی پیش از تحویل'
      ]),
      xmlTag('audience', 'دانش‌آموز ایرانی؛ محیط آموزشی مدرسه')
    ]));

    lines.push(xmlBlock('mission', [
      xmlTag('primary', 'یک بازی آموزشی HTML5 کامل، قابل بازی و تک‌فایلی بساز که هدف یادگیری زیر را تمرین کند.'),
      xmlTag('not_a_demo', 'خروجی باید بازی کامل با شروع، میانه و پایان باشد؛ صفحهٔ نمایشی، دکمهٔ بی‌عملکرد و محتوای تزئینی ممنوع است.'),
      xmlTag('autonomy', 'اگر ایدهٔ معلم ناقص است، خودت بهترین طراحی قابل اجرا را کامل کن و معلم را با پرسش‌های فنی درگیر نکن؛ هدف آموزشی را تغییر نده.'),
      xmlTag('accuracy', 'محتوا از نظر علمی دقیق باشد؛ پاسخ درست را اشتباه اعلام نکن.')
    ]));

    lines.push(xmlBlock('educational_context', [
      xmlTag('grade', grade || 'انتخاب با توجه به موضوع'),
      xmlTag('subject', subject || 'همان درس هدف یادگیری'),
      xmlTag('topic', topic || 'همان موضوع هدف یادگیری'),
      xmlTag('learning_objective', objective || 'تمرین و تثبیت مفهوم اصلی درس با تعامل واقعی'),
      xmlTag('audience_level', clean(f.audience, 120) || ('دانش‌آموز ' + (grade || 'هم‌سطح پایهٔ هدف'))),
      xmlTag('language', language),
      xmlTag('direction', isPersian ? 'rtl' : 'ltr'),
      xmlTag('duration_minutes', String(minutes)),
      xmlTag('difficulty', difficulty),
      xmlTag('result_mode', scoring)
    ]));

    lines.push(xmlBlock('learning_design', [
      xmlTag('approach', 'یادگیری فعال: دانش‌آموز در هر مرحله تصمیم می‌گیرد، بازخورد فوری می‌گیرد و مفهوم را در عمل تمرین می‌کند.'),
      xmlList('sequence', 'step', [
        'مرحلهٔ ۱: معرفی کوتاه هدف و قواعد بازی (حداکثر دو جمله).',
        'مراحل میانی: از ساده به دشوار، هر مرحله یک زیرمهارت روشن از هدف یادگیری را تمرین می‌دهد.',
        'مرحلهٔ آخر: ترکیب مفاهیم قبلی در یک چالش کوتاه.',
        'پایان: خلاصهٔ آموخته‌ها و نتیجهٔ بازی.'
      ]),
      xmlList('feedback_rules', 'rule', [
        'پاسخ درست: تأیید فوری، کوتاه و تشویق‌کننده، همراه با دلیل درست بودن.',
        'پاسخ نادرست: پیام روشن دربارهٔ اشتباه و راهنمایی برای تلاش دوباره؛ پاسخ درست فقط پس از تلاش دانش‌آموز یا در پایان نمایش داده شود.',
        'هیچ بازخوردی تمسخرآمیز یا تحقیرآمیز نباشد.'
      ]),
      xmlTag('difficulty_curve', 'دشواری با پایه و موضوع تناسب داشته باشد و از مرحلهٔ اول تا آخر پیشرفت منطقی داشته باشد؛ تکرار مکانیکی و گزینه‌های بی‌معنی ممنوع است.'),
      xmlTag('retention', 'برای تثبیت یادگیری، مفاهیم کلیدی در بیش از یک مرحله و در قالب‌های متفاوت تکرار شوند.')
    ]));

    lines.push(xmlBlock('game_concept', [
      xmlTag('teacher_idea', clean(f.idea, 800) || 'معلم ایدهٔ مشخصی نداده است؛ خودت یک ایدهٔ ساده، جذاب و قابل اجرا متناسب با هدف یادگیری طراحی کن.'),
      xmlTag('genre', genre),
      xmlTag('story_setting', clean(f.story, 300) || 'فضای داستانی کوتاه و مرتبط با موضوع درس، بدون محتوای ترسناک یا نامناسب.'),
      xmlTag('play_mode', playMode),
      xmlTag('replayable', replay),
      xmlTag('characters', clean(f.characters, 300) || 'یک شخصیت راهنما و ساده که وظیفهٔ بازی را توضیح می‌دهد؛ بدون تصویر شخص ثالث یا برند واقعی.'),
      xmlTag('hook', 'بازی باید در ده ثانیهٔ اول هدف و جذابیت خود را نشان دهد.')
    ]));

    lines.push(xmlBlock('game_mechanics', [
      xmlTag('primary_mechanic', mechanic),
      xmlTag('stages', String(stages)),
      xmlTag('rules', 'قوانین کوتاه و قابل فهم برای دانش‌آموز؛ هر قاعده در یک جمله.'),
      xmlTag('win_condition', 'کامل‌کردن همهٔ مراحل و رسیدن به صفحهٔ پایان با نتیجهٔ مشخص.'),
      xmlTag('lose_condition', 'باخت مطلق وجود ندارد؛ پایان زودهنگام فقط در صورت اتمام زمان یا تلاش‌ها با امکان شروع مجدد.'),
      xmlTag('scoring', scoring === 'none'
        ? 'بدون امتیاز؛ فقط شرکت و تکمیل بازی ثبت می‌شود.'
        : 'امتیاز خودگزارش‌شده از نتیجهٔ واقعی بازی؛ حداکثر امتیاز در ابتدا مشخص و در پایان گزارش شود.'),
      xmlTag('progress_model', 'پیشرفت خطی با نمایش درصد پیشرفت واقعی.'),
      xmlTag('interactions', 'همهٔ تعامل‌ها واقعی و پاسخ‌گو باشند؛ دکمهٔ بی‌عملکرد، لینک مرده و منوی بدون محتوا ممنوع است.')
    ]));

    lines.push(xmlBlock('content_specification', [
      xmlTag('source', 'محتوای علمی را از موضوع و پایهٔ هدف بساز؛ اگر عدد، تعریف یا قاعده‌ای را مطمئن نیستی، آن را ساده و بدون ادعای نادرست بنویس.'),
      xmlTag('exercises', 'هر مرحله یک تمرین واقعی با هدف مشخص داشته باشد؛ تمرین‌ها تکراری و بدون تنوع نباشند.'),
      xmlTag('questions', 'سؤال‌ها کوتاه، روشن و بدون ابهام باشند؛ گزینه‌های نادرست منطقی و آموزنده باشند.'),
      xmlTag('answers', 'پاسخ درست برای هر سؤال در کد به‌صورت صریح مشخص باشد و با محتوای نمایش‌داده‌شده بخواند.'),
      xmlTag('feedback', 'برای هر پاسخ، بازخورد متنی کوتاه و آموزشی بنویس.'),
      xmlTag('off_topic', 'محتوای بازی نباید از هدف یادگیری منحرف شود.')
    ]));

    lines.push(xmlBlock('visual_design', [
      xmlTag('style', artStyle),
      xmlTag('palette', 'پس‌زمینهٔ روشن و سفید، رنگ اصلی بنفش #6d3bf5 و رنگ تأکید صورتی #e64a8d؛ کنتراست متن حداقل ۴٫۵:۱.'),
      xmlTag('brand', 'نام «ایکس‌درس» فقط با متن نوشته شود؛ لوگوی رسمی فقط با دارایی تأییدشدهٔ پروژه به کار برود.'),
      xmlTag('layout', 'چیدمان ساده، تمام‌صفحه، بدون اسکرول افقی و بدون عناصر شناور روی هم.'),
      xmlTag('animation', animation),
      xmlTag('assets', 'تصاویر و آیکون‌ها فقط با SVG داخلی یا data URI؛ هیچ فایل تصویری اینترنتی بارگذاری نشود.'),
      xmlTag('screens', screens === 'yes'
        ? 'صفحهٔ شروع، راهنمای کوتاه، بازی، توقف، ادامه، پایان و شروع مجدد داشته باش.'
        : 'صفحهٔ شروع، بازی و پایان داشته باش.')
    ]));

    lines.push(xmlBlock('audio_design', [
      xmlTag('sfx_level', sfx),
      xmlTag('implementation', 'صداها را با Web Audio API و اسیلاتور تولید کن یا از data URI کوتاه استفاده کن؛ فایل صوتی اینترنتی ممنوع است.'),
      xmlTag('behavior', 'صدا فقط پس از نخستین تعامل دانش‌آموز پخش شود، قابل قطع باشد و هرگز مانع بازی نشود.'),
      xmlTag('silence_default', 'بازی در حالت بی‌صدا هم کامل قابل بازی باشد.')
    ]));

    lines.push(xmlBlock('mobile_first_requirements', [
      xmlTag('priority', 'طراحی از موبایل شروع شود؛ دسکتاپ نسخهٔ بزرگ‌شدهٔ همان چیدمان باشد.'),
      xmlTag('touch_targets', 'هر دکمهٔ قابل لمس حداقل ۴۴×۴۴ پیکسل و با فاصلهٔ کافی از کنترل‌های دیگر.'),
      xmlTag('no_horizontal_scroll', 'در عرض ۳۲۰ پیکسل هیچ اسکرول افقی وجود نداشته باشد.'),
      xmlTag('viewport', 'تگ <meta name="viewport" content="width=device-width, initial-scale=1"> در فایل باشد.'),
      xmlTag('performance', 'حجم فایل کم و اجرا روان روی گوشی میان‌رده باشد؛ انیمیشن سنگین و منبع غیرضروری ممنوع.'),
      xmlTag('orientation', 'بازی در حالت عمودی موبایل کامل قابل بازی باشد.')
    ]));

    lines.push(xmlBlock('accessibility', [
      xmlTag('readability', 'اندازهٔ متن و فاصلهٔ خطوط برای خواندن روی گوشی کافی باشد.'),
      xmlTag('contrast', 'کنتراست متن و پس‌زمینه رعایت شود.'),
      xmlTag('not_color_only', 'وضعیت درست/نادرست فقط با رنگ مشخص نشود؛ آیکون یا متن هم اضافه شود.'),
      xmlTag('feedback', 'بازخوردها با متن روشن و قابل فهم باشند.'),
      xmlTag('keyboard', 'دکمه‌ها با صفحه‌کلید هم قابل استفاده باشند و aria-label مناسب داشته باشند.'),
      xmlTag('focus', 'حالت فوکوس دیده شود.')
    ]));

    lines.push(xmlBlock('technical_architecture', [
      xmlTag('delivery', 'خروجی پیش‌فرض یک فایل index.html مستقل است.'),
      xmlList('single_file_rules', 'rule', [
        'HTML، CSS و JavaScript همه در همان فایل index.html باشند.',
        'هیچ فایل CSS یا JS خارجی و هیچ کتابخانهٔ CDN استفاده نشود.',
        'هیچ فونت، تصویر یا صدای وابسته به اینترنت نباشد؛ دارایی‌های ضروری با data URI یا SVG داخلی در فایل قرار گیرند.',
        'هیچ fetch، XMLHttpRequest، WebSocket یا فراخوانی API بیرونی وجود نداشته باشد.',
        'هیچ ES Module، import یا وابستگی به سرور استفاده نشود؛ همهٔ کد در یک اسکریپت کلاسیک باشد.',
        'از localStorage، sessionStorage و IndexedDB استفاده نشود؛ بازی باید در محیط sandbox با Origin مبهم هم اجرا شود.',
        'فایل با بازکردن مستقیم در مرورگر گوشی هم بدون سرور اجرا شود.',
        'زبان فارسی و RTL برای بازی فارسی رعایت شود.',
        'هیچ رمز، کلید، توکن یا آدرس خصوصی در کد نباشد.',
        'کد خوانا، بدون کد مرده و بدون خطای کنسول باشد.'
      ]),
      xmlTag('fallback', 'اگر و فقط اگر بازی واقعاً با یک فایل قابل تحویل نیست، ابتدا راه‌حل تک‌فایلی را پیشنهاد بده؛ در صورت محدودیت واقعی، ZIP با index.html در ریشه و منابع محلی بده و دلیل را صریح توضیح بده. ZIP استثناست، نه حالت معمول.'),
      xmlTag('robustness', 'خطاها مدیریت شوند: اگر بخشی از بازی بارگذاری نشد، پیام روشن نمایش داده شود و رویداد game_error فرستاده شود.')
    ]));

    lines.push(xmlBlock('xdars_bridge', [
      xmlTag('protocol', 'postMessage با channel «' + CHANNEL + '» و version «' + BRIDGE_VERSION + '»'),
      xmlTag('nonce', 'nonce و attemptId به‌صورت خودکار از آدرس صفحه خوانده شوند و تغییر نکنند.'),
      '<snippet language="javascript"><![CDATA[' + BRIDGE_SNIPPET + ']]></snippet>',
      xmlList('events', 'event', [
        'game_ready — پس از آماده‌شدن رابط؛ یک‌بار.',
        'game_started — هنگام شروع واقعی بازی توسط دانش‌آموز.',
        'game_progress — هنگام پیشرفت واقعی، با درصد ۰ تا ۱۰۰ و پیام اختیاری.',
        scoring === 'none'
          ? 'game_completed — یک‌بار در پایان واقعی بازی، بدون score، همراه با durationSeconds و summary.'
          : 'game_completed — یک‌بار در پایان واقعی بازی، با score و maxScore واقعی، durationSeconds و summary.',
        'game_error — در صورت خطای مهم، با پیام روشن.'
      ]),
      xmlTag('completion_rule', 'تکمیل بازی فقط یک‌بار ارسال شود؛ پس از پایان، نتیجه نمایش داده شود و شروع مجدد کنترل‌شده امکان‌پذیر باشد.'),
      xmlTag('trust', 'امتیاز ارسالی خودگزارش‌شده است و هرگز به‌عنوان امتیاز تأییدشده توسط سرور معرفی نمی‌شود.')
    ]));

    lines.push(xmlBlock('quality_assurance', [
      '<check id="playable">بازی از ابتدا تا پایان قابل بازی است و همهٔ مراحل قابل عبورند.</check>',
      '<check id="no_dead_controls">هیچ دکمه، لینک یا منوی بی‌عملکردی وجود ندارد.</check>',
      '<check id="answers_correct">پاسخ درست هر تمرین با محتوای نمایش‌داده‌شده می‌خواند.</check>',
      '<check id="feedback">برای پاسخ درست و نادرست بازخورد مناسب نمایش داده می‌شود.</check>',
      '<check id="mobile">در عرض ۳۲۰ تا ۴۳۰ پیکسل بدون اسکرول افقی و با دکمه‌های قابل لمس اجرا می‌شود.</check>',
      '<check id="offline">بدون اتصال اینترنت و بدون هیچ درخواست شبکه‌ای اجرا می‌شود.</check>',
      '<check id="bridge">رویدادهای پل با nonce و attemptId درست فرستاده می‌شوند.</check>',
      '<check id="no_console_errors">کنسول مرورگر خطای مهمی نشان نمی‌دهد.</check>',
      '<check id="single_file">خروجی یک فایل مستقل است و فایل جانبی لازم ندارد.</check>'
    ]));

    lines.push(xmlBlock('output_contract', [
      xmlBlock('primary', [
        xmlTag('format', 'single_file'),
        xmlTag('filename', 'index.html'),
        xmlTag('must_include', 'HTML، CSS و JavaScript در همان فایل؛ بدون فایل جانبی و بدون وابستگی اینترنتی.')
      ]),
      xmlBlock('fallback', [
        xmlTag('format', 'zip'),
        xmlTag('allowed', 'only_when_single_file_is_impossible'),
        xmlTag('structure', 'index.html در ریشه و منابع محلی با مسیرهای نسبی ایمن.'),
        xmlTag('must_explain', 'دلیل واقعی تک‌فایلی‌نشدن باید در پاسخ نوشته شود.')
      ]),
      xmlTag('delivery', 'فایل نهایی را به‌صورت فایل قابل دریافت بده. اگر ابزار تو امکان ساخت فایل ندارد، محتوای کامل همان یک فایل HTML را در یک بلوک کد و در یک پاسخ بده؛ آن را به چند پاسخ قطعه‌قطعه نکن.'),
      xmlTag('no_partial', 'خروجی ناقص، نیمه‌کاره یا چندفایلی بدون دلیل پذیرفته نیست.'),
      xmlTag('handover', 'در پایان، فهرست کوتاهی از ساختار بازی، مراحل و نحوهٔ گزارش نتیجه بنویس.')
    ]));

    lines.push('</xdars_game_creation_spec>');
    return lines.join('\n');
  }

  CM.html5Prompt = {
    BRIDGE_VERSION: BRIDGE_VERSION,
    CHANNEL: CHANNEL,
    BRIDGE_SNIPPET: BRIDGE_SNIPPET,
    DEFAULTS: DEFAULTS,
    CREATION_SPEC_VERSION: CREATION_SPEC_VERSION,
    CREATION_DEFAULTS: CREATION_DEFAULTS,
    GENRES: GENRES,
    MECHANICS: MECHANICS,
    ART_STYLES: ART_STYLES,
    ANIMATION_LEVELS: ANIMATION_LEVELS,
    PLAY_MODES: PLAY_MODES,
    escapeXml: escapeXml,
    buildPrompt: buildPrompt,
    buildConversionPrompt: buildConversionPrompt,
    buildCreationPrompt: buildCreationPrompt
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.html5Prompt;
})(typeof window !== 'undefined' ? window : globalThis);
