'use strict';
/*
 * The student's answer sheet in a real browser.
 *
 * The unit tests prove the text and the stylesheet say the right thing; this
 * test proves what the student actually reads. Chromium renders the same
 * modules the answer sheet uses (`CM.mathText` + `CM.math`, the vendored KaTeX
 * and the real stylesheet), and the page reports back the measured result:
 *
 *  - the numbers inside a formula are Persian digits and stay in mathematical
 *    order, left to right, inside right-to-left Persian prose;
 *  - a formula is never smaller than the sentence it sits in, even when the
 *    sheet shows it inside a compact 11px line (the reported "tiny digits");
 *  - the Persian digit inside a formula is drawn with the app's Persian font,
 *    not with a generic fallback the KaTeX fonts do not contain;
 *  - nothing raw reaches the student: no `$`, no `\frac`, no `\ldots`;
 *  - a 375px viewport does not scroll sideways.
 *
 * The run needs a Chrome/Chromium binary (`CHROME_BIN` or one on PATH) and is
 * skipped with a clear message when the machine has none, so the ordinary
 * `npm test` run stays browser-free.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..', '..');

const FIXTURE = {
  // The reference question of the acceptance fixture: a sequence, its source
  // answer sheet, and the calculation the student reads.
  question: '۵، ۹، ۱۳، ۱۷، …',
  explanation: 'اختلاف هر دو جملهٔ پیاپی ۴ است. از جملهٔ اول تا جملهٔ دوازدهم، ۱۱ فاصله داریم؛ '
    + 'بنابراین ۱۱ بار ۴ واحد اضافه می‌کنیم: $۵ + ۱۱ \\times ۴ = ۴۹$',
  display: '۵ + ۱۱ \\times ۴ = ۴۹',
  // A formula KaTeX cannot typeset: the reader must still get readable source,
  // never an empty box and never a script.
  broken: '\\frac{۱}{'
};

const PAGE = [
  '<!doctype html>',
  '<html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>Xdars answer sheet</title>',
  '<link rel="stylesheet" href="/src/vendor/katex/katex.min.css">',
  '<link rel="stylesheet" href="/src/styles/app.css">',
  '</head><body>',
  '<main class="question-preview" id="sheet"></main>',
  '<script src="/src/vendor/katex/katex.min.js"></script>',
  '<script src="/src/core/math.js"></script>',
  '<script src="/src/core/math-text.js"></script>',
  '<script src="/src/core/cmq-visible-text.js"></script>',
  '</body></html>'
].join('\n');

/**
 * Builds the answer sheet the way the student screen does and reports what the
 * browser measured. It is evaluated inside the page, so everything it touches
 * is the real renderer, the real stylesheet and the real fonts.
 */
