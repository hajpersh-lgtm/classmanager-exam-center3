'use strict';
/*
 * Boot sequence of the server-backed page (src/ui/server.js).
 *
 * The readiness probe and the session probe run together; a failed or stalled
 * probe must never leave the page on the connection screen forever, and the
 * offline screen must still be the answer when the API is unreachable and
 * nobody is signed in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shim = require('./support/content-admin-shim');
const { CM } = require('./support/harness');

const root = path.join(__dirname, '..');
require(path.join(root, 'src', 'ui', 'dom.js'));
require(path.join(root, 'src', 'ui', 'auth-screen.js'));
require(path.join(root, 'src', 'ui', 'server.js'));

const S = CM.server;
const rendered = [];
// The teacher shell is not under test here; enterSession's hand-off to it is.
CM.serverTeacher = { render: (view) => rendered.push(view) };
// The admin shell is outside this suite too; only the hand-off is asserted.
CM.superAdmin = {
  render: () => rendered.push('admin'),
  renderPasswordChange: () => rendered.push('admin-password')
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeClient(options) {
  const opts = options || {};
  const calls = [];
  return {
    calls,
    on() {},
    setCsrf() {},
    health() {
      calls.push('health');
      if (opts.health) return opts.health();
      return Promise.resolve(true);
    },
    get(path) {
      calls.push('get ' + path);
      if (path === '/auth/me') {
        if (opts.me) return opts.me();
        return Promise.reject(new Error('unauthorized'));
      }
      if (path === '/workspaces') return Promise.resolve([{ id: 'ws-1', name: 'Workspace One' }]);
      if (opts.otherGet) {
        const handled = opts.otherGet(path);
        if (handled !== undefined) return handled;
      }
      return Promise.resolve(null);
    }
  };
}

function installClient(client) {
  CM.api = { createClient: () => client };
}

function appHost() {
  return globalThis.document.getElementById('app');
}

function reset() {
  rendered.length = 0;
  S.state.session = null;
  S.state.health = null;
  S.state.mode = 'checking';
  appHost().textContent = '';
}

const teacherSession = () => ({
  kind: 'user',
  user: { id: 'u-1', name: 'Teacher One' },
  profile: { complete: true },
  csrfToken: 'csrf'
});

test('boot starts the health and session probes in parallel', async () => {
  reset();
  const health = deferred();
  const me = deferred();
  const client = fakeClient({ health: () => health.promise, me: () => me.promise });
  installClient(client);

  const boot = S.start({ timeoutMs: 1000 });
  // Give the synchronous part of start() a turn to issue both requests.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(client.calls, ['health', 'get /auth/me'], 'both probes start before either answers');

  health.resolve(true);
  me.reject(new Error('unauthorized'));
  await boot;
  assert.equal(S.state.mode, 'auth', 'an anonymous visitor with a healthy API sees the sign-in screen');
});

test('a failed health probe does not discard a valid session', async () => {
  reset();
  const client = fakeClient({
    health: () => Promise.reject(new Error('health unavailable')),
    me: () => Promise.resolve(teacherSession())
  });
  installClient(client);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.health, false, 'the failed probe is recorded');
  assert.equal(S.state.mode, 'teacher', 'the valid session still opens the workspace');
  assert.deepEqual(rendered, ['overview']);
  assert.equal(S.state.session.user.name, 'Teacher One');
});

test('an invalid session with a healthy API goes to the sign-in screen', async () => {
  reset();
  const client = fakeClient({
    health: () => Promise.resolve(true),
    me: () => Promise.reject(new Error('unauthorized'))
  });
  installClient(client);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.mode, 'auth');
  assert.equal(rendered.length, 0, 'no workspace is opened without a session');
  assert.match(appHost().textContent, /ورود|ایکس‌درس/);
});

test('offline and recovery semantics are unchanged when the API is unreachable', async () => {
  reset();
  const client = fakeClient({
    health: () => Promise.resolve(false),
    me: () => Promise.reject(new Error('network'))
  });
  installClient(client);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.mode, 'offline');
  assert.equal(S.state.session, null);
  assert.match(appHost().textContent, /سرور در دسترس نیست/);
  assert.equal(rendered.length, 0);
});

test('a stalled probe times out instead of hanging the boot forever', async () => {
  reset();
  const never = new Promise(() => {});
  const client = fakeClient({ health: () => never, me: () => never });
  installClient(client);

  const started = Date.now();
  await S.start({ timeoutMs: 40 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `boot settled after ${elapsed}ms instead of hanging`);
  assert.equal(S.state.mode, 'offline', 'two unanswered probes fall back to the offline screen');
  assert.match(appHost().textContent, /سرور در دسترس نیست/);
});

test('a stalled health probe still lets a valid session through', async () => {
  reset();
  const never = new Promise(() => {});
  const client = fakeClient({
    health: () => never,
    me: () => Promise.resolve(teacherSession())
  });
  installClient(client);

  await S.start({ timeoutMs: 40 });
  assert.equal(S.state.mode, 'teacher');
  assert.deepEqual(rendered, ['overview']);
});

test('a stalled session probe with a healthy API falls back to sign-in', async () => {
  reset();
  const never = new Promise(() => {});
  const client = fakeClient({
    health: () => Promise.resolve(true),
    me: () => never
  });
  installClient(client);

  await S.start({ timeoutMs: 40 });
  assert.equal(S.state.mode, 'auth');
  assert.equal(S.state.session, null);
});

test('a valid session opens the teacher panel before a pending health probe answers', async () => {
  reset();
  const health = deferred();
  const client = fakeClient({
    health: () => health.promise,
    me: () => Promise.resolve(teacherSession())
  });
  installClient(client);

  const boot = S.start({ timeoutMs: 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(S.state.mode, 'teacher', 'the panel opens while health is still pending');
  assert.deepEqual(rendered, ['overview']);
  assert.equal(S.state.health, null, 'health has not answered yet');
  assert.ok(client.calls.includes('health'), 'the health probe was started in parallel');
  assert.ok(client.calls.includes('get /auth/me'), 'the session probe was started in parallel');

  health.resolve(true);
  await boot;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(S.state.health, true, 'the background health result is recorded');
});

test('a teacher session carrying workspaces opens the panel without GET /workspaces', async () => {
  reset();
  const client = fakeClient({
    me: () => Promise.resolve({ ...teacherSession(), workspaces: [{ id: 'ws-me', name: 'Mine', role: 'owner' }] })
  });
  installClient(client);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.mode, 'teacher');
  assert.equal(S.state.workspaceId, 'ws-me', 'the workspace comes from the session payload');
  assert.deepEqual(rendered, ['overview']);
  assert.equal(client.calls.includes('get /workspaces'), false, 'the bootstrap list is used as-is');
});

test('an older /auth/me response without workspaces still falls back to GET /workspaces', async () => {
  reset();
  const legacy = teacherSession();
  delete legacy.workspaces;
  const client = fakeClient({ me: () => Promise.resolve(legacy) });
  installClient(client);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.mode, 'teacher');
  assert.equal(S.state.workspaceId, 'ws-1');
  assert.deepEqual(rendered, ['overview']);
  assert.ok(client.calls.includes('get /workspaces'), 'the fallback request is kept for older APIs');
});

test('an empty workspaces array is a real answer and never triggers the fallback', async () => {
  reset();
  S.state.workspaceId = 'stale';
  const client = fakeClient({
    me: () => Promise.resolve({ ...teacherSession(), workspaces: [] })
  });
  installClient(client);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.mode, 'teacher');
  assert.equal(S.state.workspaceId, null, 'no workspace is opened');
  assert.equal(rendered.length, 0, 'the teacher shell is not rendered without a workspace');
  assert.equal(client.calls.includes('get /workspaces'), false, 'an empty list is not retried');
  assert.match(appHost().textContent, /هیچ فضای کاری/);
});

test('student and super-admin paths ignore the session workspaces field and request none', async () => {
  reset();
  const studentClient = fakeClient({
    me: () => Promise.resolve({
      kind: 'student',
      role: 'student',
      permissions: [],
      csrfToken: 'csrf',
      student: { fullName: 'Student One', workspaceId: null },
      enrollments: [],
      workspaces: [{ id: 'ws-unused', name: 'Unused' }]
    }),
    otherGet: (path) => {
      if (path === '/student/titles') return Promise.resolve(null);
      if (path === '/student/assignments') return Promise.resolve([]);
      return undefined;
    }
  });
  installClient(studentClient);

  // The DOM shim has no selector engine; give the student screen its pane node.
  const host = appHost();
  const originalQuerySelector = host.querySelector;
  const pageNode = globalThis.document.createElement('div');
  host.querySelector = () => pageNode;
  try {
    await S.start({ timeoutMs: 1000 });
  } finally {
    host.querySelector = originalQuerySelector;
  }
  assert.equal(S.state.mode, 'student');
  assert.equal(studentClient.calls.includes('get /workspaces'), false, 'the student path never asks for workspaces');

  reset();
  const adminClient = fakeClient({
    me: () => Promise.resolve({
      kind: 'user',
      role: 'super_admin',
      permissions: [],
      mustChangePassword: false,
      csrfToken: 'csrf',
      workspaces: [{ id: 'ws-unused', name: 'Unused' }]
    })
  });
  installClient(adminClient);

  await S.start({ timeoutMs: 1000 });
  assert.equal(S.state.mode, 'admin');
  assert.deepEqual(rendered, ['admin']);
  assert.equal(adminClient.calls.includes('get /workspaces'), false, 'the admin path never asks for workspaces');
});
