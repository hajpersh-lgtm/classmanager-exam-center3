'use strict';
/*
 * Regression guard for the API client's session renewal.
 *
 * The access cookie lives 30 minutes. Before this guard the client treated the
 * first 401 as a lost session and re-rendered the sign-in screen, so a teacher
 * was thrown out of an open form mid-task even though the refresh cookie (scoped
 * to /api/v1/auth) could have renewed it. These tests pin the recovery contract:
 * one refresh, one replay, and a sign-in failure that is never replayed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'api.js'), 'utf8');

function loadApi(cookie) {
  const sandbox = { CM: {}, console, document: { cookie: cookie || '' } };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'api.js' });
  return sandbox.CM.api;
}

function reply(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === undefined ? '' : JSON.stringify(payload))
  };
}

/** Records every call and answers from a per-URL queue of responses. */
function scriptedFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: (init && init.method) || 'GET' });
    const queue = routes[String(url)];
    if (!queue || !queue.length) throw new Error('unexpected request: ' + url);
    const next = queue.shift();
    return typeof next === 'function' ? next() : next;
  };
  return { fetch, calls };
}

test('an expired access token is renewed once and the request replayed', async () => {
  const api = loadApi('cmec_csrf=old');
  const { fetch, calls } = scriptedFetch({
    '/api/v1/students': [reply(401, { error: { code: 'UNAUTHORIZED', message: 'نشست منقضی شده است.' } }), reply(200, { ok: true })],
    '/api/v1/auth/refresh': [reply(200, { csrfToken: 'fresh' })]
  });
  const client = api.createClient({ fetch, base: '/api/v1' });
  const events = [];
  client.on((event) => events.push(event));

  const result = await client.get('/students');

  assert.equal(JSON.stringify(result), JSON.stringify({ ok: true }));
  assert.deepEqual(
    calls.map((call) => call.url),
    ['/api/v1/students', '/api/v1/auth/refresh', '/api/v1/students'],
    'one refresh between the original request and its replay'
  );
  assert.equal(events.filter((event) => event.type === 'unauthorized').length, 0, 'a renewed session is not a sign-out');
});

test('a failed refresh keeps the sign-out contract and never loops', async () => {
  const api = loadApi('');
  const { fetch, calls } = scriptedFetch({
    '/api/v1/students': [reply(401, { error: { code: 'UNAUTHORIZED' } })],
    '/api/v1/auth/refresh': [reply(401, { error: { code: 'UNAUTHORIZED' } })]
  });
  const client = api.createClient({ fetch, base: '/api/v1' });
  const events = [];
  client.on((event) => events.push(event));

  await assert.rejects(() => client.get('/students'), (error) => error.code === 'UNAUTHORIZED');

  assert.equal(calls.filter((call) => call.url === '/api/v1/students').length, 1, 'the request is not replayed after a failed refresh');
  assert.equal(calls.filter((call) => call.url === '/api/v1/auth/refresh').length, 1);
  assert.equal(events.filter((event) => event.type === 'unauthorized').length, 1, 'the shell is told to sign in');
});

test('concurrent requests share a single refresh', async () => {
  const api = loadApi('');
  const { fetch, calls } = scriptedFetch({
    '/api/v1/a': [reply(401, { error: { code: 'UNAUTHORIZED' } }), reply(200, { a: 1 })],
    '/api/v1/b': [reply(401, { error: { code: 'UNAUTHORIZED' } }), reply(200, { b: 1 })],
    '/api/v1/auth/refresh': [reply(200, { csrfToken: 'fresh' })]
  });
  const client = api.createClient({ fetch, base: '/api/v1' });

  const [a, b] = await Promise.all([client.get('/a'), client.get('/b')]);

  assert.equal(JSON.stringify(a), JSON.stringify({ a: 1 }));
  assert.equal(JSON.stringify(b), JSON.stringify({ b: 1 }));
  assert.equal(calls.filter((call) => call.url === '/api/v1/auth/refresh').length, 1, 'one refresh for both expired requests');
});

test('the boot session probe renews instead of sending the teacher to sign-in', async () => {
  const api = loadApi('');
  const { fetch, calls } = scriptedFetch({
    '/api/v1/auth/me': [reply(401, { error: { code: 'UNAUTHORIZED' } }), reply(200, { user: { id: 'u1' } })],
    '/api/v1/auth/refresh': [reply(200, { csrfToken: 'fresh' })]
  });
  const client = api.createClient({ fetch, base: '/api/v1' });
  const events = [];
  client.on((event) => events.push(event));

  const me = await client.get('/auth/me');

  assert.equal(JSON.stringify(me), JSON.stringify({ user: { id: 'u1' } }));
  assert.equal(events.filter((event) => event.type === 'unauthorized').length, 0, 'a page reload after expiry keeps the session');
  assert.equal(calls.length, 3);
});

test('a rejected sign-in is final: no refresh, no replay', async () => {
  const api = loadApi('');
  const { fetch, calls } = scriptedFetch({
    '/api/v1/auth/login': [reply(401, { error: { code: 'INVALID_CREDENTIALS', message: 'ایمیل یا گذرواژه نادرست است.' } })]
  });
  const client = api.createClient({ fetch, base: '/api/v1' });

  await assert.rejects(() => client.post('/auth/login', { email: 'a@b.c', password: 'x' }), (error) => error.code === 'INVALID_CREDENTIALS');
  assert.equal(calls.length, 1, 'auth calls are never refreshed or replayed');
});
