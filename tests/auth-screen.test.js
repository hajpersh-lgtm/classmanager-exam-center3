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
// The element server.js renders into; the flow tests below replace its content.
const appHost = new FakeNode('div');
globalThis.document = {
  activeElement: null,
  body: new FakeNode('body'),
  getElementById: (id) => (id === 'app' ? appHost : null),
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

test('the access-request switch is a sentence with a real button in it', () => {
  const seen = [];
  const line = A.switchLink(
    'برای دریافت دسترسی معلم،',
    'درخواست خود را ثبت کنید',
    () => seen.push('register'),
    'پس از تأیید مدیر سامانه، حساب شما فعال می‌شود.'
  );
  assert.ok(line.classList.contains('auth-switch'));
  assert.match(line.textContent, /برای دریافت دسترسی معلم،/);
  assert.match(line.textContent, /پس از تأیید مدیر سامانه، حساب شما فعال می‌شود\./);
  const button = findAll(line, (node) => node.tagName === 'BUTTON')[0];
  assert.equal(button.getAttribute('type'), 'button', 'the switch must never submit the form');
  assert.equal(button.textContent.trim(), 'درخواست خود را ثبت کنید');
  button.click();
  assert.deepEqual(seen, ['register']);
});

test('the introduction column changes its drawing and copy with the role', () => {
  const teacher = A.shell({ role: 'teacher', content: CM.dom.h('div') });
  const student = A.shell({ role: 'student', content: CM.dom.h('div') });

  const teacherPanel = byClass(teacher, 'auth-brand-panel')[0];
  const studentPanel = byClass(student, 'auth-brand-panel')[0];
  assert.ok(teacherPanel.classList.contains('is-teacher'));
  assert.ok(studentPanel.classList.contains('is-student'));
  assert.ok(byClass(teacher, 'auth-stage')[0].classList.contains('is-teacher'));

  // One drawing, two readings: the teacher sheet builds the exam and shows the
  // class result, the student sheet answers one question against the clock.
  const teacherIllus = byClass(teacherPanel, 'auth-illus')[0];
  const studentIllus = byClass(studentPanel, 'auth-illus')[0];
  assert.ok(teacherIllus.classList.contains('is-teacher'));
  assert.ok(studentIllus.classList.contains('is-student'));
  assert.ok(byClass(teacherIllus, 'auth-illus-bars').length === 1, 'teacher sees the class result');
  assert.ok(byClass(studentIllus, 'auth-illus-time').length === 1, 'student sees the remaining time');
  assert.ok(byClass(studentIllus, 'auth-illus-opt').length === 3, 'student sees the answer options');
  assert.ok(byClass(teacherIllus, 'auth-illus-row').length === 3, 'teacher sees the answer key rows');

  assert.match(teacherPanel.textContent, /آزمون بسازید/);
  assert.match(studentPanel.textContent, /وارد آزمون شوید/);
  assert.match(teacherPanel.textContent, /پنل معلم/);
  assert.match(studentPanel.textContent, /پنل دانش‌آموز/);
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

test('the role switch is a named group and the access request is a sentence', () => {
  // Two mutually exclusive roles: a screen reader must hear what they choose
  // between. The teacher access request is not a second tab strip any more — it
  // is one sentence with a real button, so it needs no group name.
  assert.match(serverSource, /'auth-role-switch',\s*'نقش کاربر'/);
  assert.match(serverSource, /A\.switchLink\(\s*'برای دریافت دسترسی معلم،',\s*'درخواست خود را ثبت کنید'/);
  // The old "don't have a teacher account? sign up" line must not come back:
  // the only entry is the access request the platform admin still approves.
  assert.doesNotMatch(serverSource, /حساب معلم ندارید/);
});

test('the sign-in module builds no markup from strings and sets no inline handlers', () => {
  assert.doesNotMatch(authSource, /innerHTML/);
  assert.doesNotMatch(authSource, /insertAdjacentHTML/);
  // h() turns an on* key into addEventListener, so no attribute can appear in
  // markup that a strict Content-Security-Policy would refuse.
  assert.doesNotMatch(authSource, /'on[a-z]+':/);
});

// ------------------------------------- registration and sign-in flow
/*
 * server.js owns every request, so it is loaded here as well and driven against
 * a fake API client. The contract these tests pin is which request is made and
 * which screen follows it: a public teacher registration creates a `pending`
 * account and issues no session, so reading /auth/me after it would answer 401
 * and turn a successful sign-up into "you must be signed in".
 */
require(path.join(__dirname, '..', 'src', 'ui', 'server.js'));

let api = null;

function fakeClient(handlers) {
  const calls = [];
  return {
    calls,
    on() {},
    setCsrf() {},
    health: async () => true,
    get: async (path) => {
      calls.push(['GET', path]);
      const handler = handlers.get && handlers.get(path);
      if (handler) return handler();
      throw Object.assign(new Error('برای انجام این عملیات باید وارد شوید.'), { status: 401, code: 'UNAUTHORIZED' });
    },
    post: async (path, body) => {
      calls.push(['POST', path, body]);
      const handler = handlers.post && handlers.post(path);
      if (handler) return handler(body);
      throw new Error('unexpected POST ' + path);
    }
  };
}

/** Boots the server-mode screen against a fresh fake API client. */
async function openSignIn(handlers) {
  appHost.textContent = '';
  api = fakeClient(handlers || {});
  CM.api = { createClient: () => api };
  await CM.server.start({});
  return api;
}

const buttons = (label) => findAll(appHost, (node) => node.tagName === 'BUTTON' && node.textContent.trim() === label);
const field = (placeholder) => findAll(appHost, (node) => node.tagName === 'INPUT' && node.getAttribute('placeholder') === placeholder)[0];
const currentForm = () => findAll(appHost, (node) => node.tagName === 'FORM')[0];
const requestLog = () => api.calls.map((call) => call[0] + ' ' + call[1]);

/** Submits the rendered form through its own submit handler and waits for it. */
async function submitForm() {
  await currentForm().listeners.submit[0]({ preventDefault() {} });
}

test('the pending screen confirms the request, names the address and offers one way back', () => {
  const seen = [];
  const screen = A.pending({ email: 'teacher@example.com', onBack: () => seen.push('back') });
  const card = byClass(screen, 'auth-pending')[0];
  assert.ok(card, 'the confirmation card is rendered');
  assert.equal(card.getAttribute('role'), 'status', 'the confirmation is announced');
  assert.match(
    screen.textContent,
    /درخواست ثبت‌نام شما با موفقیت دریافت شد و در انتظار تأیید مدیر است\./
  );
  assert.match(
    screen.textContent,
    /در صورت طولانی شدن زمان تأیید، برای پیگیری درخواست خود از طریق تلگرام با پشتیبانی Xdars در ارتباط باشید\./
  );
  assert.match(screen.textContent, /teacher@example\.com/, 'the registered address is shown');
  assert.match(screen.textContent, /نیازی به ثبت‌نام دوباره نیست/);

  // The support id and the direct link are real, clickable links.
  const links = findAll(screen, (node) => node.tagName === 'A');
  assert.ok(links.length >= 2, 'the support id and link are rendered as links');
  assert.ok(links.every((link) => link.getAttribute('href') === 'https://t.me/xdars_ir'));
  assert.ok(links.some((link) => link.textContent.trim() === '@xdars_ir'));
  assert.ok(links.every((link) => link.getAttribute('target') === '_blank'));
  assert.ok(links.every((link) => /noopener/.test(link.getAttribute('rel') || '')));

  const back = byClass(screen, 'auth-actions')[0].children[0];
  assert.equal(back.textContent.trim(), 'بازگشت به صفحه ورود');
  back.click();
  assert.deepEqual(seen, ['back']);
});

test('a pending registration never reads a session and lands on the approval screen', async () => {
  const client = await openSignIn({
    post: (path) =>
      path === '/auth/teacher/register'
        ? () => ({
            pending: true,
            message: 'درخواست ساخت حساب شما ثبت شد. پس از تأیید مدیر کل سامانه می‌توانید وارد شوید.',
            user: { id: 'u1', email: 'teacher@example.com', status: 'pending' },
            workspace: { id: 'w1', name: 'آموزشگاه', slug: 'school' }
          })
        : undefined
  });

  buttons('درخواست خود را ثبت کنید')[0].click();
  field('نام و نام خانوادگی').value = 'معلم نمونه';
  field('you@example.com').value = 'teacher@example.com';
  field('حداقل ۸ نویسه').value = 'Secret12345';
  field('نام آموزشگاه یا فضای کاری').value = 'آموزشگاه';
  await submitForm();

  assert.deepEqual(
    requestLog(),
    ['GET /auth/me', 'POST /auth/teacher/register'],
    'the only /auth/me is the boot check; registration itself reads no session'
  );
  assert.equal(client.calls[1][2].email, 'teacher@example.com');
  assert.match(appHost.textContent, /در انتظار تأیید/);
  assert.match(appHost.textContent, /teacher@example\.com/);
  assert.equal(findAll(appHost, (node) => node.tagName === 'FORM').length, 0, 'there is no form to submit again');

  buttons('بازگشت به صفحه ورود')[0].click();
  assert.equal(api.calls.length, 2, 'the way back makes no request');
  assert.equal(buttons('ورود معلم').length, 1, 'the sign-in form is back');
});

test('teacher sign-in still reads the session after a successful login', async () => {
  const client = await openSignIn({
    post: (path) => (path === '/auth/teacher/login' ? () => ({ user: { id: 'u1' }, workspace: { id: 'w1' } }) : undefined)
  });

  field('you@example.com').value = 'teacher@example.com';
  field('حداقل ۸ نویسه').value = 'Secret12345';
  await submitForm();

  assert.deepEqual(requestLog(), ['GET /auth/me', 'POST /auth/teacher/login', 'GET /auth/me']);
  assert.equal(client.calls[1][2].email, 'teacher@example.com');
});

test('a teacher account that waits for approval is named as pending, not as a bad password', async () => {
  const client = await openSignIn({
    post: (path) =>
      path === '/auth/teacher/login'
        ? () => {
            throw Object.assign(new Error('حساب شما در انتظار تأیید مدیر است.'), { status: 403, code: 'FORBIDDEN' });
          }
        : undefined
  });

  field('you@example.com').value = 'teacher@example.com';
  field('حداقل ۸ نویسه').value = 'Secret12345';
  await submitForm();

  const error = byClass(appHost, 'auth-error')[0];
  assert.equal(error.classList.contains('is-visible'), true, 'the refusal is shown, not swallowed');
  assert.match(error.textContent, /در انتظار تأیید مدیر/);
  assert.match(byClass(error, 'auth-error-note')[0].textContent, /وضعیت حساب شما «در انتظار تأیید» است/);
  assert.equal(field('you@example.com').getAttribute('aria-invalid'), 'true');
  assert.deepEqual(requestLog(), ['GET /auth/me', 'POST /auth/teacher/login'], 'a refused sign-in reads no session');
  void client;
});

test('student sign-in keeps its endpoint, its normalised code and its session read', async () => {
  const client = await openSignIn({
    post: (path) => (path === '/auth/student/login' ? () => ({ student: { id: 's1' } }) : undefined)
  });

  assert.ok(byClass(appHost, 'auth-brand-panel')[0].classList.contains('is-teacher'), 'teacher is the default panel');
  buttons('دانش‌آموز')[0].click();
  assert.ok(byClass(appHost, 'auth-brand-panel')[0].classList.contains('is-student'), 'the panel follows the role');
  assert.match(byClass(appHost, 'auth-brand-panel')[0].textContent, /وارد آزمون شوید/);
  field('کد ملی ۱۰ رقمی').value = '۰۰۱۲۳۴۵۶۷۸';
  field('رمز عبور').value = 'Secret12345';
  await submitForm();

  assert.deepEqual(requestLog(), ['GET /auth/me', 'POST /auth/student/login', 'GET /auth/me']);
  assert.equal(client.calls[1][2].nationalCode, '0012345678', 'Persian digits reach the API as ASCII');
});

test('the sign-in module loads before the screen that uses it', () => {
  // index.html lists root-absolute paths (`/src/…`) so a nested route such as
  // /c/<slug> still resolves every module; compare them without the leading slash.
  const scripts = [...indexHtml.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)].map((match) => match[1].replace(/^\//, ''));
  assert.ok(scripts.indexOf('src/ui/auth-screen.js') !== -1, 'auth-screen.js is loaded');
  assert.ok(
    scripts.indexOf('src/ui/auth-screen.js') < scripts.indexOf('src/ui/server.js'),
    'auth-screen.js loads before server.js'
  );
  scripts.forEach((source) => {
    assert.ok(fs.existsSync(path.join(root, source)), 'every module listed in index.html exists: ' + source);
  });
});
