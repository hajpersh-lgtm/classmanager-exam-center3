'use strict';
/*
 * The XHR upload path in the API client.
 *
 * A photo upload is the one request whose progress the teacher watches, so this
 * path has to keep every guarantee the fetch path has — cookies, CSRF, one
 * session renewal and replay, one error shape — while reporting the browser's
 * real byte count. Reaching 100% must never resolve the promise: only the
 * server's answer does.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'api.js'), 'utf8');

function loadApi(options) {
  const opts = options || {};
  const sandbox = {
    CM: {},
    console,
    document: { cookie: opts.cookie || '' },
    XMLHttpRequest: opts.XMLHttpRequest
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'api.js' });
  return sandbox.CM.api;
}

/** A stand-in for the browser's XHR, driven step by step by each test. */
function fakeXhr() {
  const instances = [];
  class FakeXhr {
    constructor() {
      this.upload = {};
      this.headers = {};
      this.withCredentials = false;
      this.aborted = false;
      instances.push(this);
    }
    open(method, url, async) {
      this.method = method;
      this.url = url;
      this.async = async;
    }
    setRequestHeader(name, value) {
      this.headers[name] = value;
    }
    send(body) {
      this.body = body;
    }
    abort() {
      this.aborted = true;
      if (this.onabort) this.onabort();
    }
    respond(status, payload) {
      this.status = status;
      this.responseText = payload === undefined ? '' : JSON.stringify(payload);
      if (this.onload) this.onload();
    }
  }
  FakeXhr.instances = instances;
  return FakeXhr;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('the expected request never started');
}

test('an upload reports real byte progress and settles only after the server answered', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ cookie: 'cmec_csrf=csrf-token', XMLHttpRequest: Xhr });
  const client = api.createClient({
    base: '/api/v1',
    fetch: async () => {
      throw new Error('no fetch is expected on this path');
    }
  });
  const progress = [];
  let completed = 0;

  const promise = client.putWithProgress(
    '/students/s1/photo',
    { original: { data: 'abc' } },
    {
      onProgress: (event) => progress.push(event),
      onUploadComplete: () => {
        completed += 1;
      }
    }
  );
  await tick();

  const xhr = Xhr.instances[0];
  assert.equal(xhr.method, 'PUT');
  assert.equal(xhr.url, '/api/v1/students/s1/photo');
  assert.equal(xhr.async, true);
  assert.equal(xhr.withCredentials, true, 'the session cookie travels with the upload');
  assert.equal(xhr.headers['X-CSRF-Token'], 'csrf-token', 'the CSRF cookie is echoed');
  assert.equal(xhr.headers['Content-Type'], 'application/json');
  assert.equal(xhr.headers.Accept, 'application/json');
  assert.deepEqual(JSON.parse(xhr.body), { original: { data: 'abc' } });

  xhr.upload.onprogress({ loaded: 210, total: 1000, lengthComputable: true });
  xhr.upload.onprogress({ loaded: 420, total: 1000, lengthComputable: true });
  xhr.upload.onload();
  assert.equal(completed, 1, 'the last byte is reported once');

  let settled = false;
  promise.then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false, '100% of the bytes is not a stored photo');

  xhr.respond(200, { hasPhoto: true });
  // The payload was parsed inside the module's own realm, so compare the value.
  assert.equal(JSON.stringify(await promise), JSON.stringify({ hasPhoto: true }));
  assert.equal(JSON.stringify(progress.map((event) => event.loaded)), JSON.stringify([210, 420]));
  assert.equal(progress[1].total, 1000);
});

test('a browser that cannot compute the total reports it as unknown', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const client = api.createClient({ base: '/api/v1', fetch: async () => ({}) });
  const progress = [];

  const promise = client.putWithProgress('/students/s1/photo', {}, { onProgress: (event) => progress.push(event) });
  await tick();
  Xhr.instances[0].upload.onprogress({ loaded: 900, total: 0, lengthComputable: false });
  Xhr.instances[0].respond(200, { hasPhoto: true });
  await promise;

  assert.equal(JSON.stringify(progress), JSON.stringify([{ loaded: 900, total: 0, lengthComputable: false }]));
});

test('a server error keeps the API code, status and message', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const client = api.createClient({ base: '/api/v1', fetch: async () => ({}) });

  const promise = client.putWithProgress('/students/s1/photo', {}, {});
  await tick();
  Xhr.instances[0].respond(422, { error: { code: 'VALIDATION_FAILED', message: 'فایل تصویر معتبر نیست.' } });

  await assert.rejects(
    () => promise,
    (error) => error.code === 'VALIDATION_FAILED' && error.status === 422 && /معتبر نیست/.test(error.message)
  );
});

test('a refused permission answers with the shared forbidden message', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const client = api.createClient({ base: '/api/v1', fetch: async () => ({}) });

  const promise = client.putWithProgress('/students/s1/photo', {}, {});
  await tick();
  Xhr.instances[0].respond(403, { error: { code: 'FORBIDDEN' } });

  await assert.rejects(
    () => promise,
    (error) => error.status === 403 && error.message === 'اجازه انجام این عملیات را ندارید.'
  );
});

test('an expired session renews once and replays the upload', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const refreshed = [];
  const client = api.createClient({
    base: '/api/v1',
    fetch: async (url) => {
      refreshed.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify({ csrfToken: 'fresh' }) };
    }
  });

  const promise = client.putWithProgress('/students/s1/photo', {}, {});
  await tick();
  Xhr.instances[0].respond(401, { error: { code: 'UNAUTHORIZED' } });

  await waitFor(() => Xhr.instances.length === 2);
  assert.deepEqual(refreshed, ['/api/v1/auth/refresh']);
  Xhr.instances[1].respond(200, { hasPhoto: true });

  assert.equal(JSON.stringify(await promise), JSON.stringify({ hasPhoto: true }));
});

test('a second 401 after the renewal is final and tells the shell to sign in', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const client = api.createClient({
    base: '/api/v1',
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ csrfToken: 'fresh' }) })
  });
  const events = [];
  client.on((event) => events.push(event));

  const promise = client.putWithProgress('/students/s1/photo', {}, {});
  await tick();
  Xhr.instances[0].respond(401, { error: { code: 'UNAUTHORIZED' } });
  await waitFor(() => Xhr.instances.length === 2);
  Xhr.instances[1].respond(401, { error: { code: 'UNAUTHORIZED' } });

  await assert.rejects(() => promise, (error) => error.code === 'UNAUTHORIZED' && error.status === 401);
  assert.equal(Xhr.instances.length, 2, 'never more than one replay');
  assert.equal(events.filter((event) => event.type === 'unauthorized').length, 1);
});

test('a dropped connection becomes the shared network error', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const client = api.createClient({ base: '/api/v1', fetch: async () => ({}) });

  const promise = client.putWithProgress('/students/s1/photo', {}, {});
  await tick();
  Xhr.instances[0].onerror();

  await assert.rejects(() => promise, (error) => error.code === 'NETWORK');
});

test('an upload can be aborted in flight', async () => {
  const Xhr = fakeXhr();
  const api = loadApi({ XMLHttpRequest: Xhr });
  const client = api.createClient({ base: '/api/v1', fetch: async () => ({}) });

  const promise = client.putWithProgress('/students/s1/photo', {}, {});
  await tick();
  promise.abort();

  await assert.rejects(() => promise, (error) => error.code === 'ABORTED');
  assert.equal(Xhr.instances[0].aborted, true);
});