const MEASURE = '(' + (async function measure(fixture) {
  const sheet = document.getElementById('sheet');
  // The answer sheet nests its lines in a compact block, which is exactly where
  // the reported formulas came out tiny.
  const compact = document.createElement('div');
  compact.className = 'small';
  sheet.appendChild(compact);

  const questionLine = document.createElement('div');
  questionLine.className = 'math-text';
  compact.appendChild(questionLine);
  window.CM.mathText.renderInto(questionLine, fixture.question);

  const answerLine = document.createElement('div');
  answerLine.className = 'math-text';
  compact.appendChild(answerLine);
  window.CM.mathText.renderInto(answerLine, fixture.explanation);

  const displayLine = document.createElement('div');
  displayLine.className = 'math-text';
  compact.appendChild(displayLine);
  window.CM.mathText.renderInto(displayLine, '$$' + fixture.display + '$$');

  // An environment keeps Persian digits in its body: the numbers inside a
  // `cases` block are ordinary mathematics and must typeset, not fall back to
  // raw source because the module stopped converting at `\begin`.
  const environmentLine = document.createElement('div');
  environmentLine.className = 'math-text';
  compact.appendChild(environmentLine);
  // Normalized first, exactly as the importer does, then rendered.
  const environmentSource = '$$\\begin{cases} x + y = 5 \\\\ x - y = 1 \\end{cases}$$';
  window.CM.mathText.renderInto(environmentLine, window.CM.cmqVisibleText.normalize(environmentSource).text);

  // A standalone formula from `q.formulas` is bare LaTeX with no delimiter: the
  // sheet typesets exactly the stored string through `CM.math.formulaNode`, so
  // it is normalized and rendered the same way here.
  const standaloneHost = document.createElement('div');
  standaloneHost.className = 'math-formulas';
  compact.appendChild(standaloneHost);
  const standalone = window.CM.cmqVisibleText.normalizeFormula('\\frac{1}{2} + \\sqrt{9} = 2');
  standaloneHost.appendChild(window.CM.math.formulaNode(standalone.text));

  const brokenHost = document.createElement('div');
  brokenHost.className = 'math-formula';
  brokenHost.appendChild(window.CM.math.fallback(fixture.broken));
  compact.appendChild(brokenHost);

  if (document.fonts && document.fonts.ready) await document.fonts.ready;

  const inlineKatex = answerLine.querySelector('.katex');
  const displayKatex = displayLine.querySelector('.katex');
  const fallbackNode = brokenHost.querySelector('.math-fallback');
  const digit = answerLine.querySelector('.mord');
  const root = document.documentElement;
  return {
    katexCount: sheet.querySelectorAll('.katex').length,
    compactFontSize: parseFloat(getComputedStyle(compact).fontSize),
    inlineFontSize: inlineKatex ? parseFloat(getComputedStyle(inlineKatex).fontSize) : null,
    displayFontSize: displayKatex ? parseFloat(getComputedStyle(displayKatex).fontSize) : null,
    fallbackFontSize: fallbackNode ? parseFloat(getComputedStyle(fallbackNode).fontSize) : null,
    katexFontFamily: inlineKatex ? getComputedStyle(inlineKatex).fontFamily : '',
    digitFontFamily: digit ? getComputedStyle(digit).fontFamily : '',
    persianFontLoaded: !!(document.fonts && Array.from(document.fonts).some((face) => /Vazirmatn/.test(face.family) && face.status === 'loaded')),
    // The three lines a student reads. The deliberately broken formula below
    // is measured on its own: it is the readable-source fallback.
    sheetText: questionLine.textContent + answerLine.textContent + displayLine.textContent,
    environmentTypeset: !!environmentLine.querySelector('.katex') && !environmentLine.querySelector('.math-fallback'),
    environmentText: environmentLine.textContent,
    environmentFontSize: environmentLine.querySelector('.katex')
      ? parseFloat(getComputedStyle(environmentLine.querySelector('.katex')).fontSize)
      : null,
    standaloneSource: standalone.text,
    standaloneTypeset: !!standaloneHost.querySelector('.katex') && !standaloneHost.querySelector('.math-fallback'),
    standaloneText: standaloneHost.textContent,
    standaloneDirection: standaloneHost.querySelector('.math-formula')
      ? getComputedStyle(standaloneHost.querySelector('.math-formula')).direction
      : null,
    fallbackText: brokenHost.textContent,
    displayText: displayKatex ? displayKatex.textContent : '',
    displayDirection: displayKatex ? getComputedStyle(displayKatex.parentNode).direction : null,
    scrollWidth: root.scrollWidth,
    clientWidth: root.clientWidth
  };
}).toString() + ')(' + JSON.stringify(FIXTURE) + ')';

function findChrome() {
  const candidates = [process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (result.status === 0) return candidate;
  }
  return null;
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

/** Serves the page and the repository's own assets, and nothing outside them. */
function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(PAGE);
      return;
    }
    const target = path.join(ROOT, decodeURIComponent(url.pathname));
    if (!target.startsWith(ROOT) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': contentType(target), 'cache-control': 'no-store' });
    response.end(fs.readFileSync(target));
  });
}

