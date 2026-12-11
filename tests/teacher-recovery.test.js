'use strict';
/*
 * The public teacher password-recovery page (`/reset#token=…`).
 *
 * Two things a future change can silently break are pinned here: which route
 * opens the page (and that it never boots the signed-in workspace), and the
 * request the form makes — endpoint, payload keys and the local checks that run
 * before anything is sent. The token transport is pinned too: it must arrive in
 * the URL fragment only, the fragment must be stripped with `replaceState`
 * before anything else runs, and the token must never be logged, persisted or
 * placed in a URL the server receives. The page is exercised against a minimal
 * DOM shim; the repository ships no DOM test dependency.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------- DOM shim

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.style = {};
    this.className = '';
    this.parentNode = null;
    this._text = '';
  }
  get classList() {
    const self = this;
    const list = () => String(self.className || '').split(/\s+/).filter(Boolean);
    return {
      add: (name) => { if (!list().includes(name)) self.className = list().concat(name).join(' '); },
      remove: (name) => { self.className = list().filter((x) => x !== name).join(' '); },
      contains: (name) => list().includes(name),
      toggle: (name, force) => {
        const on = force === undefined ? !list().includes(name) : Boolean(force);
        if (on) self.classList.add(name);
        else self.classList.remove(name);
        return on;
      }
    };
  }
  get childNodes() { return this.children; }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); }
  dispatch(type, event) {
    const payload = Object.assign({ type, preventDefault() { payload.defaultPrevented = true; }, target: this }, event || {});
    (this.listeners[type] || []).forEach((handler) => handler(payload));
    return payload;
  }
  click() { return this.dispatch('click'); }
  focus() { globalThis.document.activeElement = this; }
  querySelectorAll() { return []; }
}

globalThis.Node = FakeNode;
const appHost = new FakeNode('div');
globalThis.document = {
  activeElement: null,
  body: new FakeNode('body'),
  getElementById: (id) => (id === 'app' ? appHost : null),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = text; return node; },
  createElementNS: (_ns, tag) => new FakeNode(tag),
  importNode: (node) => node
};
globalThis.DOMParser = class {
  parseFromString() { return { documentElement: new FakeNode('svg') }; }
};
const visited = [];
globalThis.location = { pathname: '/reset', search: '', hash: '', assign: (target) => visited.push(target) };

require(path.join(__dirname, '..', 'src', 'ui', 'dom.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'auth-screen.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'recovery-token.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'teacher-recovery.js'));

const CM = globalThis.CM;
const findAll = (node, predicate, out) => {
  const found = out || [];
  if (!node || !node.children) return found;
  node.children.forEach((child) => {
    if (predicate(child)) found.push(child);
    findAll(child, predicate, found);
  });
  return found;
};
const buttons = (label) => findAll(appHost, (node) => node.tagName === 'BUTTON' && node.textContent.trim() === label);
const field = (placeholder) =>
  findAll(appHost, (node) => node.tagName === 'INPUT' && node.getAttribute('placeholder') === placeholder)[0];
const form = () => findAll(appHost, (node) => node.tagName === 'FORM')[0];

function fakeClient(handlers) {
  const calls = [];
  return {
    calls,
    post: async (p, body) => {
      calls.push([p, body]);
      if (handlers && handlers.post) return handlers.post(p, body);
      throw new Error('unexpected POST ' + p);
    }
  };
}

/** Renders the page for one token against a fresh fake API client. */
function open(token, handlers) {
  appHost.textContent = '';
  visited.length = 0;
  const client = fakeClient(handlers);
  CM.api = { createClient: () => client };
  CM.teacherRecovery.render(token);
  return client;
}

async function submit() {
  await form().listeners.submit[0]({ preventDefault() {} });
}

// ------------------------------------------------------------------- routing

