'use strict';
/*
 * Regression guard for the redesigned sign-in screen.
 *
 * The screen is presentation only: server.js owns every request, payload and
 * the enterSession hand-off. These tests pin the two things a redesign can
 * silently break — the accessibility contract of the building blocks, and the
 * sign-in requests themselves (endpoints, payload keys, digit normalisation) —
 * so a styling change can never alter what the API receives.
 *
 * auth-screen.js is exercised against a minimal DOM shim instead of a browser:
 * the repository ships no DOM test dependency, and the modules only touch the
 * document inside their factory functions.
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
globalThis.document = {
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = text; return node; },
  // icon() builds its glyphs through SVG factories and a parser; the shape is
  // irrelevant to these assertions, so it gets empty stand-ins.
  createElementNS: (_ns, tag) => new FakeNode(tag),
  importNode: (node) => node
};
globalThis.DOMParser = class {
  parseFromString() { return { documentElement: new FakeNode('svg') }; }
};

require(path.join(__dirname, '..', 'src', 'ui', 'dom.js'));
require(path.join(__dirname, '..', 'src', 'ui', 'auth-screen.js'));

const CM = globalThis.CM;
const A = CM.authScreen;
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
const input = () => CM.dom.input({ type: 'password', name: 'pw' });

// ------------------------------------------------------- building blocks

test('a field is a label that names its control and shows its hint', () => {
  const control = input();
  const field = A.field('گذرواژه', control, { hint: 'حداقل ۸ نویسه' });
  assert.equal(field.tagName, 'LABEL');
  assert.ok(field.classList.contains('auth-field'));
  // The control must be inside the label, so it has an implicit accessible name.
  assert.ok(findAll(field, (child) => child === control).length === 1, 'control is inside the label');
  assert.equal(byClass(field, 'auth-field-label')[0].textContent, 'گذرواژه');
  assert.equal(byClass(field, 'auth-field-hint')[0].textContent, 'حداقل ۸ نویسه');
});

test('the password reveal toggles the input type and reports its state', () => {
  const control = input();
  const wrap = A.passwordReveal(control);
  const button = byClass(wrap, 'auth-pw-btn')[0];
  assert.equal(control.type, 'password');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('aria-label'), 'نمایش رمز عبور');

  button.click();
  assert.equal(control.type, 'text', 'first click reveals the password');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.getAttribute('aria-label'), 'مخفی‌کردن رمز عبور');

  button.click();
  assert.equal(control.type, 'password', 'second click hides it again');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

test('the reveal button never submits the form it sits in', () => {
  const control = input();
  const wrap = A.passwordReveal(control);
  const event = byClass(wrap, 'auth-pw-btn')[0].dispatch('click');
  assert.equal(event.defaultPrevented, true);
});

test('the error slot stays hidden until it carries the server message', () => {
  const slot = A.errorSlot();
  assert.equal(slot.getAttribute('role'), 'alert');
  assert.equal(slot.getAttribute('aria-live'), null, 'role=alert is already assertive');
  assert.equal(slot.classList.contains('is-visible'), false);

  slot.show('کد ملی یا رمز عبور نادرست است.');
  assert.equal(slot.classList.contains('is-visible'), true);
  assert.match(slot.textContent, /کد ملی یا رمز عبور نادرست است\./);

  slot.clear();
  assert.equal(slot.classList.contains('is-visible'), false);
  assert.equal(slot.textContent, '');
});

test('the segmented switch is a group of pressed toggles, not a tablist', () => {
  const seen = [];
  const items = [{ id: 'teacher-login', label: 'معلم' }, { id: 'student-login', label: 'دانش‌آموز' }];
  const group = A.segmented(items, 'teacher-login', (id) => seen.push(id), 'auth-role-switch', 'نقش کاربر');
  assert.equal(group.getAttribute('role'), 'group');
  assert.equal(group.getAttribute('aria-label'), 'نقش کاربر', 'a group without a name says nothing in a screen reader');
  const buttons = byClass(group, 'auth-seg-btn');
  assert.equal(buttons.length, 2);
  buttons.forEach((button) => {
    assert.equal(button.getAttribute('role'), null, 'no tab role without a tabpanel or arrow keys');
    assert.equal(button.type === undefined ? 'button' : button.getAttribute('type'), 'button');
  });
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(buttons[1].getAttribute('aria-pressed'), 'false');

  buttons[0].click();
  assert.deepEqual(seen, [], 'the active item does not re-render the screen');
  buttons[1].click();
  assert.deepEqual(seen, ['student-login'], 'an inactive item reports the new mode');
});

test('the shell keeps the brand panel beside the form panel', () => {
  const content = CM.dom.h('div', { text: 'form' });
  const shell = A.shell({ content });
  assert.ok(byClass(shell, 'auth-brand-panel').length === 1);
  assert.ok(byClass(shell, 'auth-form-panel').length === 1);
  assert.ok(findAll(shell, (child) => child === content).length === 1);
});

test('the connection check is announced instead of showing a blank page', () => {
  const boot = A.boot('در حال اتصال…');
  assert.equal(boot.getAttribute('role'), 'status');
  assert.match(boot.textContent, /در حال اتصال…/);
});

test('the submit button is the form primary and carries the busy spinner class', () => {
  const button = A.submitButton('ورود معلم');
  assert.equal(button.getAttribute('type'), 'submit');
  assert.ok(button.classList.contains('btn-primary'));
  assert.ok(button.classList.contains('auth-submit'));
});

// ------------------------------------------- sign-in request contract

const root = path.join(__dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'src', 'ui', 'server.js'), 'utf8');
const authSource = fs.readFileSync(path.join(root, 'src', 'ui', 'auth-screen.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('teacher sign-in and registration keep their endpoint and payload', () => {
  assert.match(serverSource, /state\.client\.post\('\/auth\/teacher\/login', \{ email: emailValue, password: passwordValue \}\)/);
  assert.match(
    serverSource,
    /state\.client\.post\('\/auth\/teacher\/register', \{\s*name: name\.value\.trim\(\),\s*email: emailValue,\s*password: passwordValue,\s*workspaceName: workspaceName\.value\.trim\(\) \|\| name\.value\.trim\(\)\s*\}\)/
  );
});

test('student sign-in keeps its endpoint, payload and national-code normalisation', () => {
  assert.match(serverSource, /state\.client\.post\('\/auth\/student\/login', \{ nationalCode: code, password: password\.value \}\)/);
  // Persian (۰-۹) and Arabic (٠-٩) digits become ASCII before the request.
  assert.match(serverSource, /replace\(\/\[۰-۹\]\/g/);
  assert.match(serverSource, /replace\(\/\[٠-٩\]\/g/);
  assert.match(serverSource, /code\.length !== 10/);
});

test('every sign-in path hands the session to the server, never to a local flag', () => {
  const entries = serverSource.match(/enterSession\(await state\.client\.get\('\/auth\/me'\)\)/g) || [];
  assert.ok(entries.length >= 2, 'teacher and student sign-in both read /auth/me');
  assert.doesNotMatch(serverSource, /localStorage\.setItem\('cmec_(at|rt|csrf)'/);
});

test('both sign-in switches are named groups', () => {
  // The role switch and the login/register switch are two mutually exclusive
  // choices each; a screen reader must hear what they choose between.
  assert.match(serverSource, /'auth-role-switch',\s*'نقش کاربر'/);
  assert.match(serverSource, /'auth-seg',\s*'ورود یا ثبت‌نام'/);
});

test('the sign-in module builds no markup from strings and sets no inline handlers', () => {
  assert.doesNotMatch(authSource, /innerHTML/);
  assert.doesNotMatch(authSource, /insertAdjacentHTML/);
  // h() turns an on* key into addEventListener, so no attribute can appear in
  // markup that a strict Content-Security-Policy would refuse.
  assert.doesNotMatch(authSource, /'on[a-z]+':/);
});

test('the sign-in module loads before the screen that uses it', () => {
  const scripts = [...indexHtml.matchAll(/<script src="([^"]+)"><\/script>/g)].map((match) => match[1]);
  assert.ok(scripts.indexOf('src/ui/auth-screen.js') !== -1, 'auth-screen.js is loaded');
  assert.ok(
    scripts.indexOf('src/ui/auth-screen.js') < scripts.indexOf('src/ui/server.js'),
    'auth-screen.js loads before server.js'
  );
  scripts.forEach((source) => {
    assert.ok(fs.existsSync(path.join(root, source)), 'every module listed in index.html exists: ' + source);
  });
});
