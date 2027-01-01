'use strict';
/*
 * A number sequence inside a Persian sentence, in a real browser.
 *
 * The reported bug: «۱. در الگوی عددی ۴، ۹، ۱۹، ۳۹، … عدد بعدی برابر ______
 * است.» reached the student with the sequence turned around, because the
 * paragraph is right-to-left and a plain sequence is not a formula. The fix is
 * a rendering rule, so only a real engine can prove it: `CM.mathText.renderInto`
 * puts the sequence in its own `bdi` (`dir="ltr"`, `unicode-bidi: isolate`) and
 * the paragraph around it stays right-to-left.
 *
 * The page loads the repository's own renderer and stylesheet, renders the
 * sentence exactly as `D.mathText` does, and reports what Chromium measured:
 *
 *  - the paragraph is right-to-left and right-aligned;
 *  - the sequence element is `ltr` and isolated;
 *  - reading the sequence's own characters in layout order gives exactly
 *    `۴، ۹، ۱۹، ۳۹، …` — no digit, comma or ellipsis lost, none reordered;
 *  - the Persian sentence before the sequence stays to its right and the
 *    sentence after it to its left;
 *  - the same holds at a 375px phone width, with no sideways scrolling.
 *
 * The run needs a Chrome/Chromium binary (`CHROME_BIN` or one on PATH) and fails
 * with that message when the machine has none: this test is the only proof of
 * the fix, so it never skips itself out of a green run. The browser is found the
 * same way `tests/browser/katex-production.test.js` finds it, and the ordinary
 * `npm test` run stays browser-free because it only runs `tests/*.test.js`.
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
  // The exact sentence of the reported bug.
  text: '۱. در الگوی عددی ۴، ۹، ۱۹، ۳۹، … عدد بعدی برابر ______ است.',
  sequence: '۴، ۹، ۱۹، ۳۹، …',
  before: '۱. در الگوی عددی ',
  after: ' عدد بعدی برابر ______ است.'
};

const PAGE = [
  '<!doctype html>',
  '<html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>Xdars sequence direction</title>',
  '<link rel="stylesheet" href="/src/styles/app.css">',
  '</head><body>',
  '<main class="question-preview" id="sheet"></main>',
  '<script src="/src/core/math-text.js"></script>',
  '</body></html>'
].join('\n');

/**
 * Renders the sentence the way the student's page does and reports what the
 * browser measured. It runs inside the page, against the real renderer and the
 * real stylesheet.
 */