/** A window whose fragment the capture function must strip. */
function fakeWindow(pathname, hash, search) {
  const replaced = [];
  const win = {
    location: { pathname, search: search || '', hash: hash || '' },
    history: {
      state: { marker: 1 },
      replaceState(state, title, url) {
        replaced.push(url);
        win.history.state = state;
        win.location.hash = '';
      }
    }
  };
  return { win, replaced };
}

test('only the /reset route opens the recovery page', () => {
  const at = (pathname, hash, search) => CM.recoveryToken.capture(fakeWindow(pathname, hash, search).win);
  assert.equal(at('/'), null);
  assert.equal(at('/index.html'), null);
  assert.equal(at('/c/some-teacher'), null);
  assert.equal(at('/reset'), '', 'the route without a token still belongs to this page');
  assert.equal(at('/reset/'), '');
  assert.equal(at('/reset', '#token=abc123'), 'abc123');
  assert.equal(at('/reset', '#token=' + encodeURIComponent('a-b_c')), 'a-b_c');
});

test('a token in the query string is no longer accepted', () => {
  const at = (hash, search) => CM.recoveryToken.capture(fakeWindow('/reset', hash, search).win);
  assert.equal(at('', '?token=abc123'), '', 'a query token is ignored');
  assert.equal(at('#token=fragment-one', '?token=query-one'), 'fragment-one', 'only the fragment is read');
});

test('the fragment is removed with replaceState before the page renders', () => {
  const { win, replaced } = fakeWindow('/reset', '#token=secret-token', '?lang=fa');
  const token = CM.recoveryToken.capture(win);
  assert.equal(token, 'secret-token');
  assert.deepEqual(replaced, ['/reset?lang=fa'], 'the address bar keeps the path and unrelated parameters');
  assert.equal(win.location.hash, '', 'the fragment is gone');
  assert.equal(win.history.state.marker, 1, 'the history entry keeps its state');
  assert.equal(replaced[0].includes('secret-token'), false, 'the token is not written back to a URL');
});

test('capturing the token makes no network request and logs nothing', () => {
  const { win } = fakeWindow('/reset', '#token=net-token');
  let requests = 0;
  win.fetch = () => { requests += 1; };
  win.XMLHttpRequest = function () { requests += 1; };
  win.navigator = { sendBeacon: () => { requests += 1; } };
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => logged.push(args);
  try {
    assert.equal(CM.recoveryToken.capture(win), 'net-token');
  } finally {
    console.log = originalLog;
  }
  assert.equal(requests, 0, 'the URL is cleaned without contacting anything');
  assert.deepEqual(logged, [], 'the token is never logged');
});

// -------------------------------------------------------------- invalid state

test('a link without a token shows the invalid state and sends nothing', () => {
  const client = open('');
  assert.equal(client.calls.length, 0);
  assert.match(appHost.textContent, /پیوند بازیابی معتبر نیست/);
  const back = buttons('بازگشت به صفحه ورود')[0];
  assert.ok(back, 'there is a way back to sign-in');
  back.click();
  assert.deepEqual(visited, ['/'], 'the back button opens the sign-in page');
});

// --------------------------------------------------------------- local checks

test('a short password is refused before any request', async () => {
  const token = 'recovery-token-value';
  const client = open(token);
  field('کد بازیابی').value = token;
  field('حداقل ۸ نویسه').value = 'short12';
  field('تکرار گذرواژه جدید').value = 'short12';
  await submit();
  assert.equal(client.calls.length, 0, 'nothing was sent');
  assert.match(appHost.textContent, /گذرواژه جدید باید حداقل ۸ نویسه باشد/);
});

test('a mismatched confirmation is refused before any request', async () => {
  const token = 'recovery-token-value';
  const client = open(token);
  field('کد بازیابی').value = token;
  field('حداقل ۸ نویسه').value = 'GoodPass123';
  field('تکرار گذرواژه جدید').value = 'OtherPass123';
  await submit();
  assert.equal(client.calls.length, 0, 'nothing was sent');
  assert.match(appHost.textContent, /یکسان نیست/);
});

