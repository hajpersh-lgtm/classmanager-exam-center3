'use strict';
/*
 * Path 3 — the local preview before any upload.
 *
 * The file is untrusted code, so the test pins the isolation itself: an opaque
 * origin (no `allow-same-origin`), a policy inside the document that forbids
 * every network request, package assets inlined instead of fetched, bridge
 * messages accepted only from that exact frame, and the object URL released when
 * the preview closes. It also pins what is *not* claimed: a package that cannot
 * be previewed is reported, never shown as a success.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createFakeDom } = require('./support/dom-fake');
const { buildZip, entry } = require('./support/zip');

const root = path.join(__dirname, '..');
const core = (name) => path.join(root, 'src', 'core', name);
const ui = (name) => path.join(root, 'src', 'ui', name);

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text);

function load() {
  const fake = createFakeDom();
  const messages = [];
  const listeners = {};
  const created = [];
  const revoked = [];

  globalThis.window = globalThis;
  globalThis.addEventListener = (type, handler) => {
    (listeners[type] = listeners[type] || []).push(handler);
  };
  globalThis.removeEventListener = (type, handler) => {
    listeners[type] = (listeners[type] || []).filter((entry) => entry !== handler);
  };
  globalThis.URL.createObjectURL = (blob) => {
    const url = 'blob:test/' + (created.length + 1);
    created.push({ url: url, blob: blob });
    return url;
  };
  globalThis.URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };

  ['version.js', 'util.js', 'html5-package.js'].forEach((file) => require(core(file)));
  globalThis.CM.dom = fake.dom;
  require(ui('game-local-preview.js'));

  return { fake, CM: globalThis.CM, messages, listeners, created, revoked };
}

const ENTRY_HTML = [
  '<!doctype html>',
  '<html lang="fa" dir="rtl"><head>',
  '<link rel="stylesheet" href="style.css">',
  '<script src="game.js"></script>',
  '<script src="https://cdn.example/lib.js"></script>',
  '</head><body>',
  '<img src="hero.png" alt="hero">',
  '<img src="missing.png" alt="missing">',
  '<div style="background:url(bg.png)">x</div>',
  '<script>window.Xdars.started();</script>',
  '</body></html>'
].join('\n');

const PNG = new Uint8Array([137, 80, 78, 71]);

function zipFiles() {
  return [
    { path: 'index.html', size: ENTRY_HTML.length, data: bytes(ENTRY_HTML) },
    { path: 'style.css', size: 30, data: bytes('body{background:url(bg.png)}') },
    { path: 'game.js', size: 27, data: bytes('window.Xdars.progress(10);') },
    { path: 'hero.png', size: 4, data: PNG },
    { path: 'bg.png', size: 4, data: PNG }
  ];
}

/** A real package, so the preview reads it through the package parser. */
function zipBytes() {
  return new Uint8Array(buildZip([
    entry('index.html', ENTRY_HTML),
    entry('style.css', 'body{background:url(bg.png)}'),
    entry('game.js', 'window.Xdars.progress(10);'),
    entry('hero.png', PNG),
    entry('bg.png', PNG)
  ]));
}

function packageOf(reportOverrides) {
  return {
    name: 'game.zip',
    kind: 'zip',
    size: 2048,
    bytes: zipBytes(),
    report: Object.assign({
      status: 'warning',
      entryPath: 'index.html',
      rootPrefix: '',
      summary: { passed: 5, warning: 2, failed: 0, notVerifiable: 2 },
      checks: []
    }, reportOverrides || {})
  };
}

// ------------------------------------------------------------------ policy

test('the preview document carries a policy that forbids the network', () => {
  const { CM } = load();
  const csp = CM.gameLocalPreview.previewCsp();
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.equal(csp.includes('*'), false, 'no wildcard source');
  assert.equal(/https?:/.test(csp), false, 'no remote origin is allowed');
});

