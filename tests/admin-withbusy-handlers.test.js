/*
 * Sensitive admin confirmation buttons must install the handler returned by
 * withBusy directly. Wrapping the factory in an uninvoked arrow silently
 * discards the returned function and makes the confirm button do nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

const guardedModules = [
  ['src/ui/super-admin-ai.js', 6],
  ['src/ui/super-admin-platform.js', 1],
  ['src/ui/super-admin-sessions.js', 1],
  ['src/ui/super-admin-taxonomy.js', 2]
];

test('sensitive admin confirmation buttons bind the withBusy handler', () => {
  const helper = fs.readFileSync(path.join(root, 'src/ui/server.js'), 'utf8');
  assert.match(helper, /function withBusy\(button, fn\)[\s\S]*?return async \(event\) =>/);

  for (const [relativePath, expectedCount] of guardedModules) {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    assert.doesNotMatch(
      source,
      /onclick:\s*\(\)\s*=>\s*ctx\(\)\.withBusy\(/,
      relativePath + ' must not discard the handler returned by withBusy'
    );
    assert.doesNotMatch(
      source,
      /addEventListener\('click',\s*\(\)\s*=>\s*ctx\(\)\.withBusy\(/,
      relativePath + ' must bind the handler returned by withBusy directly'
    );
    const handlers = source.match(/addEventListener\('click',\s*ctx\(\)\.withBusy\(/g) || [];
    assert.equal(handlers.length, expectedCount, relativePath + ' must bind each sensitive confirm handler directly');
  }
});


test('AI secure confirmation does not re-enter the global busy lock', () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/super-admin-ai.js'), 'utf8');
  assert.ok(source.includes('let confirmBusy = false;'));
  assert.ok(source.includes("confirm.addEventListener('click', async (event) => {"));
  assert.ok(source.includes('if (confirmBusy) return;'));
  assert.ok(source.includes('D.setBusy(confirm, true);'));
  assert.ok(source.includes('D.setBusy(confirm, false);'));
  assert.ok(
    !source.includes("confirm.addEventListener('click', ctx().withBusy("),
    'the inner confirmation cannot use the global lock held by the dialog opener'
  );
});


test('AI provider credential tests distinguish HTTP success from provider success', () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/super-admin-ai.js'), 'utf8');
  assert.ok(source.includes("successWhen: action === 'test' ? (result) => result?.success === true"));
  assert.ok(source.includes("failureMessage: action === 'test'"));
  assert.ok(source.includes("if (succeeded) {"));
  assert.ok(source.includes("D.toast(failureMessage || 'عملیات در ارائه‌دهنده ناموفق بود.', 'error')"));
  assert.ok(source.includes("row.lastTestStatus === 'failed'"));
  assert.ok(source.includes("credentialTestErrorLabel(row.lastTestError)"));
  assert.ok(source.includes('AI_INVALID_CREDENTIALS'));
  assert.ok(source.includes('AI_PROVIDER_ACCESS_DENIED'));
  assert.ok(source.includes('AI_PROVIDER_REGION_RESTRICTED'));
  assert.ok(source.includes('AI_PROVIDER_REJECTED'));
  assert.ok(source.includes('AI_RATE_LIMITED'));
  assert.ok(source.includes('AI_PROVIDER_CAPACITY_EXCEEDED'));
  assert.ok(source.includes('AI_PROVIDER_MODEL_NOT_FOUND'));
  assert.ok(source.includes('AI_PROVIDER_PAID_MODEL'));
  assert.ok(source.includes("cloudflareSetup.addEventListener('click', ctx().withBusy("));
  assert.ok(source.includes("'/admin/ai/providers/cloudflare/setup'"));
  assert.ok(source.includes("options.scope !== 'ai.credentials'"));
  assert.ok(source.includes('تست و فعال‌سازی'));
});
