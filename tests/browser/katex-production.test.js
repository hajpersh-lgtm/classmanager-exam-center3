'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_ROOT = path.join(ROOT, 'public');
const MATH_SOURCE_PATH = path.join(ROOT, 'src', 'core', 'math.js');
const NGINX_TEMPLATE_PATH = path.join(ROOT, 'deploy', 'nginx.conf');
const CSP_MODULE_PATH = path.join(ROOT, 'deploy', 'csp.js');

const HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head><meta charset="utf-8"><title>Xdars KaTeX browser check</title></head>',
  '<body>',
  '  <main id="test-mount"></main>',
  '  <script src="/__browser__/math.js"></script>',
  '  <script src="/__browser__/harness.js"></script>',
  '</body>',
  '</html>'
].join('\n');

const HARNESS = [
  '(function () {',
  '  const state = window.__katexBrowserResult = { done: false };',
  '  try {',
  '    window.CM = window.CM || {};',
  '    window.CM.schema = { normalizeFormulas(input) { return Array.isArray(input) ? input : []; } };',
  "    const host = document.getElementById('test-mount');",
  "    const formulas = ['\\\\frac{1}{2}', '\\\\sqrt{2}'];",
  '    const box = window.CM.math.appendFormulas(host, formulas);',
  '    const holders = Array.from(box.children);',
  "    state.initialFallbackCount = holders.filter((holder) => !!holder.querySelector('code.math-fallback')).length;",
  '    (async () => {',
  '      const deadline = Date.now() + 12000;',
  "      while (Date.now() < deadline && holders.some((holder) => !holder.querySelector('.katex'))) {",
  '        await new Promise((resolve) => setTimeout(resolve, 50));',
  '      }',
  "      if (holders.some((holder) => !holder.querySelector('.katex'))) throw new Error('KaTeX did not replace every readable fallback before timeout');",
  "      const loadedFaces = await document.fonts.load('16px KaTeX_Main', '0123456789');",
  '      await document.fonts.ready;',
  '      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));',
  "      state.renderedFormulaCount = holders.filter((holder) => !!holder.querySelector('.katex')).length;",
  "      state.fontFamily = getComputedStyle(holders[0].querySelector('.katex')).fontFamily;",
  "      state.fontCheck = document.fonts.check('16px KaTeX_Main', '0123456789');",
  "      state.loadedKaTeXFaces = loadedFaces.filter((face) => face.family.includes('KaTeX')).map((face) => ({ family: face.family, status: face.status }));",
  "      state.fontRequests = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname).filter((pathname) => pathname.toLowerCase().endsWith('.woff2'));",
  "      state.vendorRequests = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname).filter((pathname) => pathname.startsWith('/assets/katex.') && pathname.endsWith('.js'));",
  "      state.stylesheetRequests = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname).filter((pathname) => pathname === '/src/vendor/katex/katex.min.css');",
  '      state.done = true;',
  '    })().catch((error) => { state.error = String(error && error.message ? error.message : error); state.done = true; });',
  '  } catch (error) { state.error = String(error && error.message ? error.message : error); state.done = true; }',
  '})();'
].join('\n');

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser'
  ].filter(Boolean);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (result.status === 0) return candidate;
  }
  throw new Error('No Chrome/Chromium executable found. The CI runner must provide CHROME_BIN or a Chrome binary on PATH.');
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.svg': 'image/svg+xml'
  })[extension] || 'application/octet-stream';
}

function createAssetServer({ publicRoot, runtimeMath, cspPolicy, katexAssetName }) {
  return http.createServer((request, response) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    } catch {
      response.writeHead(400).end('Bad URL');
      return;
    }

    if (pathname === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': cspPolicy,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      response.end(HTML);
      return;
    }
    if (pathname === '/__browser__/math.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(runtimeMath);
      return;
    }
    if (pathname === '/__browser__/harness.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(HARNESS);
      return;
    }
    if (pathname === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }

    const filePath = path.resolve(publicRoot, '.' + pathname);
    if (!filePath.startsWith(publicRoot + path.sep) || pathname.split('/').some((part) => part.startsWith('.'))) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
      return;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }

    const headers = {
      'Content-Type': contentType(filePath),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': pathname === '/assets/' + katexAssetName
        ? 'public, max-age=31536000, immutable'
        : 'no-cache'
    };
    response.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(response);
  });
}