test('the bridge shim is the real protocol with a preview nonce', () => {
  const { CM } = load();
  const shim = CM.gameLocalPreview.bridgeShim('nonce-123');
  assert.match(shim, /channel: 'xdars-game'/);
  assert.match(shim, /version: 1/);
  assert.match(shim, /"nonce-123"/);
  for (const type of ['game_ready', 'game_started', 'game_progress', 'game_score', 'game_completed', 'game_error']) {
    assert.ok(shim.includes(type), 'the shim sends ' + type);
  }
  assert.match(shim, /window\.Xdars = \{/);
});

// ---------------------------------------------------------- document build

test('package assets are inlined, never fetched', () => {
  const { CM } = load();
  const doc = CM.gameLocalPreview.buildPreviewDocument({ files: zipFiles(), entryPath: 'index.html', nonce: 'n1' });
  assert.equal(doc.ok, true);
  assert.match(doc.html, /<style>body\{background:url\("data:image\/png;base64,/);
  assert.match(doc.html, /<script>window\.Xdars\.progress\(10\);<\/script>/);
  assert.match(doc.html, /<img src="data:image\/png;base64,/);
  assert.equal(/href="style\.css"/.test(doc.html), false, 'the stylesheet is no longer a file request');
  assert.equal(/src="game\.js"/.test(doc.html), false, 'the script is no longer a file request');
  assert.equal(doc.unresolved.indexOf('missing.png') >= 0, true, 'a missing asset is reported');
  assert.equal(doc.external.indexOf('https://cdn.example/lib.js') >= 0, true, 'an external script is reported');
});

test('the policy and the bridge come before the game runs', () => {
  const { CM } = load();
  const doc = CM.gameLocalPreview.buildPreviewDocument({ files: zipFiles(), entryPath: 'index.html', nonce: 'n1' });
  const cspAt = doc.html.indexOf('Content-Security-Policy');
  const bridgeAt = doc.html.indexOf('window.Xdars = {');
  const gameAt = doc.html.indexOf('window.Xdars.progress(10);');
  assert.ok(cspAt > 0 && bridgeAt > 0 && gameAt > 0);
  assert.ok(cspAt < bridgeAt, 'the policy is in the head first');
  assert.ok(bridgeAt < gameAt, 'the bridge exists before the game script');
  assert.equal(doc.notes.length > 0, true, 'the teacher is told what the preview cannot show');
});

test('a package without its entry file is reported, not previewed', () => {
  const { CM } = load();
  const doc = CM.gameLocalPreview.buildPreviewDocument({ files: [], entryPath: 'index.html', nonce: 'n1' });
  assert.equal(doc.ok, false);
  assert.equal(doc.html, '');
  assert.match(doc.notes.join(' '), /نقطهٔ ورود بازی در بسته پیدا نشد/);
});

test('a single HTML file is previewed as one document', async () => {
  const { CM } = load();
  const html = '<!doctype html><html><body><script>window.Xdars.ready();</script></body></html>';
  const pkg = { name: 'game.html', kind: 'html', size: html.length, bytes: bytes(html), report: packageOf({ status: 'passed' }) };
  const files = await CM.gameLocalPreview.packageFiles(pkg);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'index.html');
  const doc = CM.gameLocalPreview.buildPreviewDocument({ files: files, entryPath: 'index.html', nonce: 'n2' });
  assert.equal(doc.ok, true);
  assert.match(doc.html, /window\.Xdars\.ready\(\)/);
});

// ------------------------------------------------------------------ mount

test('the preview runs in a sandboxed frame without the app origin', async () => {
  const { CM, fake } = load();
  const host = fake.createNode('div');
  const handle = CM.gameLocalPreview.mount({ host: host, pkg: packageOf() });
  await handle.ready;
  const frame = fake.byTag(host, 'iframe')[0];
  assert.ok(frame, 'the preview mounts a frame');
  const sandbox = frame.getAttribute('sandbox');
  assert.match(sandbox, /allow-scripts/);
  assert.equal(/allow-same-origin/.test(sandbox), false, 'the game never shares the app origin');
  assert.equal(/allow-top-navigation/.test(sandbox), false);
  assert.equal(/allow-popups/.test(sandbox), false);
  assert.match(frame.getAttribute('src'), /^blob:test\//);
  assert.equal(handle.state.mounted, true);
});

test('a failed package is never presented as a working preview', async () => {
  const { CM, fake } = load();
  const host = fake.createNode('div');
  const handle = CM.gameLocalPreview.mount({ host: host, pkg: packageOf({ status: 'failed', entryPath: null }) });
  await handle.ready;
  assert.equal(handle.state.mounted, false);
  assert.equal(fake.byTag(host, 'iframe').length, 0, 'no frame is created for a failed package');
  assert.match(fake.textOf(host), /پیش‌نمایش ممکن نیست/);
});

test('only this frame and this nonce may update the preview status', async () => {
  const { CM, fake, listeners } = load();
  const host = fake.createNode('div');
  const handle = CM.gameLocalPreview.mount({ host: host, pkg: packageOf() });
  await handle.ready;
  const frame = fake.byTag(host, 'iframe')[0];
  frame.contentWindow = { frame: 'this-one' };
  const handler = (listeners.message || [])[0];
  assert.ok(handler, 'the preview listens for bridge messages');

  const badge = fake.byClass(host, 'badge')[0];
  assert.ok(badge);

  handler({ source: { frame: 'someone-else' }, data: { channel: 'xdars-game', version: 1, type: 'game_ready', nonce: handle.state.nonce } });
  assert.equal(handle.state.ready, false, 'a message from another window is ignored');

  handler({ source: frame.contentWindow, data: { channel: 'xdars-game', version: 1, type: 'game_ready', nonce: 'forged' } });
  assert.equal(handle.state.ready, false, 'a wrong nonce is ignored');

  handler({ source: frame.contentWindow, data: { channel: 'xdars-game', version: 1, type: 'game_ready', nonce: handle.state.nonce } });
  assert.equal(handle.state.ready, true, 'the real bridge message is accepted');
  assert.match(badge.textContent, /بازی آماده است/);

  handler({ source: frame.contentWindow, data: { channel: 'xdars-game', version: 1, type: 'game_completed', nonce: handle.state.nonce, payload: { score: 5, maxScore: 10 } } });
  assert.equal(handle.state.completed, true);
  assert.match(fake.textOf(host), /ثبت نمی‌شود/, 'a preview result is shown as status, never stored');
});

test('closing the preview releases its object URL and stops listening', async () => {
  const { CM, fake, listeners, revoked } = load();
  const host = fake.createNode('div');
  const handle = CM.gameLocalPreview.mount({ host: host, pkg: packageOf() });
  await handle.ready;
  const frame = fake.byTag(host, 'iframe')[0];
  const url = frame.getAttribute('src');

  handle.cleanup();
  assert.equal(revoked.indexOf(url) >= 0, true, 'the object URL is revoked');
  assert.equal(frame.getAttribute('src'), 'about:blank', 'the frame is blanked');
  assert.equal((listeners.message || []).length, 0, 'the message listener is removed');
  assert.equal(handle.state.mounted, false);

  // A second cleanup must not throw or revoke twice.
  handle.cleanup();
  assert.equal(revoked.filter((entry) => entry === url).length, 1);
});

test('the validation report keeps the four states', () => {
  const { CM, fake } = load();
  const host = fake.createNode('div');
  CM.gameLocalPreview.renderReport({
    status: 'failed',
    summary: { passed: 2, warning: 1, failed: 1, notVerifiable: 1 },
    checks: [
      { label: 'ساختار ZIP', status: 'passed', message: '' },
      { label: 'منابع بیرونی', status: 'warning', message: 'https://x' },
      { label: 'مسیرهای امن', status: 'failed', message: '../etc/passwd' },
      { label: 'نمایش موبایل', status: 'not_verifiable', message: '' }
    ]
  }, host);
  const text = fake.textOf(host);
  assert.match(text, /موفق: ۲/);
  assert.match(text, /هشدار: ۱/);
  assert.match(text, /ناموفق: ۱/);
  assert.match(text, /بررسی‌نشده: ۱/);
  assert.match(text, /قابل انتشار نیست/);
});
