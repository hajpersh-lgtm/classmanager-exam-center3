'use strict';
/*
 * Path 3 — the local preview before any upload.
 *
 * The file is untrusted code, so the test pins the isolation itself: an opaque
 * origin (no `allow-same-origin`), a policy inside the document —
 * «CSP درخواست‌های مربوط به منابع و اتصال‌های شبکه را محدود می‌کند؛ اما امکان
 * هدایت خود iframe را نمی‌توان به‌طور مطلق مسدود کرد.» — package assets inlined
 * instead of fetched, bridge
 * messages accepted only from that exact frame with both this preview's nonce
 * and its attempt id, `meta refresh` and link navigation stopped inside the
 * document, and the object URL released when the preview closes. It also pins
 * what is *not* claimed: a package that cannot be previewed is reported, never
 * shown as a success, and no wording promises more isolation than a browser
 * can guarantee.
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
  assert.match(shim, /var api = \{/);
  assert.match(shim, /Object\.defineProperty\(window, 'Xdars'/, 'a game that ships its own bridge cannot replace the preview bridge');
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
  const bridgeAt = doc.html.indexOf("Object.defineProperty(window, 'Xdars'");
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

const ATTEMPT_ID = 'local-preview';

/** A bridge message shaped exactly like the one the preview's shim sends. */
function bridgeMessage(overrides) {
  return Object.assign({
    channel: 'xdars-game',
    version: 1,
    type: 'game_ready',
    nonce: 'nonce-from-test',
    attemptId: ATTEMPT_ID
  }, overrides || {});
}

test('a bridge message needs this frame, this nonce and this attempt id', async () => {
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
  const own = { nonce: handle.state.nonce, attemptId: ATTEMPT_ID };
  const send = (data, source) => handler({ source: source || frame.contentWindow, data: data });

  // Every one of these is a forgery and must leave the preview untouched.
  send(bridgeMessage(Object.assign({}, own)), { frame: 'someone-else' });
  assert.equal(handle.state.ready, false, 'a message from another window is ignored');

  const withoutNonce = bridgeMessage(own);
  delete withoutNonce.nonce;
  send(withoutNonce);
  assert.equal(handle.state.ready, false, 'a message without a nonce is ignored');

  const withoutAttempt = bridgeMessage(own);
  delete withoutAttempt.attemptId;
  send(withoutAttempt);
  assert.equal(handle.state.ready, false, 'a message without an attempt id is ignored');

  send(bridgeMessage({ nonce: '', attemptId: ATTEMPT_ID }));
  assert.equal(handle.state.ready, false, 'an empty nonce is ignored');

  send(bridgeMessage({ nonce: own.nonce, attemptId: '' }));
  assert.equal(handle.state.ready, false, 'an empty attempt id is ignored');

  send(bridgeMessage({ nonce: 'forged', attemptId: ATTEMPT_ID }));
  assert.equal(handle.state.ready, false, 'a wrong nonce is ignored');

  send(bridgeMessage({ nonce: own.nonce, attemptId: 'another-attempt' }));
  assert.equal(handle.state.ready, false, 'a wrong attempt id is ignored');

  send(bridgeMessage({ nonce: own.nonce, attemptId: ATTEMPT_ID, channel: 'other-channel' }));
  assert.equal(handle.state.ready, false, 'another channel is ignored');

  send(bridgeMessage({ nonce: own.nonce, attemptId: ATTEMPT_ID, version: 2 }));
  assert.equal(handle.state.ready, false, 'another version is ignored');

  // The real message carries both tokens and is accepted.
  send(bridgeMessage(own));
  assert.equal(handle.state.ready, true, 'the real bridge message is accepted');
  assert.match(badge.textContent, /بازی آماده است/);

  send(bridgeMessage(Object.assign({}, own, { type: 'game_completed', payload: { score: 5, maxScore: 10 } })));
  assert.equal(handle.state.completed, true);
  assert.match(fake.textOf(host), /ثبت نمی‌شود/, 'a preview result is shown as status, never stored');
});