class DevToolsClient {
  constructor(url) {
    this.nextId = 0;
    this.pending = new Map();
    this.events = [];
    this.socket = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome DevTools')), { once: true });
      this.socket.addEventListener('message', (event) => this.receive(event));
    });
  }

  receive(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || 'Chrome DevTools command failed'));
      else entry.resolve(message.result || {});
      return;
    }
    this.events.push(message);
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    const packet = { id, method, params };
    if (sessionId) packet.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Timed out waiting for Chrome DevTools: ' + method));
      }, 10000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (error) => { clearTimeout(timeout); reject(error); }
      });
      this.socket.send(JSON.stringify(packet));
    });
  }

  close() {
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

async function waitForPortFile(filePath, browser, stderr) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (browser.exitCode !== null) throw new Error('Chrome exited before DevTools was ready: ' + stderr());
    if (fs.existsSync(filePath)) {
      const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0 && lines[1]) return { port, path: lines[1] };
    }
    await delay(50);
  }
  throw new Error('Chrome did not create DevToolsActivePort: ' + stderr());
}

async function waitForValue(evaluate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate('window.__katexBrowserResult && window.__katexBrowserResult.done ? window.__katexBrowserResult : null');
    if (value) return value;
    await delay(75);
  }
  const partial = await evaluate('window.__katexBrowserResult || null');
  throw new Error('Timed out waiting for the real-browser result: ' + JSON.stringify(partial));
}

