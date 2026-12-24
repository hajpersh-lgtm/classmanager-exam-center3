'use strict';
/*
 * Account security — the personal authentication history (teacher + student).
 *
 * The page is presentation only: the API owns the rows and the session owns the
 * identity. These tests pin the three things a UI change could silently break —
 * the request (session-scoped, paged, never carrying an account id), the display
 * (every event type labelled, failure reasons readable, no sensitive field ever
 * drawn) and the states (empty, error + retry, pagination).
 *
 * The module is exercised against a minimal DOM shim, the same approach the
 * sign-in screen tests use: the repository ships no DOM test dependency.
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
  importNode: (node) => node,
  addEventListener() {},
  removeEventListener() {}
};
globalThis.DOMParser = class {
  parseFromString() { return { documentElement: new FakeNode('svg') }; }
};

const root = path.join(__dirname, '..');
// jalali.js captures CM.util when it loads, so util must come first.
require(path.join(root, 'src', 'core', 'util.js'));
require(path.join(root, 'src', 'core', 'jalali.js'));
require(path.join(root, 'src', 'ui', 'dom.js'));
require(path.join(root, 'src', 'ui', 'account-security.js'));

const CM = globalThis.CM;
const SECURITY = CM.accountSecurity;

const findAll = (node, predicate, out) => {
  const found = out || [];
  if (!node || !node.children) return found;
  node.children.forEach((child) => {
    if (predicate(child)) found.push(child);
    findAll(child, predicate, found);
  });
  return found;
};
const byClass = (node, name) => findAll(node, (child) => child.classList.contains(name));
const buttons = (node) => findAll(node, (child) => child.tagName === 'BUTTON');

function renderInto(responses, scope) {
  const host = new FakeNode('div');
  const calls = [];
  const client = {
    get: async (requestPath) => {
      calls.push(requestPath);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    }
  };
  const done = SECURITY.render({ host, client, scope: scope || 'teacher' });
  return { host, calls, done };
}

const page = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 10,
  totalPages: 1
}, extra || {});

const sample = (overrides) => Object.assign({
  id: 'evt-1',
  eventType: 'login.success',
  outcome: 'success',
  reason: '',
  ip: '203.0.113.7',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  createdAt: '2026-12-11T09:30:00.000Z'
}, overrides || {});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// ------------------------------------------------------------- the request

test('the history is read from the session-scoped endpoint, never with an account id', async () => {
  const { calls, done } = renderInto([page([sample()])]);
  await done;
  assert.equal(calls.length, 1);
  assert.equal(calls[0], '/auth/events?page=1&pageSize=10');
  assert.doesNotMatch(calls[0], /userId|studentId|account/i, 'the identity always comes from the session');
});

test('both the teacher and the student scope request the same personal endpoint', async () => {
  for (const scope of ['teacher', 'student']) {
    const { calls, done } = renderInto([page([sample()])], scope);
    await done;
    assert.equal(calls[0], '/auth/events?page=1&pageSize=10');
  }
});

// ------------------------------------------------------------- the display

test('every recorded event type is labelled in Persian with its own tone', async () => {
  const rows = [
    sample({ id: 'a', eventType: 'login.success', outcome: 'success' }),
    sample({ id: 'b', eventType: 'login.failed', outcome: 'failure', reason: 'invalid_credentials' }),
    sample({ id: 'c', eventType: 'logout', outcome: 'success' }),
    sample({ id: 'd', eventType: 'session.expired', outcome: 'failure', reason: 'refresh_expired' }),
    sample({ id: 'e', eventType: 'session.revoked', outcome: 'success', reason: 'password.changed' })
  ];
  const { host, done } = renderInto([page(rows)]);
  await done;

  const text = host.textContent;
  ['ورود موفق', 'ورود ناموفق', 'خروج', 'انقضای نشست', 'ابطال نشست'].forEach((label) => {
    assert.ok(text.includes(label), `the timeline labels a ${label} event`);
  });
  const dots = byClass(host, 'security-dot');
  assert.equal(dots.length, 5);
  assert.ok(dots[0].classList.contains('tone-green'), 'a successful sign-in is green');
  assert.ok(dots[1].classList.contains('tone-red'), 'a failed attempt is red');
  assert.ok(dots[2].classList.contains('tone-gray'), 'a sign-out is neutral');
  assert.ok(dots[3].classList.contains('tone-orange'), 'an expired session is orange');
  assert.ok(dots[4].classList.contains('tone-red'), 'a revoked session is red');
});

test('a refused attempt shows its outcome and a readable reason, not the raw code', async () => {
  const { host, done } = renderInto([page([sample({ eventType: 'login.failed', outcome: 'failure', reason: 'invalid_credentials' })])]);
  await done;
  const text = host.textContent;
  assert.ok(text.includes('ناموفق'), 'the failure outcome is displayed');
  assert.ok(text.includes('علت: اطلاعات ورود نادرست'), 'the internal code is translated');
  assert.equal(text.includes('invalid_credentials'), false, 'the raw internal code is not shown');
});

test('time, address and device are displayed, with the technical values in LTR', async () => {
  const { host, done } = renderInto([page([sample()])]);
  await done;
  const text = host.textContent;
  assert.ok(/\d/.test(text), 'the event time is displayed');
  assert.ok(text.includes('203.0.113.7'), 'the address is displayed');
  assert.ok(text.includes('Chrome · Windows'), 'the device is described in readable terms');
  const ltr = findAll(host, (child) => child.getAttribute('dir') === 'ltr');
  assert.equal(ltr.length, 1);
  assert.equal(ltr[0].textContent, '203.0.113.7');
});

test('an unknown user agent falls back to a short snippet instead of disappearing', async () => {
  const { host, done } = renderInto([page([sample({ userAgent: 'SomeBot/1.0 (custom client)' })])]);
  await done;
  assert.ok(host.textContent.includes('SomeBot/1.0'), 'the agent is still shown');
});

test('a row is a keyboard-reachable button that names the details action', async () => {
  const { host, done } = renderInto([page([sample()])]);
  await done;
  const rows = byClass(host, 'security-event-btn');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tagName, 'BUTTON');
  assert.equal(rows[0].getAttribute('type'), 'button');
  assert.ok(byClass(rows[0], 'sr-only').some((node) => node.textContent.includes('نمایش جزئیات')));
});

// -------------------------------------------------------------- the states

test('pagination follows the server page contract and asks for the next page', async () => {
  const first = page(Array.from({ length: 10 }, (_, index) => sample({ id: 'p1-' + index })), { total: 25, totalPages: 3 });
  const second = page(Array.from({ length: 10 }, (_, index) => sample({ id: 'p2-' + index })), { total: 25, totalPages: 3, page: 2 });
  const { host, calls, done } = renderInto([first, second]);
  await done;

  const pager = byClass(host, 'pager')[0];
  assert.ok(pager, 'a multi-page history shows the pager');
  assert.ok(pager.textContent.includes('صفحه ۱ از ۳'), 'the pager reports the real page count');
  assert.ok(host.textContent.includes('۲۵ رویداد'), 'the badge shows the server total');

  const next = buttons(pager)[1];
  next.click();
  await settle();
  assert.equal(calls[1], '/auth/events?page=2&pageSize=10');
});

test('an empty history shows an empty state, not an empty list', async () => {
  const { host, done } = renderInto([page([], { total: 0 })]);
  await done;
  assert.equal(byClass(host, 'security-timeline').length, 0);
  assert.equal(byClass(host, 'empty-state').length, 1);
  assert.ok(host.textContent.includes('هنوز رویدادی برای این حساب ثبت نشده است.'));
  assert.equal(byClass(host, 'pager').length, 0, 'one empty page needs no pager');
});

test('a failed request shows the message and a retry that asks again', async () => {
  const { host, calls, done } = renderInto([new Error('نشست شما منقضی شده است. دوباره وارد شوید.'), page([sample()])]);
  await done;
  const alert = byClass(host, 'notice-error')[0];
  assert.ok(alert, 'the failure is announced');
  assert.equal(alert.getAttribute('role'), 'alert');
  assert.ok(alert.textContent.includes('نشست شما منقضی شده است.'));
  assert.equal(byClass(host, 'security-timeline').length, 0, 'a failed load draws no rows');

  const retry = buttons(host).find((button) => button.textContent.includes('تلاش دوباره'));
  assert.ok(retry, 'a retry control is offered');
  retry.click();
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1], calls[0], 'the retry asks for the same page');
  assert.equal(byClass(host, 'security-timeline').length, 1, 'the retried load draws the list');
});

test('a page that no longer exists is clamped instead of showing an empty screen', async () => {
  // Page 1 says there are three pages; by the time page 2 is requested the
  // history has shrunk to one page (retention pruned older rows), so the
  // requested page no longer exists and the view must fall back to page 1.
  const first = page([sample()], { total: 25, totalPages: 3 });
  const gone = page([], { total: 5, totalPages: 1, page: 2 });
  const { host, calls, done } = renderInto([first, gone, page([sample()], { total: 5 })]);
  await done;
  buttons(byClass(host, 'pager')[0])[1].click();
  await settle();
  await settle();
  await settle();
  assert.deepEqual(calls, [
    '/auth/events?page=1&pageSize=10',
    '/auth/events?page=2&pageSize=10',
    '/auth/events?page=1&pageSize=10'
  ]);
  assert.equal(byClass(host, 'security-timeline').length, 1, 'the clamped page draws its rows');
});

// ------------------------------------------------------------- the privacy

test('no sensitive field from a response is ever drawn', async () => {
  const leaked = sample({
    password: 'NeverStoreMe2026',
    token: 'eyJhbGciOiJIUzI1NiJ9.secret',
    nationalCode: '0012345678',
    recoveryCode: 'recovery-code-value',
    metadata: { password: 'NeverStoreMe2026' }
  });
  const { host, done } = renderInto([page([leaked])]);
  await done;
  const text = host.textContent;
  ['NeverStoreMe2026', 'eyJhbGciOiJIUzI1NiJ9', '0012345678', 'recovery-code-value'].forEach((secret) => {
    assert.equal(text.includes(secret), false, `the page must not display ${secret.slice(0, 4)}…`);
  });
});

test('the module builds nodes with text, never with innerHTML', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'account-security.js'), 'utf8');
  assert.equal(source.includes('innerHTML'), false);
  assert.equal(source.includes('outerHTML'), false);
  assert.equal(source.includes('insertAdjacentHTML'), false);
});

// ------------------------------------------------------ navigation wiring

test('the teacher workspace offers the page and renders it from the shared module', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'server-teacher.js'), 'utf8');
  assert.match(source, /\['security', 'امنیت حساب', 'shield'\]/, 'the sidebar lists the security page');
  assert.match(
    source,
    /CM\.accountSecurity\.render\(\{ host: body, client: client\(\), scope: 'teacher' \}\)/,
    'the workspace renders the shared module'
  );
  assert.match(
    source,
    /body\.appendChild\(accountSecurityCard\(\)\)/,
    'the security page also offers the account password card'
  );
});

test('the student portal offers the page as a tab and renders it from the shared module', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'server.js'), 'utf8');
  assert.match(source, /renderStudent\('security'\)/, 'the student portal has a security tab');
  assert.match(source, /text: 'امنیت حساب'/, 'the tab is labelled in Persian');
  assert.match(
    source,
    /CM\.accountSecurity\.render\(\{ host: pane, client: state\.client, scope: 'student' \}\)/,
    'the student portal renders the shared module'
  );
});

test('the page module is part of the shipped bundle, before the screens that use it', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const moduleAt = html.indexOf('/src/ui/account-security.js');
  assert.ok(moduleAt > 0, 'the module is loaded by the page');
  assert.ok(moduleAt < html.indexOf('/src/ui/server-teacher.js'), 'it loads before the teacher workspace');
  assert.ok(moduleAt < html.indexOf('/src/ui/server.js'), 'it loads before the server screens');
});

// -------------------------------------------------------- responsive guard

test('a long address or device name wraps inside the row instead of widening the page', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');
  const button = css.match(/\.security-event-btn \{[^}]*\}/);
  assert.ok(button, '.security-event-btn rule exists');
  assert.match(button[0], /width: 100%/, 'the row fills its column instead of forcing a width');
  const body = css.match(/\.security-body \{[^}]*\}/);
  assert.ok(body, '.security-body rule exists');
  assert.match(body[0], /min-width: 0/, 'the flex child may shrink below its content width');
  assert.match(css, /\.security-meta > span \{ overflow-wrap: anywhere; \}/, 'long meta values wrap');
  assert.match(css, /\.security-meta \{[^}]*flex-wrap: wrap/, 'meta chips wrap instead of overflowing');
});