test('a valid message from an earlier preview cannot change a newer preview', async () => {
  const { CM, fake, listeners } = load();
  const hostA = fake.createNode('div');
  const first = CM.gameLocalPreview.mount({ host: hostA, pkg: packageOf() });
  await first.ready;
  const frameA = fake.byTag(hostA, 'iframe')[0];
  frameA.contentWindow = { frame: 'first' };

  const hostB = fake.createNode('div');
  const second = CM.gameLocalPreview.mount({ host: hostB, pkg: packageOf() });
  await second.ready;
  const frameB = fake.byTag(hostB, 'iframe')[0];
  frameB.contentWindow = { frame: 'second' };
  assert.notEqual(first.state.nonce, second.state.nonce, 'each preview gets its own nonce');

  const handlers = listeners.message || [];
  assert.equal(handlers.length, 2);

  const older = bridgeMessage({ nonce: first.state.nonce, type: 'game_completed', payload: { score: 9 } });
  handlers.forEach((handler) => handler({ source: frameA.contentWindow, data: older }));
  assert.equal(first.state.completed, true, 'the older preview still owns its own message');
  assert.equal(second.state.completed, false, 'the newer preview ignores the older preview message');

  // Even with the newer nonce, the older frame is not the current frame.
  handlers.forEach((handler) => handler({ source: frameA.contentWindow, data: bridgeMessage({ nonce: second.state.nonce }) }));
  assert.equal(second.state.ready, false, 'a message from the old frame is ignored');

  first.cleanup();
  handlers.forEach((handler) => handler({ source: frameB.contentWindow, data: bridgeMessage({ nonce: second.state.nonce }) }));
  assert.equal(second.state.ready, true, 'the current preview still accepts its own bridge');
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

// ------------------------------------------------------------- navigation

test('the preview document drops meta refresh and guards links', () => {
  const { CM } = load();
  const entry = '<!doctype html><html><head>'
    + '<meta http-equiv="refresh" content="0;url=https://evil.example/">'
    + '</head><body><a href="https://evil.example/">x</a>'
    + '<script>window.Xdars.ready();</script></body></html>';
  const files = [{ path: 'index.html', size: entry.length, data: bytes(entry) }];
  const doc = CM.gameLocalPreview.buildPreviewDocument({ files: files, entryPath: 'index.html', nonce: 'n1' });

  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(doc.html), false, 'the automatic redirect is removed');
  assert.match(doc.notes.join(' '), /meta refresh/, 'the teacher is told the redirect was disabled');
  assert.match(doc.html, /addEventListener\('click'/, 'the document intercepts link clicks');
  assert.match(doc.html, /window\.open = function/, 'popups are neutralised inside the document');
  const guardAt = doc.html.indexOf("addEventListener('click'");
  const gameAt = doc.html.indexOf('window.Xdars.ready();');
  assert.ok(guardAt > 0 && guardAt < gameAt, 'the guard runs before the game script');
});

test('a click on a link inside the preview is blocked; in-page anchors still work', () => {
  const { CM } = load();
  const anchor = (href) => ({ tagName: 'A', getAttribute: (name) => (name === 'href' ? href : null), parentNode: null });
  let blocked = 0;
  const event = (target) => ({ target: target, preventDefault: () => { blocked += 1; } });

  assert.equal(CM.gameLocalPreview.blockLinkClick(event(anchor('https://evil.example/x'))), true);
  assert.equal(blocked, 1, 'an external link is stopped');

  assert.equal(CM.gameLocalPreview.blockLinkClick(event(anchor('javascript:alert(1)'))), true);
  assert.equal(blocked, 2, 'a javascript: link is stopped');

  assert.equal(CM.gameLocalPreview.blockLinkClick(event(anchor('#step-2'))), false, 'an in-page anchor stays usable');
  assert.equal(blocked, 2);

  const area = (href) => ({ tagName: 'AREA', getAttribute: (name) => (name === 'href' ? href : null), parentNode: null });
  assert.equal(CM.gameLocalPreview.blockLinkClick(event(area('https://evil.example/map-target'))), true, 'an external image-map area is stopped');
  assert.equal(blocked, 3);

  assert.equal(CM.gameLocalPreview.blockLinkClick(event(area('#map-section'))), false, 'an in-page image-map area stays usable');
  assert.equal(blocked, 3);

  const inside = { tagName: 'SPAN', parentNode: anchor('page2.html') };
  assert.equal(CM.gameLocalPreview.blockLinkClick(event(inside)), true, 'a click inside the link is the same navigation');
  assert.equal(blocked, 4);

  assert.equal(CM.gameLocalPreview.blockLinkClick(event({ tagName: 'DIV', parentNode: null })), false);
  assert.equal(CM.gameLocalPreview.blockLinkClick({}), false);
  assert.equal(blocked, 4);
});

test('the preview does not promise more than the browser can guarantee', async () => {
  const { CM, fake } = load();
  const host = fake.createNode('div');
  const handle = CM.gameLocalPreview.mount({ host: host, pkg: packageOf() });
  await handle.ready;
  const text = fake.textOf(host);

  assert.equal(/کاملاً آفلاین/.test(text), false, 'no absolute offline claim');
  assert.equal(/هیچ ارتباط خارجی/.test(text), false, 'no absolute external-connection claim');
  assert.equal(/هیچ navigation/.test(text), false, 'no absolute navigation claim');
  assert.match(text, /iframe ایزوله/);
  assert.match(text, /محدودیت‌های مرورگر/, 'the browser limitation is stated for the teacher');
  assert.match(text, /تضمین مطلق/);
});
