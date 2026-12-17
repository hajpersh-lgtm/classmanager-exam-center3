import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { photoIngress } from '../common/photo-ingress';
import { PHOTO_BODY_LIMIT } from '../common/body-parsers';

/**
 * The student-photo route's ingress guard.
 *
 * `PUT /api/v1/students/:studentId/photo` accepts a 14 MB JSON body, and the
 * body parser has to run before the Nest router — so before `SessionGuard`. The
 * guard therefore decides on facts that cost nothing: a credential must be
 * present, one address has a per-minute budget, and only a few uploads may be in
 * flight at once. These tests prove it runs ahead of the parser (an oversized,
 * credential-less body is answered 401, not 413) and that it bounds rate and
 * concurrency with the API's own error shape.
 */
// The integration part drives the real limiter with a tiny budget so the 429 is
// deterministic; the unit tests below pass their own limits explicitly.
process.env.PHOTO_INGRESS_PER_MINUTE = '6';

const PHOTO_PATH = '/api/v1/students/11111111-1111-4111-8111-111111111111/photo';

// ------------------------------------------------------------------ unit

function fakeResponse() {
  const state: any = { statusCode: 200, body: null, listeners: {} as Record<string, Array<() => void>> };
  const res: any = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(body: any) {
      state.body = body;
      return res;
    },
    on(type: string, handler: () => void) {
      (state.listeners[type] = state.listeners[type] || []).push(handler);
      return res;
    },
    emit(type: string) {
      (state.listeners[type] || []).forEach((handler) => handler());
    }
  };
  return { res, state };
}

function fakeRequest(path: string, headers: Record<string, string> = {}, ip = '203.0.113.9'): any {
  return { path, headers, ip, socket: { remoteAddress: ip } };
}

function run(guard: any, req: any, res: any) {
  let nexted = false;
  guard(req, res, () => {
    nexted = true;
  });
  return nexted;
}

test('photo ingress — another route passes straight through', () => {
  const guard = photoIngress();
  const { res, state } = fakeResponse();
  const nexted = run(guard, fakeRequest('/api/v1/classes'), res);
  assert.equal(nexted, true, 'the guard is scoped to the photo route');
  assert.equal(state.body, null, 'nothing is written for other routes');
});

test('photo ingress — an upload with no credential is refused before the body is read', () => {
  const guard = photoIngress();
  const { res, state } = fakeResponse();
  const nexted = run(guard, fakeRequest(PHOTO_PATH), res);
  assert.equal(nexted, false, 'the request never reaches the body parser');
  assert.equal(state.statusCode, 401);
  assert.equal(state.body.error.code, 'UNAUTHORIZED');
});

test('photo ingress — the session cookie the browser sends is enough to continue', () => {
  const guard = photoIngress();
  const { res, state } = fakeResponse();
  const nexted = run(guard, fakeRequest(PHOTO_PATH, { cookie: 'theme=dark; cmec_at=abc123' }), res);
  assert.equal(nexted, true);
  assert.equal(state.body, null);
});

test('photo ingress — a bearer token is enough to continue', () => {
  const guard = photoIngress();
  const { res } = fakeResponse();
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, { authorization: 'Bearer abc123' }), res), true);
});

test('photo ingress — one address cannot exceed its per-minute budget', () => {
  const guard = photoIngress({ perMinute: 2, windowMs: 60 * 1000 });
  const headers = { cookie: 'cmec_at=abc123' };
  const first = fakeResponse();
  const second = fakeResponse();
  const third = fakeResponse();
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), first.res), true);
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), second.res), true);
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), third.res), false, 'the third upload is refused');
  assert.equal(third.state.statusCode, 429);
  assert.equal(third.state.body.error.code, 'RATE_LIMITED');
});

test('photo ingress — a second upload is refused while the first is still in flight', () => {
  const guard = photoIngress({ concurrent: 1 });
  const headers = { cookie: 'cmec_at=abc123' };
  const first = fakeResponse();
  const second = fakeResponse();
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), first.res), true, 'the first upload takes the slot');
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), second.res), false, 'the second is refused');
  assert.equal(second.state.statusCode, 429);
  assert.equal(second.state.body.error.code, 'RATE_LIMITED');

  first.res.emit('finish');
  const third = fakeResponse();
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), third.res), true, 'the slot is free once it finishes');
});

test('photo ingress — an aborted upload frees its slot too', () => {
  const guard = photoIngress({ concurrent: 1 });
  const headers = { cookie: 'cmec_at=abc123' };
  const first = fakeResponse();
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), first.res), true);
  first.res.emit('close');
  first.res.emit('finish');
  const second = fakeResponse();
  assert.equal(run(guard, fakeRequest(PHOTO_PATH, headers), second.res), true, 'one release, one free slot');
});

// ----------------------------------------------------------- integration

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_photo_ingress_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** POST/PUT a raw body, so the request carries exactly the bytes given. */
async function send(base: string, method: string, path: string, body: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

test('photo ingress — the real app refuses before buffering and caps rate and size', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
    return;
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  // A body above the route's own limit: with the parser first this is a 413.
  const oversized = JSON.stringify({ original: 'x'.repeat(15 * 1024 * 1024) });
  assert.ok(oversized.length > 14 * 1024 * 1024, 'the fixture is larger than the route limit');

  // 1. No credential at all — the guard answers 401 before a byte is buffered,
  //    which is exactly what a parser-first pipeline cannot do (it would 413).
  const anonymous = await send(ctx.base, 'PUT', '/students/11111111-1111-4111-8111-111111111111/photo', oversized);
  assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body).slice(0, 200));
  assert.equal(anonymous.body.error.code, 'UNAUTHORIZED');

  // 2. With a credential the body reaches the parser, and the size limit stands.
  const tooLarge = await send(ctx.base, 'PUT', '/students/11111111-1111-4111-8111-111111111111/photo', oversized, {
    authorization: 'Bearer not-a-real-session'
  });
  assert.equal(tooLarge.status, 413, JSON.stringify(tooLarge.body).slice(0, 200));
  assert.equal(tooLarge.body.error.code, 'PAYLOAD_TOO_LARGE');
  assert.ok(PHOTO_BODY_LIMIT.length > 0, 'the route limit is a real configuration value');

  // 3. The per-address budget (PHOTO_INGRESS_PER_MINUTE=6 above) runs out: the
  //    first four of these reach the parser and the session guard, the rest are
  //    refused at ingress with the API's own 429.
  const small = JSON.stringify({ original: 'x' });
  const statuses: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const result = await send(ctx.base, 'PUT', '/students/11111111-1111-4111-8111-111111111111/photo', small, {
      authorization: 'Bearer not-a-real-session'
    });
    statuses.push(result.status);
    if (result.status === 429) {
      assert.equal(result.body.error.code, 'RATE_LIMITED');
    }
  }
  assert.deepEqual(statuses.slice(0, 4), [401, 401, 401, 401], 'the requests within budget reach the session guard');
  assert.equal(statuses[4], 429, 'the request over budget is refused at ingress: ' + JSON.stringify(statuses));

  // 4. Another route is untouched by the photo budget.
  const other = await send(ctx.base, 'POST', '/auth/teacher/login', JSON.stringify({ email: 'x@example.com', password: 'y' }));
  assert.notEqual(other.status, 429, 'the guard is scoped to the photo route');
});
