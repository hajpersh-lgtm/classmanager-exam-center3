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

  CM.html5Prompt = {
    BRIDGE_VERSION: BRIDGE_VERSION,
    CHANNEL: CHANNEL,
    BRIDGE_SNIPPET: BRIDGE_SNIPPET,
    DEFAULTS: DEFAULTS,
    buildPrompt: buildPrompt
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.html5Prompt;
})(typeof window !== 'undefined' ? window : globalThis);
