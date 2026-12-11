'use strict';
/*
 * Super admin — student directory, profile and class directory.
 *
 * These tests pin the parts a UI change could silently break: the query the
 * directory sends (search, filters, sort, paging), the rendering of the real
 * counts and rows, the loading/empty/error/retry states, the profile's identity
 * reveal, relationships, educational numbers and history, the class directory,
 * and the pure payload builders that keep an action restricted to the server's
 * allowlist.
 *
 * The modules run against the same minimal DOM shim the teacher tests use; the
 * repository ships no DOM test dependency.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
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
require(path.join(root, 'src', 'core', 'util.js'));
require(path.join(root, 'src', 'core', 'jalali.js'));
require(path.join(root, 'src', 'ui', 'dom.js'));
require(path.join(root, 'src', 'ui', 'super-admin-students.js'));
require(path.join(root, 'src', 'ui', 'super-admin-classes.js'));

const CM = globalThis.CM;
const STUDENTS = CM.superAdminStudents;
const CLASSES = CM.superAdminClasses;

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
  counts: { all: items.length, active: items.length, inactive: 0 }
}, extra || {});

const studentRow = (overrides) => Object.assign({
  id: 's1',
  fullName: 'سارا احمدی',
  status: 'active',
  nationalCodeMasked: '***1234',
  hasNationalCode: true,
  enrollmentCount: 2,
  teacherCount: 2,
  classCount: 2,
  workspaceCount: 2,
  grade: 'ششم',
  school: 'دبستان نمونه',
  teachers: ['معلم الف'],
  hasPhoto: true,
  photoUpdatedAt: '2026-02-02T08:00:00.000Z',
  profileCompleted: true,
  lastLoginAt: '2026-02-03T09:00:00.000Z',
  createdAt: '2026-01-01T08:00:00.000Z'
}, overrides || {});

const relationship = (overrides) => Object.assign({
  id: 'e1',
  workspace: { id: 'w1', name: 'فضای الف', slug: 'alpha', status: 'active' },
  teacher: { id: 't1', name: 'معلم الف' },
  class: { id: 'c1', name: 'کلاس الف', grade: 'ششم', status: 'active' },
  status: 'active',
  requestedAt: '2026-01-02T08:00:00.000Z',
  approvedAt: '2026-01-02T09:00:00.000Z',
  createdAt: '2026-01-02T08:00:00.000Z',
  decision: { by: 'مدیر کل', at: '2026-01-02T09:00:00.000Z', reason: '' },
  revocation: null,
  restoration: null
}, overrides || {});

const studentDetail = (overrides) => Object.assign({
  id: 's1',
  fullName: 'سارا احمدی',
  status: 'active',
  nationalCodeMasked: '***1234',
  hasNationalCode: true,
  createdAt: '2026-01-01T08:00:00.000Z',
  updatedAt: '2026-01-01T08:00:00.000Z',
  lastLoginAt: '2026-02-03T09:00:00.000Z',
  photo: { hasPhoto: true, updatedAt: '2026-02-02T08:00:00.000Z' },
  profileCompleted: true,
  security: { activeSessions: 2, hasCredential: true, mustChangePassword: false, suspendedAt: null, suspensionReason: '', suspendedBy: null },
  relationships: [relationship()],
  memberships: { current: [relationship()], historical: [] },
  educational: { examAssignments: 3, examAttempts: 4, examAnswers: 12, gameAssignments: 1, gameAttempts: 2 },
  suspicious: { duplicateNames: [], enrollmentIssues: [] }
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
  action: 'admin.student.relationship.approved',
  label: 'تأیید عضویت توسط مدیر کل',
  category: 'relationship',
  actor: { id: 'a1', name: 'مدیر کل' },
  metadata: {},
  createdAt: '2026-01-02T09:00:00.000Z'
}, overrides || {});

function renderDirectory(responses) {
  const host = new FakeNode('div');
  const client = makeClient(responses);
  const state = {};
  const done = STUDENTS.render(host, { client, state });
  return { host, client, state, done };
}

function profileEnv(client, state) {
  return {
    client,
    state: state || {},
    setView: (host, children) => {
      host.textContent = '';
      (Array.isArray(children) ? children : [children]).forEach((child) => child && host.appendChild(child));
    },
    pageHead: CM.dom.pageHead,
    errorBox: (message) => CM.dom.h('div', { class: 'notice notice-error', role: 'alert' }, CM.dom.h('span', { text: message })),
    infoBox: (message) => CM.dom.h('div', { class: 'notice notice-info' }, CM.dom.h('span', { text: message })),
    withBusy: (_button, fn) => async () => fn()
  };
}

// ------------------------------------------------------------- the request

test('the student directory asks for one server page with the default sort', async () => {
  const { client, done } = renderDirectory([directoryPage([studentRow()])]);
  await done;
  assert.deepEqual(client.calls, ['/admin/students?sort=createdAt&order=desc&page=1&pageSize=20']);
});

test('search, school, grade and status are sent to the server', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([studentRow()]),
    directoryPage([studentRow()]),
    directoryPage([studentRow()]),
    directoryPage([studentRow()])
  ]);
  await done;

  const inputs = findAll(host, (child) => child.tagName === 'INPUT');
  inputs[0].value = 'سارا';
  inputs[0].dispatch('change');
  await settle();
  assert.ok(client.calls[1].includes('q=' + encodeURIComponent('سارا')), client.calls[1]);

  inputs[1].value = 'نمونه';
  inputs[1].dispatch('change');
  await settle();
  assert.ok(client.calls[2].includes('school=' + encodeURIComponent('نمونه')), client.calls[2]);
  assert.ok(client.calls[2].includes('q=' + encodeURIComponent('سارا')), 'the search text is kept');

  const selects = findAll(host, (child) => child.tagName === 'SELECT');
  selects[0].value = 'ششم';
  selects[0].dispatch('change');
  await settle();
  assert.ok(client.calls[3].includes('grade=' + encodeURIComponent('ششم')), client.calls[3]);

  // Status chips are the filter control, not a local slice.
  const chip = byClass(host, 'chip-btn').find((node) => node.textContent.includes('غیرفعال'));
  assert.ok(chip, 'the inactive chip exists');
  chip.click();
  await settle();
  assert.ok(client.calls[4].includes('status=inactive'), client.calls[4]);
});

test('the directory params builder keeps every filter and pins the sort', () => {
  assert.deepEqual(SUPER_DIRECTORY_DEFAULTS(), {
    sort: 'createdAt',
    order: 'desc',
    page: '1',
    pageSize: '20'
  });
  const params = STUDENTS.buildDirectoryParams({
    search: ' کد ',
    status: 'active',
    grade: 'هفتم',
    school: ' مدرسه ',
    teacherId: 't1',
    classId: 'c1',
    sort: 'fullName:asc',
    page: 3,
    pageSize: 10
  });
  assert.deepEqual(params, {
    q: 'کد',
    status: 'active',
    grade: 'هفتم',
    school: 'مدرسه',
    teacherId: 't1',
    classId: 'c1',
    sort: 'fullName',
    order: 'asc',
    page: '3',
    pageSize: '10'
  });
});

function SUPER_DIRECTORY_DEFAULTS() {
  return STUDENTS.buildDirectoryParams({});
}

// ------------------------------------------------------------- the display

test('rows show the identity, status, grade/school, counts and photo', async () => {
  const { host, done } = renderDirectory([
    directoryPage([studentRow(), studentRow({ id: 's2', fullName: 'رضا کریمی', status: 'inactive', hasPhoto: false, profileCompleted: false })], {
      total: 2,
      counts: { all: 2, active: 1, inactive: 1 }
    })
  ]);
  await done;
  const text = host.textContent;
  assert.ok(text.includes('سارا احمدی'));
  assert.ok(text.includes('***1234'));
  assert.ok(text.includes('ششم'));
  assert.ok(text.includes('دبستان نمونه'));
  assert.ok(text.includes('فعال'));
  assert.ok(text.includes('غیرفعال'));
  assert.ok(text.includes('پروفایل ناقص'));
  assert.ok(text.includes('۲ / ۲'), 'teacher/class counts are rendered');
  assert.ok(text.includes('دارد'));
  assert.ok(text.includes('ندارد'));
});

test('status counts come from the server summary, never from the page slice', async () => {
  const { host, done } = renderDirectory([
    directoryPage([studentRow()], {
      total: 40,
      totalPages: 2,
      counts: { all: 40, active: 36, inactive: 4 }
    })
  ]);
  await done;
  const chips = byClass(host, 'chip-btn').map((chip) => chip.textContent);
  assert.ok(chips.some((label) => label.includes('فعال') && label.includes('۳۶')), chips.join(' | '));
  assert.ok(chips.some((label) => label.includes('غیرفعال') && label.includes('۴')), chips.join(' | '));
});

test('an empty directory shows an empty state instead of a table', async () => {
  const { host, done } = renderDirectory([directoryPage([], { total: 0 })]);
  await done;
  assert.equal(byClass(host, 'empty-state').length, 1);
  assert.equal(findAll(host, (child) => child.tagName === 'TABLE').length, 0);
});

test('a failed request shows the message and a retry that asks again', async () => {
  const { host, client, done } = renderDirectory([
    new Error('نشست شما منقضی شده است. دوباره وارد شوید.'),
    directoryPage([studentRow()])
  ]);
  await done;
  const alert = byClass(host, 'notice-error')[0];
  assert.ok(alert, 'the failure is announced');
  assert.equal(alert.getAttribute('role'), 'alert');
  const retry = buttons(host).find((button) => button.textContent.includes('تلاش دوباره'));
  assert.ok(retry);
  retry.click();
  await settle();
  await settle();
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1], client.calls[0]);
  assert.ok(host.textContent.includes('سارا احمدی'));
});

test('pagination asks the server for the next page', async () => {
  const { host, client, done } = renderDirectory([
    directoryPage([studentRow()], { total: 40, totalPages: 2 }),
    directoryPage([studentRow({ id: 's2' })], { total: 40, totalPages: 2, page: 2 })
  ]);
  await done;
  const pager = byClass(host, 'pager')[0];
  assert.ok(pager, 'a multi-page directory shows the pager');
  buttons(pager)[1].click();
  await settle();
  assert.ok(client.calls[1].includes('page=2'), client.calls[1]);
});

// ---------------------------------------------------------------- profile

test('the profile loads the student and history from real endpoints and reveals the masked code', async () => {
  const host = new FakeNode('div');
  const client = makeClient([studentDetail(), historyPage([historyEvent()])]);
  await STUDENTS.openProfile(profileEnv(client, {}), host, 's1');
  await settle();
  await settle();

  assert.equal(client.calls[0], '/admin/students/s1');
  assert.equal(client.calls[1], '/admin/students/s1/history?page=1&pageSize=10');
  const text = host.textContent;
  assert.ok(text.includes('سارا احمدی'));
  assert.ok(text.includes('••••••'), 'the national code starts hidden');
  assert.ok(!text.includes('***1234'), 'the masked value is not shown before the reveal');
  assert.ok(text.includes('۳'), 'the assignment count is the server number');
  assert.ok(text.includes('۱۲'), 'the answer count is the server number');
  assert.ok(text.includes('نشست‌های فعال'));
  assert.ok(text.includes('تأیید عضویت توسط مدیر کل'), 'history rows are labelled');

  const reveal = buttons(host).find((button) => button.textContent.includes('نمایش'));
  assert.ok(reveal, 'a reveal control exists');
  reveal.click();
  assert.ok(host.textContent.includes('***1234'), 'the reveal shows the masked code only');
  assert.ok(!host.textContent.includes('1234567890'), 'the full code is never in the payload');
});

test('relationship rows offer the action that matches their status', async () => {
  const host = new FakeNode('div');
  const client = makeClient([
    studentDetail({
      relationships: [
        relationship({ id: 'e1', status: 'pending', class: null }),
        relationship({ id: 'e2', status: 'active', workspace: { id: 'w2', name: 'فضای ب', slug: 'beta', status: 'active' } }),
        relationship({ id: 'e3', status: 'removed', workspace: { id: 'w3', name: 'فضای ج', slug: 'gamma', status: 'active' } })
      ],
      memberships: { current: [], historical: [] }
    }),
    historyPage([])
  ]);
  await STUDENTS.openProfile(profileEnv(client, {}), host, 's1');
  await settle();
  await settle();
  const labels = buttons(host).map((button) => button.textContent);
  assert.ok(labels.some((label) => label.includes('تأیید')));
  assert.ok(labels.some((label) => label.includes('رد')));
  assert.ok(labels.some((label) => label.includes('لغو عضویت')));
  assert.ok(labels.some((label) => label.includes('انتقال کلاس')));
  assert.ok(labels.some((label) => label.includes('بازگردانی')));
});

test('the history category filter hits the history endpoint', async () => {
  const host = new FakeNode('div');
  const client = makeClient([
    studentDetail(),
    historyPage([historyEvent()], { total: 25, totalPages: 3 }),
    historyPage([historyEvent({ id: 'h9', category: 'identity', label: 'اصلاح کد ملی دانش‌آموز' })], { total: 4 })
  ]);
  await STUDENTS.openProfile(profileEnv(client, {}), host, 's1');
  await settle();
  await settle();

  const selects = findAll(host, (child) => child.tagName === 'SELECT');
  const category = selects[selects.length - 1];
  category.value = 'identity';
  category.dispatch('change');
  await settle();
  assert.ok(client.calls[2].includes('category=identity'), client.calls[2]);
  assert.ok(host.textContent.includes('اصلاح کد ملی دانش‌آموز'));
});

// ----------------------------------------------------------- pure builders

test('a relationship action validates its mandatory fields before any request', () => {
  const reject = STUDENTS.buildRelationshipPayload('reject', { reason: ' ' });
  assert.equal(reject.ok, false);
  assert.ok(reject.errors.some((message) => message.includes('دلیل')));

  const revoke = STUDENTS.buildRelationshipPayload('revoke', { reason: 'پایان همکاری' });
  assert.deepEqual(revoke, { ok: true, body: { reason: 'پایان همکاری' }, errors: [] });

  const move = STUDENTS.buildRelationshipPayload('move', {});
  assert.equal(move.ok, false);
  assert.ok(move.errors.some((message) => message.includes('کلاس')));

  const approve = STUDENTS.buildRelationshipPayload('approve', { classId: 'c1' });
  assert.deepEqual(approve.body, { classId: 'c1' });
  const approveWithoutClass = STUDENTS.buildRelationshipPayload('approve', {});
  assert.deepEqual(approveWithoutClass.body, {});
});

test('the name patch only carries the allowlisted field', () => {
  const ok = STUDENTS.buildNamePatch(studentDetail(), 'سارا احمدی‌پور');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.payload, { fullName: 'سارا احمدی‌پور' });

  const noop = STUDENTS.buildNamePatch(studentDetail(), 'سارا احمدی');
  assert.ok(noop.errors.some((message) => message.includes('تغییری')));

  const short = STUDENTS.buildNamePatch(studentDetail(), 'س');
  assert.ok(short.errors.some((message) => message.includes('نام دانش‌آموز')));
  assert.deepEqual(short.payload, {});
});

test('reactivation requires a written reason and the suspension scope', () => {
  const missing = STUDENTS.buildReactivationRequest(studentDetail(), { reason: ' ' });
  assert.equal(missing.ok, false);
  assert.equal(missing.scope, 'student.suspend');
  assert.ok(missing.errors.some((message) => message.includes('دلیل')));
  assert.deepEqual(missing.body, {});

  const ok = STUDENTS.buildReactivationRequest(studentDetail(), { reason: '  رفع اشتباه اداری  ' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.scope, 'student.suspend');
  assert.equal(ok.path, '/admin/students/s1/reactivate');
  assert.deepEqual(ok.body, { reason: 'رفع اشتباه اداری' });
});

test('history tones distinguish account, relationship and security events', () => {
  assert.equal(STUDENTS.historyTone({ action: 'admin.student.reactivated', category: 'account' }), 'green');
  assert.equal(STUDENTS.historyTone({ action: 'admin.student.suspended', category: 'account' }), 'red');
  assert.equal(STUDENTS.historyTone({ action: 'admin.student.relationship.revoked', category: 'relationship' }), 'red');
  assert.equal(STUDENTS.historyTone({ action: 'admin.student.photo_viewed', category: 'security' }), 'orange');
  assert.equal(STUDENTS.historyTone({ action: 'unknown.action', category: 'security' }), 'orange');
  assert.equal(STUDENTS.statusMeta('inactive').label, 'غیرفعال');
  assert.equal(STUDENTS.relationshipMeta('pending').label, 'در انتظار تأیید');
});

// ------------------------------------------------------------ class module

const classPage = (items, extra) => Object.assign({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  counts: { all: items.length, active: items.length, archived: 0 }
}, extra || {});

const classRow = (overrides) => Object.assign({
  id: 'c1',
  name: 'کلاس الف',
  subject: 'ریاضی',
  grade: 'ششم',
  status: 'active',
  createdAt: '2026-01-01T08:00:00.000Z',
  workspace: { id: 'w1', name: 'فضای الف', slug: 'alpha', status: 'active' },
  teacher: { id: 't1', name: 'معلم الف' },
  counts: { active: 3, inactive: 1, pending: 2, total: 6 }
}, overrides || {});

test('the class directory asks for one server page and renders real counts', async () => {
  const host = new FakeNode('div');
  const client = makeClient([classPage([classRow()])]);
  await CLASSES.render(host, { client, state: {} });
  assert.equal(client.calls[0], '/admin/classes?sort=createdAt&order=desc&page=1&pageSize=20');
  const text = host.textContent;
  assert.ok(text.includes('کلاس الف'));
  assert.ok(text.includes('فضای الف'));
  assert.ok(text.includes('معلم الف'));
  assert.ok(text.includes('۳ فعال / ۶'));
  assert.ok(text.includes('۲'), 'the pending count is shown');
});

test('the class detail shows the roster, provenance and archive control', async () => {
  const host = new FakeNode('div');
  const detail = {
    id: 'c1',
    name: 'کلاس الف',
    subject: 'ریاضی',
    grade: 'ششم',
    status: 'active',
    createdAt: '2026-01-01T08:00:00.000Z',
    updatedAt: '2026-01-01T08:00:00.000Z',
    workspace: { id: 'w1', name: 'فضای الف', slug: 'alpha', status: 'active' },
    teacher: { id: 't1', name: 'معلم الف', email: 't@example.com' },
    counts: { active: 1, inactive: 0, pending: 0, historical: 1 },
    roster: [{
      enrollmentId: 'e1',
      student: { id: 's1', fullName: 'سارا احمدی', status: 'active', nationalCodeMasked: '***1234', lastLoginAt: null },
      status: 'active',
      requestedAt: null,
      approvedAt: '2026-01-02T09:00:00.000Z',
      createdAt: '2026-01-02T08:00:00.000Z',
      decision: { by: 'معلم الف', at: '2026-01-02T09:00:00.000Z', reason: '' },
      revocation: null,
      restoration: null
    }],
    history: [{
      enrollmentId: 'e2',
      student: { id: 's2', fullName: 'رضا کریمی', status: 'active', nationalCodeMasked: '***9999', lastLoginAt: null },
      status: 'removed',
      requestedAt: null,
      approvedAt: null,
      createdAt: '2026-01-03T08:00:00.000Z',
      decision: null,
      revocation: { by: 'مدیر کل', at: '2026-01-04T08:00:00.000Z', scope: 'admin', reason: 'پایان همکاری' },
      restoration: null
    }],
    issues: []
  };
  const client = makeClient([detail]);
  await CLASSES.openDetail(profileEnv(client, {}), host, 'c1');
  assert.equal(client.calls[0], '/admin/classes/c1');
  const text = host.textContent;
  assert.ok(text.includes('سارا احمدی'));
  assert.ok(text.includes('***1234'));
  assert.ok(text.includes('پایان همکاری'));
  assert.ok(text.includes('تاریخ ایجاد'));
  const labels = buttons(host).map((button) => button.textContent);
  assert.ok(labels.some((label) => label.includes('بایگانی کلاس')));
});

test('the class params builder keeps the filters', () => {
  const params = CLASSES.buildClassParams({ search: 'الف', status: 'active', grade: 'ششم', workspaceId: 'w1', teacherId: 't1', sort: 'name:asc' });
  assert.deepEqual(params, {
    q: 'الف',
    status: 'active',
    grade: 'ششم',
    workspaceId: 'w1',
    teacherId: 't1',
    sort: 'name',
    order: 'asc',
    page: '1',
    pageSize: '20'
  });
  assert.equal(CLASSES.statusMeta('archived').label, 'بایگانی‌شده');
  assert.equal(CLASSES.membershipMeta('pending').label, 'در انتظار تأیید');
});
