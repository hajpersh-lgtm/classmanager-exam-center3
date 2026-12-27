'use strict';
/*
 * Xdars AI Content Studio — frontend wiring checks.
 *
 * The studio UI lives in its own module and is wired into the super-admin
 * panel only. These checks pin the module inclusion order, the nine sections,
 * and the absence of any client-side secret or direct provider endpoint.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('content studio module is loaded before the super-admin shell', () => {
  const html = read('index.html');
  const studio = html.indexOf('/src/ui/super-admin-content-studio.js');
  const shell = html.indexOf('/src/ui/super-admin.js');
  assert.ok(studio > 0, 'the studio module is included in the served page');
  assert.ok(shell > studio, 'the studio module loads before the admin shell that routes to it');
});

test('the super-admin panel exposes the studio tab and route', () => {
  const shell = read('src/ui/super-admin.js');
  assert.match(shell, /id: 'contentStudio'/);
  assert.match(shell, /CM\.superAdminContentStudio\.render\(body, adminEnv\(\)\)/);
});

test('the studio module defines all nine sections in Persian', () => {
  const module = read('src/ui/super-admin-content-studio.js');
  for (const label of [
    'داشبورد',
    'کتابخانه منابع',
    'ساختار برنامه درسی',
    'تولید سؤال',
    'صف بررسی سؤال‌ها',
    'بانک سؤال',
    'مصرف و سهمیه AI',
    'تنظیمات Provider',
    'گزارش فعالیت‌ها'
  ]) {
    assert.ok(module.includes(label), 'missing section: ' + label);
  }
  assert.match(module, /dir: 'rtl'/);
});

test('the studio UI never calls a provider directly or embeds a key', () => {
  const module = read('src/ui/super-admin-content-studio.js');
  assert.doesNotMatch(module, /generativelanguage\.googleapis\.com/);
  assert.doesNotMatch(module, /AI_API_KEY\s*[:=]\s*['"][^'"]+['"]/);
  assert.doesNotMatch(module, /x-goog-api-key/i);
});

test('the provider tab explains multi-API management instead of the old AI_API_KEY-only claim', () => {
  const module = read('src/ui/super-admin-content-studio.js');
  assert.equal(
    module.includes('کلید API فقط در متغیرهای محیطی سرور'),
    false,
    'the old claim that the key lives only in AI_API_KEY must be gone'
  );
  for (const phrase of [
    'چند API Key را از همین پنل ثبت و مدیریت کند',
    'رمزنگاری‌شده روی سرور ذخیره می‌شوند',
    'ماسک‌شده نمایش داده می‌شوند',
    'برای هر ارائه‌دهنده یک کلید فعال مستقل نگهداری می‌شود و چند ارائه‌دهنده می‌توانند هم‌زمان فعال باشند',
    'فقط در حالت fallback تعریف‌شده استفاده می‌شود',
    'بدون تأیید صریح مالک محصول روی سرور (AI_CONTENT_ALLOW_PAID_PROVIDER=yes)'
  ]) {
    assert.ok(module.includes(phrase), 'missing provider notice text: ' + phrase);
  }
});

test('the activity log renders Persian event titles instead of raw metadata JSON', () => {
  const module = read('src/ui/super-admin-content-studio.js');
  // A raw dump is exactly what this change removed: no audit metadata may be
  // stringified straight into the page.
  assert.doesNotMatch(module, /JSON\.stringify\((item|event)\.metadata/);
  for (const label of [
    'ایجاد API',
    'تست اتصال API',
    'ویرایش نام API',
    'جایگزینی کلید API',
    'فعال‌سازی API',
    'حذف API'
  ]) {
    assert.ok(module.includes(label), 'missing activity title: ' + label);
  }
  assert.ok(module.includes('جزئیاتی ثبت نشده است.'), 'missing empty-details text');
  assert.match(module, /AUDIT_SECRET_FIELD/);
});

test('the provider tab includes the API management section and its operations', () => {
  const module = read('src/ui/super-admin-content-studio.js');
  assert.ok(module.includes('مدیریت APIها'), 'missing API management title');
  for (const label of ['تست اتصال', 'فعال‌سازی', 'ویرایش نام', 'جایگزینی کلید', 'حذف', 'تاریخچه']) {
    assert.ok(module.includes(label), 'missing API management control: ' + label);
  }
  assert.match(module, /providers\/credentials/);
  assert.match(module, /providers\/credentials\/test/);
  assert.match(module, /\/activate/);
  assert.match(module, /\/history/);
  assert.match(module, /confirmDialog\(/);
  assert.match(module, /danger:\s*true/);
  assert.match(module, /secretHint/);
  assert.match(module, /type:\s*'password'/);
  assert.doesNotMatch(module, /encrypted_secret/);
});
