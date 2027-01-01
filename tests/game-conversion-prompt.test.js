'use strict';
/*
 * Path 1 — «بازی آماده دارم»: the conversion prompt.
 *
 * The prompt is the whole product of this path, so the test reads it the way a
 * teacher's AI tool would: the same game must be repaired (never replaced), the
 * teacher's and school's identity must go, mandatory licences must stay, one
 * standalone file is the default output and a ZIP is the documented exception,
 * and the bridge in it is the protocol the player actually implements.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../src/core/html5-prompt.js');

const ZIP_REPORT = {
  status: 'warning',
  entryPath: 'index.html',
  rootPrefix: '',
  summary: { passed: 6, warning: 2, failed: 0, notVerifiable: 2 },
  checks: [
    { id: 'external_resources', label: 'منابع بیرونی', status: 'warning', message: 'این بازی به منابع اینترنتی ارجاع می‌دهد: https://cdn.example/lib.js' },
    { id: 'local_assets', label: 'فایل‌های محلی', status: 'warning', message: 'این فایل‌ها ارجاع داده شده‌اند اما در بسته نیستند: assets/hero.png' }
  ],
  files: [{ path: 'index.html', size: 1200 }, { path: 'game.js', size: 4000 }]
};

function conversion(overrides) {
  return P.buildConversionPrompt(Object.assign({
    fileName: 'board-game.zip',
    fileSize: 1024 * 320,
    kind: 'zip',
    entryPath: 'index.html',
    fileCount: 2,
    title: 'بازی کسرها',
    subject: 'ریاضی',
    grade: 'پایهٔ ششم',
    topic: 'کسرهای مساوی',
    report: ZIP_REPORT
  }, overrides || {}));
}

test('the conversion prompt repairs the same game instead of making a new one', () => {
  const prompt = conversion();
  assert.match(prompt, /همان بازی/);
  assert.match(prompt, /«تبدیل» است، نه «ساخت بازی جدید»/);
  assert.match(prompt, /تقلیل/);
  assert.match(prompt, /پاسخ‌های صحیح تغییر نکنند/);
  assert.match(prompt, /بازآرایی/);
});

test('it removes teacher, school and student identity', () => {
  const prompt = conversion();
  assert.match(prompt, /نام معلم، مدرسه، آموزشگاه و کلاس/);
  assert.match(prompt, /لوگو، واترمارک/);
  assert.match(prompt, /تلفن، ایمیل، شناسهٔ شبکه‌های اجتماعی/);
  assert.match(prompt, /نام دانش‌آموزان/);
  assert.match(prompt, /محتوای آموزشی حذف نشود/);
});

test('it keeps mandatory licences and attribution', () => {
  const prompt = conversion();
  assert.match(prompt, /مجوز کتابخانه‌ها/);
  assert.match(prompt, /انتساب‌های الزامی مالکیت فکری/);
  assert.match(prompt, /جعل مالکیت/);
});

test('a single standalone file is the default and a ZIP is the exception', () => {
  const prompt = conversion();
  assert.match(prompt, /اولویت اول، خروجی تک‌فایلی/);
  assert.match(prompt, /`index\.html`/);
  assert.match(prompt, /ZIP استاندارد/);
  assert.match(prompt, /ZIP استثناست، نه حالت معمول/);
});

test('it checks internet resources, local assets and storage APIs', () => {
  const prompt = conversion();
  assert.match(prompt, /هیچ درخواست شبکهٔ خارجی/);
  assert.match(prompt, /محلی‌سازی/);
  assert.match(prompt, /منبع گم‌شده/);
  assert.match(prompt, /localStorage/);
  assert.match(prompt, /مسیرها نسبی و ایمن/);
  // The local findings are handed to the model as findings, not as guarantees.
  assert.match(prompt, /https:\/\/cdn\.example\/lib\.js/);
  assert.match(prompt, /assets\/hero\.png/);
});

test('it embeds the real Xdars bridge, unchanged', () => {
  const prompt = conversion();
  assert.equal(P.CHANNEL, 'xdars-game');
  assert.equal(P.BRIDGE_VERSION, 1);
  assert.ok(prompt.includes(P.BRIDGE_SNIPPET), 'the bridge snippet is included verbatim');
  assert.match(prompt, /channel: 'xdars-game'/);
  assert.match(prompt, /version: 1/);
  for (const type of ['game_ready', 'game_started', 'game_progress', 'game_completed', 'game_score', 'game_error']) {
    assert.ok(prompt.includes(type), 'the prompt mentions ' + type);
  }
  assert.match(prompt, /nonce و attemptId نباید تغییر کند/);
});

test('a self-reported score is never presented as server-verified', () => {
  const prompt = conversion({ scoring: 'self_reported' });
  assert.match(prompt, /خودگزارش‌شده/);
  assert.match(prompt, /تأییدشده توسط سرور اعلام نمی‌کند/);
  assert.match(prompt, /Xdars\.completed\(\{ score, maxScore, durationSeconds, summary \}\)/);
});

test('a scoreless game is never asked for a score', () => {
  const prompt = conversion({ scoring: 'none' });
  assert.match(prompt, /این بازی امتیاز ندارد/);
  assert.match(prompt, /بدون score/);
  assert.equal(/score: عدد/.test(prompt), false);
});

test('the teacher is told the file itself is not sent anywhere by Xdars', () => {
  const prompt = conversion();
  assert.match(prompt, /فایل بازی پیوست‌شده/);
  assert.match(prompt, /فایل پیوست نشده است/);
  assert.match(prompt, /بررسی محلی ایکس‌درس \(فقط ساختاری، بدون اجرا\)/);
});

test('a standalone HTML file is described as such, without ZIP wording', () => {
  const prompt = conversion({ fileName: 'game.html', kind: 'html', fileCount: 0, report: null });
  assert.match(prompt, /یک فایل HTML مستقل/);
  assert.equal(/نقطهٔ ورود: index\.html/.test(prompt), false);
  assert.match(prompt, /بررسی ساختاری انجام نشد/);
});

test('the teacher fields appear in the prompt', () => {
  const prompt = conversion();
  for (const value of ['بازی کسرها', 'ریاضی', 'پایهٔ ششم', 'کسرهای مساوی']) {
    assert.ok(prompt.includes(value), 'the prompt carries ' + value);
  }
  assert.match(prompt, /board-game\.zip/);
  assert.match(prompt, /کیلوبایت/);
});

test('the existing generator keeps working unchanged', () => {
  const prompt = P.buildPrompt({ subject: 'علوم', grade: 'هشتم' });
  assert.match(prompt, /ZIP/);
  assert.match(prompt, /Xdars\.completed/);
});