test('Production KaTeX loads JS, stylesheet and fonts in real Chromium under the rendered Production CSP', { timeout: 45000 }, async () => {
  assert.ok(fs.existsSync(path.join(PUBLIC_ROOT, 'index.html')), 'run the cPanel build before this browser test');
  const assetsDir = path.join(PUBLIC_ROOT, 'assets');
  const katexAssets = fs.readdirSync(assetsDir).filter((name) => /^katex\.[a-f0-9]{16}\.js$/.test(name));
  assert.equal(katexAssets.length, 1, 'the Production build must emit exactly one fingerprinted KaTeX asset');
  const katexAssetName = katexAssets[0];
  const stylesheetPath = path.join(PUBLIC_ROOT, 'src', 'vendor', 'katex', 'katex.min.css');
  assert.ok(fs.existsSync(stylesheetPath), 'the built Production tree must include the KaTeX stylesheet');

  const mathSource = fs.readFileSync(MATH_SOURCE_PATH, 'utf8');
  const marker = "const KATEX_ASSET_URL = '__CM_KATEX_ASSET_URL__';";
  assert.equal(mathSource.split(marker).length - 1, 1, 'the source runtime must contain exactly one Production URL marker');
  const runtimeMath = mathSource.replace(marker, "const KATEX_ASSET_URL = '/assets/" + katexAssetName + "';");

  const cspModule = require(CSP_MODULE_PATH);
  const nginxTemplate = fs.readFileSync(NGINX_TEMPLATE_PATH, 'utf8');
  const pageHtml = fs.readFileSync(path.join(PUBLIC_ROOT, 'index.html'), 'utf8');
  const deployment = cspModule.resolveDeployment(process.env, { pageHtml });
  const renderedNginx = cspModule.renderNginxConfig(nginxTemplate, deployment);
  const cspMatch = /add_header Content-Security-Policy "([^"]+)" always;/.exec(renderedNginx);
  assert.ok(cspMatch, 'the real Production nginx template must contain a rendered CSP header');
  const cspPolicy = cspMatch[1];

  const chromePath = findChrome();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-katex-chrome-'));
  const server = createAssetServer({ publicRoot: PUBLIC_ROOT, runtimeMath, cspPolicy, katexAssetName });
  let browser = null;
  let client = null;
  let browserStderr = '';

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    const serverOrigin = 'http://127.0.0.1:' + address.port;

    browser = spawn(chromePath, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      '--user-data-dir=' + profile,
      'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    browser.stderr.on('data', (chunk) => { browserStderr += String(chunk).slice(-2000); });

    const activePort = await waitForPortFile(path.join(profile, 'DevToolsActivePort'), browser, () => browserStderr);
    const versionResponse = await fetch('http://127.0.0.1:' + activePort.port + '/json/version');
    assert.equal(versionResponse.status, 200, 'Chrome DevTools endpoint should be available');
    const version = await versionResponse.json();

    client = new DevToolsClient(version.webSocketDebuggerUrl);
    await client.ready;
    const target = await client.send('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sessionId = attached.sessionId;

    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    await client.send('Network.enable', {}, sessionId);
    await client.send('Log.enable', {}, sessionId);
    await client.send('Page.navigate', { url: serverOrigin + '/' }, sessionId);

    const evaluate = async (expression) => {
      const reply = await client.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true
      }, sessionId);
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.text || 'Browser JavaScript evaluation failed');
      return reply.result ? reply.result.value : undefined;
    };

    const result = await waitForValue(evaluate, 18000);
    assert.equal(result.error, undefined, result.error || 'The browser harness reported an error');
    assert.equal(result.initialFallbackCount, 2, 'both formulas must first render as readable fallback text');
    assert.equal(result.renderedFormulaCount, 2, 'both formulas must upgrade to real KaTeX markup');
    assert.match(result.fontFamily, /KaTeX_Main/, 'the rendered formula must use the vendored KaTeX font family');
    assert.equal(result.fontCheck, true, 'the KaTeX font face must be available to the browser');
    assert.ok(result.loadedKaTeXFaces.some((face) => face.status === 'loaded'), 'at least one KaTeX font face must be loaded');
    assert.ok(result.fontRequests.length > 0, 'the browser must actually request a same-origin WOFF2 font');
    assert.equal(result.vendorRequests.length, 1, 'the fingerprinted vendor JS must be requested once');
    assert.equal(result.stylesheetRequests.length, 1, 'the KaTeX stylesheet must be requested once');

    const targetEvents = client.events.filter((event) => event.sessionId === sessionId);
    const blockedByCsp = targetEvents.filter((event) =>
      event.method === 'Network.loadingFailed' && String(event.params.blockedReason || '').toLowerCase() === 'csp'
    );
    const cspConsoleErrors = targetEvents.filter((event) =>
      event.method === 'Log.entryAdded' &&
      event.params.entry &&
      event.params.entry.level === 'error' &&
      /content security policy|violates the following directive|refused to (?:load|apply)/i.test(event.params.entry.text || '')
    );
    assert.deepEqual(blockedByCsp, [], 'CSP must not block the deferred vendor, CSS or font resources');
    assert.deepEqual(cspConsoleErrors, [], 'the browser console must not report a CSP violation');

    const responseByPath = new Map();
    for (const event of targetEvents) {
      if (event.method !== 'Network.responseReceived') continue;
      const response = event.params.response;
      try {
        responseByPath.set(new URL(response.url).pathname, { status: response.status, headers: response.headers || {} });
      } catch { /* ignore non-URL responses */ }
    }
    const expectedPaths = ['/assets/' + katexAssetName, '/src/vendor/katex/katex.min.css'];
    for (const fontPath of result.fontRequests) expectedPaths.push(fontPath);
    for (const pathname of expectedPaths) {
      const response = responseByPath.get(pathname);
      assert.ok(response, 'the browser must receive ' + pathname);
      assert.equal(response.status, 200, pathname + ' must return HTTP 200');
    }
  } finally {
    if (client) client.close();
    if (browser && browser.exitCode === null) {
      const waitForBrowserExit = async (timeoutMs) => {
        if (browser.exitCode !== null) return true;
        return Promise.race([
          new Promise((resolve) => browser.once('exit', () => resolve(true))),
          delay(timeoutMs).then(() => false)
        ]);
      };

      browser.kill('SIGTERM');
      let browserExited = await waitForBrowserExit(3000);
      if (!browserExited && browser.exitCode === null) {
        browser.kill('SIGKILL');
        browserExited = await waitForBrowserExit(5000);
      }
      if (!browserExited && browser.exitCode === null) {
        if (server.listening) await new Promise((resolve) => server.close(resolve));
        throw new Error('Chrome did not exit after SIGTERM/SIGKILL; leaving its profile directory untouched');
      }
    }
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    // Chromium can finish filesystem cleanup just after its exit event.
    // Retry transient ENOTEMPTY/EBUSY errors instead of failing an otherwise
    // successful browser assertion during temporary-profile removal.
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
