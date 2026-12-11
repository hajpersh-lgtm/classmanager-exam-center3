'use strict';
/*
 * Super admin — teacher directory, profile, restricted edit and history.
 *
 * These tests pin the parts a UI change could silently break: the request the
 * directory sends (search, filter, sort, paging), the rendering of real counts
 * and rows, the loading/empty/error/retry states, the profile's real numbers
 * and history, and the pure payload builder that keeps the edit restricted to
 * the server's allowlist.
 *
 * The module is exercised against the same minimal DOM shim the account
 * security tests use; the repository ships no DOM test dependency.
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
  // Form controls reflect their value as a property in a real browser; the
  // shim keeps that contract so the module can read `input.value` normally.
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'SELECT') {
      const selected = this.children.find((child) => child.tagName === 'OPTION' && child.selected === true);
      if (selected) return selected.value;
    }
    return this.attributes.value != null ? this.attributes.value : '';
  }
  set value(next) { this._value = String(next); }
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
require(path.join(root, 'src', 'ui', 'super-admin-teachers.js'));

const CM = globalThis.CM;
const TEACHERS = CM.superAdminTeachers;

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
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeClient(responses) {
  const calls = [];
  return {
    calls,
    get: async (requestPath) => {
      calls.push(requestPath);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    post: async (requestPath, body, options) => {
      calls.push(['POST', requestPath, body, options]);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    patch: async (requestPath, body, options) => {
      calls.push(['PATCH', requestPath, body, options]);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    del: async (requestPath, options, body) => {
      calls.push(['DELETE', requestPath, options, body]);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    download: async (requestPath) => {
      calls.push(['DOWNLOAD', requestPath]);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    }
  };
}

const directoryPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  counts: { all: items.length, pending: 0, active: items.length, rejected: 0, suspended: 0, deleted: 0 }
}, extra || {});

const teacherRow = (overrides) => Object.assign({
  id: 't1',
  name: 'مریم کاظمی',
  email: 'maryam@example.com',
  username: 'maryam.k',
  schoolName: 'دبیرستان نمونه',
  status: 'active',
  rejectionReason: '',
  createdAt: '2026-01-02T08:00:00.000Z',
  approvedAt: '2026-01-03T08:00:00.000Z',
  lastLoginAt: null,
  workspace: { id: 'w1', name: 'فضای مریم', slug: 'maryam', status: 'active' },
  counts: { classes: 2, students: 31 }
}, overrides || {});

const detail = (overrides) => Object.assign({
  id: 't1',
  name: 'مریم کاظمی',
  email: 'maryam@example.com',
  status: 'active',
  rejectionReason: '',
  createdAt: '2026-01-02T08:00:00.000Z',
  approvedAt: '2026-01-03T08:00:00.000Z',
  lastLoginAt: '2026-02-01T09:00:00.000Z',
  deletedAt: null,
  profile: {
    firstName: 'مریم',
    lastName: 'کاظمی',
    displayName: 'خانم کاظمی',
    username: 'maryam.k',
    schoolName: 'دبیرستان نمونه',
    province: 'تهران',
    city: 'تهران',
    jobTitle: 'دبیر ریاضی',
    grade: 'ششم',
    teachingGrades: ['ششم'],
    teachingSubjects: ['ریاضی'],
    nationalCodeMasked: '***1234',
    completedAt: '2026-01-02T09:00:00.000Z'
  },
  workspace: { id: 'w1', name: 'فضای مریم', slug: 'maryam', status: 'active' },
  counts: {
    classes: 2,
    students: 31,
    questions: 120,
    sharedQuestions: 14,
    exams: 9,
    publishedExams: 7,
    games: 3,
    publishedGames: 1,
    sharedExams: 2
  },
  security: { activeSessions: 2, lastLoginAt: '2026-02-01T09:00:00.000Z', mustChangePassword: false, pendingRecovery: false }
}, overrides || {});

const historyPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 10,
  totalPages: 1
}, extra || {});

const historyEvent = (overrides) => Object.assign({
  id: 'h1',
  action: 'admin.teacher.approved',
  label: 'تأیید حساب معلم',
  category: 'lifecycle',
  actor: { id: 'a1', name: 'مدیر کل' },
  metadata: {},
  createdAt: '2026-01-03T08:00:00.000Z'
}, overrides || {});

function renderDirectory(responses) {
  const host = new FakeNode('div');
  const client = makeClient(responses);
  const state = {};
  const done = TEACHERS.render(host, { client, state });
  return { host, client, state, done };
}

// ------------------------------------------------------------- the request

test('the directory asks for one server page with the default sort', async () => {
  const { client, done } = renderDirectory([directoryPage([teacherRow()])]);
  await done;
  assert.deepEqual(client.calls, ['/admin/teachers?sort=createdAt&order=desc&page=1&pageSize=20']);
});

test('search, status filter and sort are sent to the server, not applied locally', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([teacherRow()]),
    directoryPage([teacherRow()]),
    directoryPage([teacherRow()])
  ]);
  await done;

  const search = findAll(host, (child) => child.tagName === 'INPUT')[0];
  search.value = 'کاظمی';
  search.dispatch('change');
  await settle();
  assert.ok(client.calls[1].includes('q=' + encodeURIComponent('کاظمی')), client.calls[1]);

  const selects = findAll(host, (child) => child.tagName === 'SELECT');
  const status = selects[0];
  status.value = 'suspended';
  status.dispatch('change');
  await settle();
  assert.ok(client.calls[2].includes('status=suspended'), client.calls[2]);
  assert.ok(client.calls[2].includes('q=' + encodeURIComponent('کاظمی')), 'the search text is kept');
});

test('the CSV export reuses the current filters', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([teacherRow()]),
    { blob: {}, filename: 'teachers.csv' }
  ]);
  await done;
  const selects = findAll(host, (child) => child.tagName === 'SELECT');
  selects[0].value = 'pending';
  selects[0].dispatch('change');
  await settle();
  // A second list call happens after the filter change.
  const exportButton = buttons(host).find((button) => button.textContent.includes('خروجی CSV'));
  assert.ok(exportButton, 'the export control exists');
  // The download path is built from the live control values.
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'super-admin-teachers.js'), 'utf8');
  assert.match(source, /params\.set\('status', filter\.value\)/);
  assert.match(source, /params\.set\('q', search\.value\.trim\(\)\)/);
  assert.ok(client.calls.length >= 2);
});

// ------------------------------------------------------------- the display

test('rows show the teacher, status, school and real class/student counts', async () => {
  const { host, done } = renderDirectory([
    directoryPage([teacherRow(), teacherRow({ id: 't2', name: 'علی رضایی', status: 'pending', lastLoginAt: null })], {
      total: 2,
      counts: { all: 2, pending: 1, active: 1, rejected: 0, suspended: 0, deleted: 0 }
    })
  ]);
  await done;
  const text = host.textContent;
  assert.ok(text.includes('مریم کاظمی'));
  assert.ok(text.includes('maryam@example.com'));
  assert.ok(text.includes('@maryam.k'), 'the username is shown');
  assert.ok(text.includes('دبیرستان نمونه'));
  assert.ok(text.includes('فعال'));
  assert.ok(text.includes('در انتظار تأیید'));
  assert.ok(text.includes('۲'), 'counts are rendered in Persian digits');
  const chips = byClass(host, 'chip-btn');
  assert.ok(chips.length >= 6, 'a chip exists for every status plus "all"');
  assert.ok(chips[0].textContent.includes('همه'));
});

test('status counts come from the server summary, never from the page slice', async () => {
  const { host, done } = renderDirectory([
    directoryPage([teacherRow()], {
      total: 40,
      totalPages: 2,
      counts: { all: 40, pending: 6, active: 30, rejected: 2, suspended: 1, deleted: 1 }
    })
  ]);
  await done;
  const chips = byClass(host, 'chip-btn').map((chip) => chip.textContent);
  assert.ok(chips.some((label) => label.includes('در انتظار تأیید') && label.includes('۶')), chips.join(' | '));
  assert.ok(chips.some((label) => label.includes('فعال') && label.includes('۳۰')), chips.join(' | '));
});

test('an empty directory shows an empty state instead of an empty table', async () => {
  const { host, done } = renderDirectory([directoryPage([], { total: 0 })]);
  await done;
  assert.equal(byClass(host, 'empty-state').length, 1);
  assert.equal(findAll(host, (child) => child.tagName === 'TABLE').length, 0);
});

test('a failed request shows the message and a retry that asks again', async () => {
  const { host, client, done } = renderDirectory([
    new Error('نشست شما منقضی شده است. دوباره وارد شوید.'),
    directoryPage([teacherRow()])
  ]);
  await done;
  const alert = byClass(host, 'notice-error')[0];
  assert.ok(alert, 'the failure is announced');
  assert.equal(alert.getAttribute('role'), 'alert');
  const retry = buttons(host).find((button) => button.textContent.includes('تلاش دوباره'));
  assert.ok(retry, 'a retry control is offered');
  retry.click();
  await settle();
  await settle();
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1], client.calls[0], 'the retry asks for the same page');
  assert.ok(host.textContent.includes('مریم کاظمی'), 'the retried load draws the rows');
});

test('pagination asks the server for the next page', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([teacherRow()], { total: 40, totalPages: 2 }),
    directoryPage([teacherRow({ id: 't2' })], { total: 40, totalPages: 2, page: 2 })
  ]);
  await done;
  const pager = byClass(host, 'pager')[0];
  assert.ok(pager, 'a multi-page directory shows the pager');
  buttons(pager)[1].click();
  await settle();
  assert.ok(client.calls[1].includes('page=2'), client.calls[1]);
});

// ---------------------------------------------------------------- profile

test('opening a teacher loads the profile and its history from real endpoints', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([teacherRow()]),
    detail(),
    historyPage([historyEvent(), historyEvent({ id: 'h2', action: 'admin.teacher.profile_updated', label: 'ویرایش اطلاعات پروفایل', category: 'profile', metadata: { fields: ['schoolName'] } })])
  ]);
  await done;
  const profileButton = buttons(host).find((button) => button.textContent.includes('پروفایل'));
  assert.ok(profileButton, 'each row offers the profile action');
  profileButton.click();
  await settle();
  await settle();
  await settle();

  assert.equal(client.calls[1], '/admin/teachers/t1');
  assert.equal(client.calls[2], '/admin/teachers/t1/history?page=1&pageSize=10');

  const text = host.textContent;
  assert.ok(text.includes('دبیرستان نمونه'));
  assert.ok(text.includes('دبیر ریاضی'));
  assert.ok(text.includes('***1234'), 'the masked national code is shown');
  assert.ok(text.includes('۱۲۰'), 'the question count is the server number');
  assert.ok(text.includes('۳۱'), 'the student count is the server number');
  assert.ok(text.includes('نشست‌های فعال'));
  assert.ok(text.includes('تأیید حساب معلم'), 'the history rows are labelled');
  assert.ok(text.includes('ویرایش اطلاعات پروفایل'));
  assert.ok(text.includes('تغییرات پروفایل'), 'the category badge is shown');
});

test('the history category filter and pager hit the history endpoint', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([teacherRow()]),
    detail(),
    historyPage([historyEvent()], { total: 25, totalPages: 3 }),
    historyPage([historyEvent({ id: 'h9', category: 'security', label: 'صدور کد بازیابی گذرواژه' })], { total: 4 })
  ]);
  await done;
  buttons(host).find((button) => button.textContent.includes('پروفایل')).click();
  await settle();
  await settle();
  await settle();

  const selects = findAll(host, (child) => child.tagName === 'SELECT');
  const category = selects[selects.length - 1];
  category.value = 'security';
  category.dispatch('change');
  await settle();
  assert.ok(client.calls[3].includes('category=security'), client.calls[3]);
  assert.ok(host.textContent.includes('صدور کد بازیابی گذرواژه'));
});

test('returning to the directory re-requests the list', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([teacherRow()]),
    detail(),
    historyPage([historyEvent()]),
    directoryPage([teacherRow()])
  ]);
  await done;
  buttons(host).find((button) => button.textContent.includes('پروفایل')).click();
  await settle();
  await settle();
  await settle();
  const back = buttons(host).find((button) => button.textContent.includes('بازگشت به فهرست'));
  assert.ok(back, 'the profile offers a way back');
  back.click();
  await settle();
  assert.equal(client.calls[3], client.calls[0]);
});

test('a failed profile load shows the error and a retry', async () => {
  const { host, done } = renderDirectory([
    directoryPage([teacherRow()]),
    new Error('حساب معلم پیدا نشد.'),
    detail(),
    historyPage([historyEvent()])
  ]);
  await done;
  buttons(host).find((button) => button.textContent.includes('پروفایل')).click();
  await settle();
  await settle();
  assert.ok(host.textContent.includes('حساب معلم پیدا نشد.'));
  const retry = buttons(host).find((button) => button.textContent.includes('تلاش دوباره'));
  assert.ok(retry);
  retry.click();
  await settle();
  await settle();
  await settle();
  assert.ok(host.textContent.includes('دبیرستان نمونه'), 'the retried load draws the profile');
});

// -------------------------------------------------------- restricted edit

test('the edit payload only carries changed allowlisted fields', () => {
  const built = TEACHERS.buildProfilePatch(detail(), {
    name: 'مریم کاظمی',
    email: 'maryam@example.com',
    displayName: 'خانم کاظمی',
    schoolName: 'دبیرستان تازه',
    province: 'تهران',
    city: 'کرج',
    jobTitle: 'دبیر ریاضی',
    isPlatformAdmin: true,
    status: 'active',
    password: 'NeverAllowed'
  });
  assert.deepEqual(built.errors, []);
  assert.deepEqual(built.payload, { schoolName: 'دبیرستان تازه', city: 'کرج' });
  assert.equal('isPlatformAdmin' in built.payload, false);
  assert.equal('status' in built.payload, false);
  assert.equal('password' in built.payload, false);
});

test('the edit payload rejects an invalid email, a short name and a no-op', () => {
  const badEmail = TEACHERS.buildProfilePatch(detail(), { email: 'not-an-email' });
  assert.ok(badEmail.errors.some((message) => message.includes('ایمیل')));
  assert.deepEqual(badEmail.payload, {});

  const shortName = TEACHERS.buildProfilePatch(detail(), { name: 'م' });
  assert.ok(shortName.errors.some((message) => message.includes('نام معلم')));

  const noop = TEACHERS.buildProfilePatch(detail(), { name: 'مریم کاظمی', schoolName: 'دبیرستان نمونه' });
  assert.ok(noop.errors.some((message) => message.includes('تغییری')));
});

test('history tones distinguish lifecycle, profile and security events', () => {
  assert.equal(TEACHERS.historyTone({ action: 'admin.teacher.approved', category: 'lifecycle' }), 'green');
  assert.equal(TEACHERS.historyTone({ action: 'admin.teacher.rejected', category: 'lifecycle' }), 'red');
  assert.equal(TEACHERS.historyTone({ action: 'admin.teacher.profile_updated', category: 'profile' }), 'orange');
  assert.equal(TEACHERS.historyTone({ action: 'admin.teacher.recovery.issued', category: 'security' }), 'orange');
});

// ---------------------------------------------------------- safety guards

test('the module builds nodes with text, never with innerHTML', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'super-admin-teachers.js'), 'utf8');
  assert.equal(source.includes('innerHTML'), false);
  assert.equal(source.includes('outerHTML'), false);
  assert.equal(source.includes('insertAdjacentHTML'), false);
});

test('a secret in the response is never drawn', async () => {
  const leaked = detail();
  leaked.passwordHash = 'NeverStoreMe2026';
  leaked.profile.nationalCodeEnc = 'ENC-SECRET-VALUE';
  leaked.recoveryToken = 'recovery-secret-token';
  const { host, done } = renderDirectory([directoryPage([teacherRow()]), leaked, historyPage([])]);
  await done;
  buttons(host).find((button) => button.textContent.includes('پروفایل')).click();
  await settle();
  await settle();
  await settle();
  const text = host.textContent;
  ['NeverStoreMe2026', 'ENC-SECRET-VALUE', 'recovery-secret-token'].forEach((secret) => {
    assert.equal(text.includes(secret), false, `the profile must not display ${secret.slice(0, 6)}…`);
  });
});

test('the module ships before the super-admin screen that uses it', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const moduleAt = html.indexOf('/src/ui/super-admin-teachers.js');
  assert.ok(moduleAt > 0, 'the module is loaded by the page');
  assert.ok(moduleAt < html.indexOf('/src/ui/super-admin.js'), 'it loads before the admin screen');
});

test('the profile layout cannot widen the page on a phone', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');
  const grid = css.match(/\.teacher-detail-grid \{[^}]*\}/);
  assert.ok(grid, '.teacher-detail-grid rule exists');
  assert.match(grid[0], /auto-fit/, 'the cards reflow instead of forcing a width');
  assert.match(css, /\.kv dd \{ overflow-wrap: anywhere; \}/, 'long values wrap');
  assert.match(css, /\.admin-history-meta > span \{ overflow-wrap: anywhere; \}/, 'history meta wraps');
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.teacher-detail-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});
