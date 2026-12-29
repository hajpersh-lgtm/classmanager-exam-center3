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