test('an empty code is refused before any request', async () => {
  const token = 'recovery-token-value';
  const client = open(token);
  field('کد بازیابی').value = '   ';
  field('حداقل ۸ نویسه').value = 'GoodPass123';
  field('تکرار گذرواژه جدید').value = 'GoodPass123';
  await submit();
  assert.equal(client.calls.length, 0, 'nothing was sent');
  assert.match(appHost.textContent, /کد بازیابی را وارد کنید/);
});

// ----------------------------------------------------------------- happy path

test('the form posts the code and the new password to the public reset route', async () => {
  const token = 'one-time-recovery-token';
  const client = open(token, { post: async () => ({ ok: true }) });
  const codeInput = field('کد بازیابی');
  codeInput.value = token;
  field('حداقل ۸ نویسه').value = 'NewPassword123';
  field('تکرار گذرواژه جدید').value = 'NewPassword123';
  await submit();

  assert.deepEqual(client.calls, [['/auth/teacher/recovery/reset', { token: token, newPassword: 'NewPassword123' }]]);
  assert.equal(client.calls[0][0].includes('token'), false, 'the request URL never carries the token');
  assert.equal(client.calls[0][0].includes('?'), false, 'the reset request has no query string at all');
  assert.match(appHost.textContent, /گذرواژه تغییر کرد/, 'the success screen replaces the form');
  assert.equal(appHost.textContent.includes(token), false, 'the token is not re-rendered after the reset');
  assert.equal(codeInput.value, '', 'the code input is wiped once the token is spent');
  assert.equal(CM.recoveryToken.token(), '', 'the in-memory token is dropped once it is spent');
  assert.equal(form(), undefined, 'the form is gone');

  const login = buttons('ورود به پنل')[0];
  assert.ok(login, 'the success screen offers the way to sign in');
  login.click();
  assert.deepEqual(visited, ['/'], 'the login button opens the sign-in page');
});

test('a rejected token shows the server message and keeps the form for a retry', async () => {
  const token = 'expired-recovery-token';
  open(token, {
    post: async () => {
      throw Object.assign(new Error('این پیوند بازیابی معتبر نیست یا منقضی شده است.'), {
        status: 400,
        code: 'RECOVERY_INVALID'
      });
    }
  });
  field('کد بازیابی').value = token;
  field('حداقل ۸ نویسه').value = 'NewPassword123';
  field('تکرار گذرواژه جدید').value = 'NewPassword123';
  await submit();

  assert.match(appHost.textContent, /این پیوند بازیابی معتبر نیست یا منقضی شده است\./);
  assert.equal(appHost.textContent.includes('گذرواژه تغییر کرد'), false);
  assert.ok(form(), 'the teacher can correct the code and try again');
});

// ------------------------------------------------------------- static wiring

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const indexHtml = read('index.html');
const appSource = read('src/ui/app.js');
// The teacher-management screens live in their own module after Phase 4;
// the admin-flow assertions read both files so they follow the code.
const adminSource = read('src/ui/super-admin.js') + '\n' + read('src/ui/super-admin-teachers.js');

test('the page is loaded before the app boots', () => {
  const script = indexHtml.indexOf('/src/ui/teacher-recovery.js');
  const app = indexHtml.indexOf('/src/ui/app.js');
  const screen = indexHtml.indexOf('/src/ui/auth-screen.js');
  assert.ok(script > 0, 'index.html loads the recovery page');
  assert.ok(screen < script, 'it loads after the sign-in building blocks it reuses');
  assert.ok(script < app, 'it loads before the bootstrap');
});