/** The smallest DevTools client this test needs: one socket, one reply at a time. */
class DevTools {
  constructor(url) {
    this.nextId = 0;
    this.pending = new Map();
    this.socket = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome DevTools')), { once: true });
      this.socket.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        const entry = message.id ? this.pending.get(message.id) : null;
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || 'Chrome DevTools command failed'));
        else entry.resolve(message.result || {});
      });
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    const packet = { id, method, params };
    if (sessionId) packet.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Timed out waiting for Chrome DevTools: ' + method));
      }, 20000);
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
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (browser.exitCode !== null) throw new Error('Chromium exited before DevTools was ready: ' + stderr());
    if (fs.existsSync(filePath)) {
      const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0) return port;
    }
    await delay(50);
  }
  throw new Error('Chromium did not create DevToolsActivePort: ' + stderr());
}

/**
 * Loads the sheet in a real Chromium at the given viewport, measures it and
 * saves a screenshot of exactly the frame it measured.
 */
async function readSheet(chromePath, origin, viewport, screenshotPath) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-sheet-chrome-'));
  let stderr = '';
  const browser = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--user-data-dir=' + profile,
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  browser.stderr.on('data', (chunk) => { stderr += String(chunk).slice(-2000); });

  let client = null;
  try {
    const port = await waitForPortFile(path.join(profile, 'DevToolsActivePort'), browser, () => stderr);
    const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
    client = new DevTools(version.webSocketDebuggerUrl);
    await client.ready;
    const target = await client.send('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const session = attached.sessionId;
    await client.send('Page.enable', {}, session);
    await client.send('Runtime.enable', {}, session);
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: viewport.width < 500
    }, session);
    await client.send('Page.navigate', { url: origin + '/' }, session);

    // Wait for the modules the page loads, then measure.
    const deadline = Date.now() + 20000;
    for (;;) {
      const probe = await client.send('Runtime.evaluate', {
        expression: '!!(window.CM && CM.mathText && CM.math && window.katex)',
        returnByValue: true
      }, session);
      if (probe.result && probe.result.value === true) break;
      if (Date.now() > deadline) throw new Error('The page never loaded its math modules: ' + stderr);
      await delay(100);
    }

    const measured = await client.send('Runtime.evaluate', {
      expression: MEASURE,
      returnByValue: true,
      awaitPromise: true
    }, session);
    if (measured.exceptionDetails) throw new Error(measured.exceptionDetails.text || 'The measurement failed');
    const state = measured.result.value;

    const shot = await client.send('Page.captureScreenshot', { format: 'png' }, session);
    fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
    return state;
  } finally {
    if (client) client.close();
    browser.kill('SIGKILL');
  }
}