const MEASURE = '(' + (async function measure(fixture) {
  const sheet = document.getElementById('sheet');
  // The student's exam line: `D.mathText(q.text, { class: 'runner-question math-text' })`.
  const line = document.createElement('div');
  line.className = 'runner-question math-text';
  sheet.appendChild(line);
  window.CM.mathText.renderInto(line, fixture.text);

  if (document.fonts && document.fonts.ready) await document.fonts.ready;

  const sequence = line.querySelector('.math-sequence');
  const children = Array.from(line.childNodes).map((node) => ({
    tag: node.nodeType === 3 ? '#text' : String(node.tagName || ''),
    text: node.textContent
  }));

  function rectOf(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: Math.round(rect.top), width: rect.width };
  }

  /**
   * The sequence's characters in the order they are drawn: line by line from
   * the top, and left to right inside each line. If the bidi algorithm turned
   * the run around, this string comes back reversed.
   */
  function visualOrder(node) {
    const characters = String(node.textContent || '');
    const textNode = node.firstChild;
    if (!textNode) return '';
    const measured = [];
    for (let i = 0; i < characters.length; i += 1) {
      const range = document.createRange();
      range.setStart(textNode, i);
      range.setEnd(textNode, i + 1);
      const rect = range.getBoundingClientRect();
      measured.push({ ch: characters.charAt(i), left: rect.left, top: Math.round(rect.top) });
    }
    const lines = [];
    measured.forEach((entry) => {
      let lineEntry = lines.find((candidate) => Math.abs(candidate.top - entry.top) <= 2);
      if (!lineEntry) {
        lineEntry = { top: entry.top, characters: [] };
        lines.push(lineEntry);
      }
      lineEntry.characters.push(entry);
    });
    lines.sort((a, b) => a.top - b.top);
    return lines
      .map((lineEntry) => lineEntry.characters.slice().sort((a, b) => a.left - b.left).map((entry) => entry.ch).join(''))
      .join('');
  }

  const style = sequence ? getComputedStyle(sequence) : null;
  const lineStyle = getComputedStyle(line);
  const root = document.documentElement;
  const sequenceText = sequence ? String(sequence.textContent || '') : '';
  return {
    lineDirection: lineStyle.direction,
    lineTextAlign: lineStyle.textAlign,
    lineDirAttribute: line.getAttribute('dir'),
    sequenceTag: sequence ? sequence.tagName : '',
    sequenceDirAttribute: sequence ? sequence.getAttribute('dir') : null,
    sequenceDirection: style ? style.direction : null,
    sequenceUnicodeBidi: style ? style.unicodeBidi : null,
    sequenceClassName: sequence ? sequence.className : '',
    sequenceText: sequenceText,
    sequenceDigits: (sequenceText.match(/[۰-۹0-9]/g) || []).length,
    sequenceCommas: (sequenceText.match(/،/g) || []).length,
    sequenceEllipses: (sequenceText.match(/…/g) || []).length,
    visualOrder: sequence ? visualOrder(sequence) : '',
    lineText: line.textContent,
    children: children,
    beforeRect: children.length ? rectOf(line.childNodes[0]) : null,
    sequenceRect: sequence ? rectOf(sequence) : null,
    afterRect: children.length ? rectOf(line.childNodes[children.length - 1]) : null,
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
  // No skip: a machine without a browser cannot prove the fix, so it fails.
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
 * Loads the sentence in a real Chromium at the given viewport, measures it and
 * saves a screenshot of exactly the frame it measured.
 */
async function readSequence(chromePath, origin, viewport, screenshotPath) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-sequence-chrome-'));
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

    // Wait for the renderer the page loads, then measure.
    const deadline = Date.now() + 20000;
    for (;;) {
      const probe = await client.send('Runtime.evaluate', {
        expression: '!!(window.CM && CM.mathText)',
        returnByValue: true
      }, session);
      if (probe.result && probe.result.value === true) break;
      if (Date.now() > deadline) throw new Error('The page never loaded the math text renderer: ' + stderr);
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

/** The assertions that must hold at every width. */
function assertSequence(state, label) {
  // The sequence is its own element, and that element is the isolated one.
  assert.equal(state.sequenceTag, 'BDI', label + ': the sequence has its own isolated element');
  assert.equal(state.sequenceClassName, 'math-sequence', label + ': it is the sequence element');
  assert.equal(state.sequenceDirAttribute, 'ltr', label + ': the sequence is left-to-right');
  assert.equal(state.sequenceDirection, 'ltr', label + ': the browser computes ltr for it');
  assert.equal(state.sequenceUnicodeBidi, 'isolate', label + ': the sequence is bidi-isolated');

  // The paragraph around it keeps its own direction.
  assert.equal(state.lineDirection, 'rtl', label + ': the paragraph stays right-to-left');
  assert.equal(state.lineTextAlign, 'right', label + ': the paragraph stays right-aligned');
  assert.equal(state.lineDirAttribute, 'rtl', label + ': the paragraph carries its own direction');

  // Nothing lost: the element holds the sequence character for character.
  assert.equal(state.sequenceText, FIXTURE.sequence, label + ': the sequence reads exactly as written');
  assert.equal(state.sequenceDigits, 6, label + ': all six digits are there');
  assert.equal(state.sequenceCommas, 4, label + ': all four commas are there');
  assert.equal(state.sequenceEllipses, 1, label + ': the ellipsis is there');

  // Nothing reordered: reading it in layout order gives the same string.
  assert.equal(state.visualOrder.replace(/\s+/g, ''), FIXTURE.sequence.replace(/\s+/g, ''),
    label + ': the sequence is drawn left to right as ' + FIXTURE.sequence);

  // The sentence itself is untouched, and the prose sits around the sequence.
  assert.equal(state.lineText, FIXTURE.text, label + ': no character of the question is dropped');
  assert.deepEqual(state.children.map((child) => child.tag), ['#text', 'BDI', '#text'], label + ': prose, sequence, prose');
  assert.equal(state.children[0].text, FIXTURE.before, label + ': the sentence before the sequence is unchanged');
  assert.equal(state.children[2].text, FIXTURE.after, label + ': the sentence after the sequence is unchanged');
}

test('a plain number sequence stays isolated inside a right-to-left sentence', { timeout: 180000 }, async () => {
  const chromePath = findChrome();

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-sequence-shot-'));
  const desktopShot = path.join(shots, 'sequence-desktop.png');
  const mobileShot = path.join(shots, 'sequence-375.png');

  try {
    const desktop = await readSequence(chromePath, origin, { width: 1200, height: 900 }, desktopShot);
    assertSequence(desktop, 'desktop');

    // The paragraph begins on the right: the prose before the sequence sits to
    // its right and the prose after it to its left, on the same line.
    assert.ok(desktop.beforeRect && desktop.sequenceRect && desktop.afterRect, 'every part of the line is measured');
    assert.ok(Math.abs(desktop.beforeRect.top - desktop.sequenceRect.top) <= 4, 'the sequence is on the line of the sentence before it');
    assert.ok(desktop.beforeRect.left >= desktop.sequenceRect.right - 2,
      'the sentence before the sequence stays to its right: ' + desktop.beforeRect.left + ' vs ' + desktop.sequenceRect.right);
    if (Math.abs(desktop.afterRect.top - desktop.sequenceRect.top) <= 4) {
      assert.ok(desktop.sequenceRect.left >= desktop.afterRect.right - 2,
        'the sentence after the sequence stays to its left: ' + desktop.sequenceRect.left + ' vs ' + desktop.afterRect.right);
    }
    assert.ok(fs.existsSync(desktopShot), 'a screenshot of the desktop line is saved at ' + desktopShot);
    assert.ok(fs.statSync(desktopShot).size > 2000, 'the screenshot is a real render, not an empty frame');

    // The same sentence on a 375px phone screen: still isolated, still in
    // order, and no sideways scrolling.
    const mobile = await readSequence(chromePath, origin, { width: 375, height: 800 }, mobileShot);
    assertSequence(mobile, '375px');
    assert.ok(mobile.scrollWidth <= mobile.clientWidth + 2,
      'the sentence does not scroll sideways at 375px: ' + mobile.scrollWidth + ' vs ' + mobile.clientWidth);
    assert.ok(fs.existsSync(mobileShot), 'a mobile screenshot is saved at ' + mobileShot);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