test('the capture script loads first, before any other resource and before the app', () => {
  const capture = indexHtml.indexOf('/src/ui/recovery-token.js');
  const stylesheet = indexHtml.indexOf('rel="stylesheet"');
  const app = indexHtml.indexOf('/src/ui/app.js');
  assert.ok(capture > 0, 'index.html loads the capture script');
  assert.ok(capture < stylesheet, 'it runs before the page loads its stylesheet');
  assert.ok(capture < app, 'it runs before the bootstrap');
  assert.match(
    read('src/ui/recovery-token.js'),
    /captured = capture\(root\);/,
    'it captures at load, not on a later event'
  );
});

test('the anonymous page is routed before the signed-in workspace boots', () => {
  const check = appSource.indexOf('CM.recoveryToken');
  const start = appSource.indexOf('CM.server.start(');
  assert.ok(check > 0, 'app.js recognises the recovery route');
  assert.ok(check < start, 'the recovery page is decided before the server workspace starts');
  assert.match(appSource, /recovery\.isResetRoute\(\)/);
  assert.match(appSource, /CM\.teacherRecovery\.render\(recovery\.token\(\)\)/);
});

test('the admin-generated link carries the token in the fragment', () => {
  assert.match(adminSource, /'\/reset#token=' \+ encodeURIComponent\(code\)/);
  assert.equal(adminSource.includes('/reset?token='), false, 'the token is never placed in a query string');
});

test('the recovery page is served with Referrer-Policy: no-referrer', () => {
  assert.match(read('tools/dev-server.mjs'), /'Referrer-Policy': 'no-referrer'/, 'the preview server');
  assert.match(read('deploy/nginx.conf'), /add_header Referrer-Policy "no-referrer" always;/, 'the shipped nginx');
  assert.match(read('backend/src/common/static-frontend.ts'), /'Referrer-Policy': 'no-referrer'/, 'the built-in static server');
});

test('the recovery page and its capture script emit no telemetry and persist nothing', () => {
  for (const rel of ['src/ui/recovery-token.js', 'src/ui/teacher-recovery.js']) {
    const source = read(rel);
    assert.equal(/console\./.test(source), false, rel + ' must not log');
    assert.equal(/document\.referrer/.test(source), false, rel + ' must not read the referrer');
    assert.equal(/sendBeacon|XMLHttpRequest|navigator\./.test(source), false, rel + ' must not report anything');
    assert.equal(/localStorage|sessionStorage|document\.cookie/.test(source), false, rel + ' must not persist the token');
    assert.equal(/fetch\(/.test(source), false, rel + ' must not start its own request');
  }
});

test('the early capture script is published separately and keeps its place in <head>', () => {
  const build = read('tools/build-frontend.mjs');
  assert.match(build, /data-early-recovery/, 'the build recognises the early script');
  assert.match(build, /earlyAssets/, 'it emits the early script as its own asset');
  assert.match(build, /'<script src="\/assets\/' \+ asset\.name \+ '"><\/script>'/, 'the built page keeps the early tag');
});

test('the admin flow asks for the scoped confirmation and sends it with the request', () => {
  assert.match(adminSource, /withReauth\(env, 'teacher\.recovery'/);
  assert.match(
    adminSource,
    /env\.client\.post\('\/admin\/teachers\/' \+ row\.id \+ '\/recovery', \{\}, \{ headers: \{ 'x-admin-reauth': token \} \}\)/
  );
});

test('the one-time token is wiped when its dialog closes', () => {
  assert.match(adminSource, /onClose: \(\) => \{[\s\S]*codeField\.value = ''[\s\S]*linkField\.value = ''/);
  assert.doesNotMatch(adminSource, /state\(\)\.(?:recovery|recoveryToken|teacherToken)/, 'the token is never kept in page state');
});

test('the recovery page builds no markup from strings', () => {
  const source = read('src/ui/teacher-recovery.js');
  assert.doesNotMatch(source, /innerHTML/);
  assert.doesNotMatch(source, /insertAdjacentHTML/);
  assert.doesNotMatch(source, /'on[a-z]+':/);
});