test('the student answer sheet reads correctly in real Chromium', { timeout: 180000 }, async () => {
  const chromePath = findChrome();
  assert.ok(chromePath, 'no Chrome/Chromium binary found: set CHROME_BIN to run the answer-sheet browser test');

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-sheet-shot-'));
  const desktopShot = path.join(shots, 'answer-sheet-desktop.png');
  const mobileShot = path.join(shots, 'answer-sheet-375.png');

  try {
    const desktop = await readSheet(chromePath, origin, { width: 1200, height: 900 }, desktopShot);

    // The formulas are really typeset, and the digits inside them are Persian.
    assert.ok(desktop.katexCount >= 2, 'the inline and the display formula must both be typeset');
    assert.match(desktop.sheetText, /۴۹/, 'the answer is read as a Persian number');
    assert.doesNotMatch(desktop.sheetText, /\$/, 'no delimiter reaches the student');
    assert.doesNotMatch(desktop.sheetText, /\\frac|\\ldots|\\times/, 'no LaTeX command reaches the student');
    assert.match(desktop.fallbackText, /\\frac/, 'a formula KaTeX cannot typeset still shows its own readable source');
    assert.equal(desktop.displayText.replace(/\s+/g, ''), '۵+۱۱×۴=۴۹', 'the display formula keeps its order, left to right');

    // Readable: a formula inside an 11px compact line is larger than that line,
    // and the fallback is not shrunk by the formula-list rule.
    assert.equal(desktop.compactFontSize, 11, 'the compact line is the 11px context the bug came from');
    assert.ok(desktop.inlineFontSize >= 13, 'the inline formula is at least 13px: ' + desktop.inlineFontSize);
    assert.ok(desktop.inlineFontSize > desktop.compactFontSize, 'the formula is never smaller than its sentence');
    assert.ok(desktop.displayFontSize >= 14, 'the display formula is at least 14px: ' + desktop.displayFontSize);
    assert.ok(desktop.fallbackFontSize >= 14, 'readable source is not shrunk by the formula-list rule: ' + desktop.fallbackFontSize);

    // The Persian digit keeps the app's Persian font instead of a generic serif.
    assert.match(desktop.katexFontFamily, /Vazirmatn/, 'the KaTeX font stack names the Persian font: ' + desktop.katexFontFamily);
    assert.match(desktop.digitFontFamily, /Vazirmatn/, 'the Persian digit itself resolves to the Persian font: ' + desktop.digitFontFamily);
    assert.equal(desktop.persianFontLoaded, true, 'the Persian font is actually loaded, so the glyph is not a fallback');
    assert.equal(desktop.displayDirection, 'ltr', 'the formula keeps its own left-to-right direction');

    // A `cases` environment is typeset with Persian digits in its body: the
    // module protects only the environment name, never the numbers.
    assert.equal(desktop.environmentTypeset, true, 'an environment formula compiles instead of falling back to source');
    assert.match(desktop.environmentText.replace(/\s+/g, ''), /۵/, 'its body carries Persian digits');
    assert.doesNotMatch(desktop.environmentText, /\$|\\begin/, 'and no delimiter or environment name reaches the student');
    assert.ok(desktop.environmentFontSize >= 14, 'the environment block keeps the display formula floor: ' + desktop.environmentFontSize);

    // A standalone formula (`q.formulas`) is typeset from its bare source: the
    // offline sheet renders it through the same helper, so it must not need a
    // delimiter and must not reach the reader as LaTeX.
    assert.equal(desktop.standaloneSource.indexOf('$'), -1, 'no delimiter is added to a formula entry');
    assert.equal(desktop.standaloneTypeset, true, 'the standalone formula compiles instead of falling back to source');
    assert.match(desktop.standaloneText.replace(/\s+/g, ''), /۱/, 'its digits are Persian');
    assert.doesNotMatch(desktop.standaloneText, /\$|\\frac|\\sqrt/, 'and no LaTeX command reaches the student');
    assert.equal(desktop.standaloneDirection, 'ltr', 'the standalone formula keeps its own left-to-right direction');

    assert.ok(fs.existsSync(desktopShot), 'a screenshot of the answer sheet is saved at ' + desktopShot);
    assert.ok(fs.statSync(desktopShot).size > 4000, 'the screenshot is a real render, not an empty frame');

    // The same sheet on a 375px phone screen: no sideways scrolling.
    const mobile = await readSheet(chromePath, origin, { width: 375, height: 800 }, mobileShot);
    assert.ok(mobile.scrollWidth <= mobile.clientWidth + 2, 'the sheet does not scroll sideways at 375px: ' + mobile.scrollWidth + ' vs ' + mobile.clientWidth);
    assert.match(mobile.sheetText, /۴۹/);
    assert.equal(mobile.standaloneTypeset, true, 'the standalone formula also compiles on a phone screen');
    assert.match(mobile.standaloneText.replace(/\s+/g, ''), /۱/, 'with Persian digits at 375px');
    assert.ok(fs.existsSync(mobileShot), 'a mobile screenshot is saved at ' + mobileShot);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
