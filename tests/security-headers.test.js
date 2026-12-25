'use strict';
/*
 * Page-level security headers and the one place they depend on JavaScript
 * parsing. The production page is served by nginx; the sandbox preview is
 * served by tools/dev-server.mjs. Both must send the same strict policy, and
 * the policy must stay compatible with the game package validator.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('../src/core/html5-package.js');
const { buildZip, entry } = require('./support/zip.js');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function locationBlock(conf, name) {
  const start = conf.indexOf('location ' + name + ' {');
  assert.ok(start >= 0, 'location ' + name + ' must exist');
  const end = conf.indexOf('\n    }', start);
  return conf.slice(start, end);
}

test('the production nginx config sends a strict page policy', () => {
  const conf = read('deploy/nginx.conf');
  assert.match(conf, /add_header Content-Security-Policy "default-src 'self'; script-src 'self';/);
  assert.match(conf, /object-src 'none'/);
  assert.match(conf, /frame-ancestors 'self'/);
  assert.match(conf, /add_header X-Content-Type-Options "nosniff" always;/);
  assert.match(conf, /add_header Referrer-Policy "no-referrer" always;/);
  assert.match(conf, /add_header X-Frame-Options "SAMEORIGIN" always;/);
  assert.match(conf, /add_header Permissions-Policy/);
  // HSTS must be present over https and omitted over plain http, never a
  // permanent header on a local http origin.
  assert.match(conf, /map \$forwarded_proto \$hsts_header/);
  assert.match(conf, /https\s+"max-age=31536000; includeSubDomains"/);
  assert.match(conf, /add_header Strict-Transport-Security \$hsts_header always;/);
  // The page policy must not be added to /api/: the API and the game iframe set
  // their own, and two policies would intersect.
  const api = locationBlock(conf, '/api/');
  assert.equal(api.includes('Content-Security-Policy'), false);
  assert.match(api, /X-Content-Type-Options/);
});

test('the preview server sends the same script policy as production', () => {
  const server = read('tools/dev-server.mjs');
  assert.match(server, /CONTENT_SECURITY_POLICY/);
  assert.match(server, /"script-src 'self'"/);
  assert.match(server, /"object-src 'none'"/);
  assert.match(server, /'Content-Security-Policy': CONTENT_SECURITY_POLICY/);
  // The preview is embedded in a cross-origin iframe, so framing is delegated
  // to the preview proxy instead of being locked to 'self' here.
  assert.equal(/"frame-ancestors/.test(server), false);
});

test('a CSP that blocks eval makes the syntax check unverifiable, never a failure', async () => {
  const OriginalFunction = globalThis.Function;
  // `new Function` is how the validator parses uploaded scripts. Under a
  // policy without 'unsafe-eval' the browser throws EvalError; that is not a
  // syntax error in the game, so the check must not fail the package.
  globalThis.Function = function blocked() {
    const error = new Error('blocked by Content-Security-Policy');
    error.name = 'EvalError';
    throw error;
  };
  try {
    const zip = buildZip([
      entry('index.html', '<!doctype html><html><body><script>window.parent.postMessage({channel:"xdars-game",version:1,type:"game_completed"},"*");</script></body></html>'),
      entry('game.js', 'var score = 1;')
    ]);
    const report = await H.inspect(zip, { kind: 'zip', resultMode: 'none' });
    const syntax = report.checks.find((check) => check.id === 'js_syntax');
    assert.ok(syntax, 'the syntax check must be reported');
    assert.equal(syntax.status, 'not_verifiable', JSON.stringify(report.checks));
    assert.equal(report.ok, true, 'a blocked parse never blocks a valid package');
  } finally {
    globalThis.Function = OriginalFunction;
  }
});

test('a real syntax error is still reported when parsing is available', async () => {
  const zip = buildZip([
    entry('index.html', '<!doctype html><html><body><script>window.parent.postMessage({channel:"xdars-game",version:1,type:"game_completed"},"*");</script></body></html>'),
    entry('game.js', 'function (')
  ]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'none' });
  const syntax = report.checks.find((check) => check.id === 'js_syntax');
  assert.equal(syntax.status, 'warning', JSON.stringify(report.checks));
});

test('the production build never publishes source maps or source modules', () => {
  const build = read('tools/build-frontend.mjs');
  assert.match(build, /sourceMap: false/);
  assert.equal(build.includes('sourceMappingURL'), false);
  // The public page is derived from index.html and loads the single bundle.
  assert.match(build, /publicHtml = html/);
  assert.ok(build.includes("const appAssetName = 'app.' + fingerprint(minified.code) + '.js';"));
  assert.ok(build.includes(".replace('</body>', '<script src=\"/assets/' + appAssetName + '\"></script>"));
  assert.match(build, /fs\.cpSync\(path\.join\(root, 'src', 'styles'\)/);
});

test('the production page never preloads the local font', () => {
  const build = read('tools/build-frontend.mjs');
  // Measured on a throttled mobile profile: the preload competed with the
  // critical stylesheet and the bundle and cost ~500 ms of first paint without
  // improving LCP, so the page discovers the font from @font-face instead.
  assert.equal(build.includes('rel="preload"'), false, 'the build must not inject a font preload');
  assert.equal(build.includes('Vazirmatn-Variable.woff2'), false, 'the build must not name the font file');
  // The font itself stays published and declared where the page asks for it.
  assert.match(read('src/styles/app.css'), /@font-face[\s\S]*?Vazirmatn-Variable\.woff2/);
});
