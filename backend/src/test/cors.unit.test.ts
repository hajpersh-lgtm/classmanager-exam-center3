import test from 'node:test';
import assert from 'node:assert/strict';
import { corsOptions, isAllowedOrigin, originGuard, parseOrigins, requestOriginProblem } from '../common/cors';

/*
 * CORS lets a browser read a cross-origin response; it does not stop the
 * request from being sent. The origin guard is the layer that refuses a
 * state-changing request whose browser-declared origin is not the application.
 */

const APP_ORIGIN = 'https://exam.xdars.ir,https://api.exam.xdars.ir';

function withAppOrigin(appOrigin: string | undefined, run: () => void) {
  const saved = process.env.APP_ORIGIN;
  if (appOrigin === undefined) delete process.env.APP_ORIGIN;
  else process.env.APP_ORIGIN = appOrigin;
  try {
    run();
  } finally {
    if (saved === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = saved;
  }
}

function request(method: string, headers: Record<string, string>, cookies?: Record<string, string>) {
  return { method, headers, cookies };
}

test('origins: the configured application origins are accepted', () => {
  assert.deepEqual(parseOrigins(APP_ORIGIN), ['https://exam.xdars.ir', 'https://api.exam.xdars.ir']);
  assert.equal(isAllowedOrigin('https://exam.xdars.ir', APP_ORIGIN), true);
  assert.equal(isAllowedOrigin('https://api.exam.xdars.ir', APP_ORIGIN), true);
});

test('origins: any other browser origin is refused', () => {
  assert.equal(isAllowedOrigin('https://evil.example', APP_ORIGIN), false);
  assert.equal(isAllowedOrigin('http://exam.xdars.ir', APP_ORIGIN), false, 'scheme must match');
  assert.equal(isAllowedOrigin('https://exam.xdars.ir.evil.example', APP_ORIGIN), false);
  assert.equal(isAllowedOrigin('null', APP_ORIGIN), false, 'a sandboxed document is not the app');
  assert.equal(isAllowedOrigin('*', APP_ORIGIN), false, 'a wildcard is never a literal origin');
});

test('origins: an empty configuration allows no browser origin', () => {
  assert.deepEqual(parseOrigins(''), []);
  assert.equal(isAllowedOrigin('https://exam.xdars.ir', ''), false);
});

test('cors: a wildcard is dropped and never combined with credentials', () => {
  // `Access-Control-Allow-Credentials: true` plus a wildcard would let any site
  // read a signed-in user's response, so a wildcard grants nothing.
  withAppOrigin('*', () => {
    const options = corsOptions();
    assert.equal(options.origin, false);
    assert.equal(options.credentials, false);
  });
  withAppOrigin('*,https://exam.xdars.ir', () => {
    const options = corsOptions();
    assert.deepEqual(options.origin, ['https://exam.xdars.ir'], 'only the explicit origin survives');
    assert.equal(options.credentials, true);
  });
});

test('cors: credentials are granted only for an explicit allowlist', () => {
  withAppOrigin('https://exam.xdars.ir', () => {
    const options = corsOptions();
    assert.deepEqual(options.origin, ['https://exam.xdars.ir']);
    assert.equal(options.credentials, true);
  });
  // An effectively empty allowlist (only separators) grants nothing.
  withAppOrigin(' , ', () => {
    const options = corsOptions();
    assert.equal(options.origin, false);
    assert.equal(options.credentials, false);
  });
});

test('origin guard: a cookie write from an allowed origin passes', () => {
  const allowed = request('POST', { origin: 'https://exam.xdars.ir' }, { cmec_at: 'token' });
  assert.equal(requestOriginProblem(allowed, APP_ORIGIN), null);
  // The API origin itself is a legitimate same-site caller too.
  assert.equal(requestOriginProblem(request('PATCH', { origin: 'https://api.exam.xdars.ir' }), APP_ORIGIN), null);
});

test('origin guard: a cookie write from a foreign origin is refused', () => {
  assert.equal(requestOriginProblem(request('POST', { origin: 'https://evil.example' }, { cmec_at: 't' }), APP_ORIGIN), 'foreign');
  assert.equal(requestOriginProblem(request('DELETE', { origin: 'http://exam.xdars.ir' }, { cmec_at: 't' }), APP_ORIGIN), 'foreign');
  assert.equal(requestOriginProblem(request('POST', { origin: 'null' }, { cmec_at: 't' }), APP_ORIGIN), 'foreign');
});

test('origin guard: a cookie write with neither Origin nor Referer is refused', () => {
  assert.equal(requestOriginProblem(request('POST', {}, { cmec_at: 'token' }), APP_ORIGIN), 'missing');
});

test('origin guard: Referer stands in for a missing Origin', () => {
  const sameSite = request('POST', { referer: 'https://exam.xdars.ir/exams/42' }, { cmec_at: 't' });
  assert.equal(requestOriginProblem(sameSite, APP_ORIGIN), null);
  const foreign = request('POST', { referer: 'https://evil.example/attack' }, { cmec_at: 't' });
  assert.equal(requestOriginProblem(foreign, APP_ORIGIN), 'foreign');
  const garbage = request('POST', { referer: 'not a url' }, { cmec_at: 't' });
  assert.equal(requestOriginProblem(garbage, APP_ORIGIN), 'missing');
});

test('origin guard: a bearer client carries no browser origin', () => {
  assert.equal(requestOriginProblem(request('POST', { authorization: 'Bearer abc' }), APP_ORIGIN), null);
  // A bearer token is not a session cookie, so a missing origin is not an attack.
  assert.equal(requestOriginProblem(request('POST', { authorization: 'Bearer abc' }, { cmec_csrf: 'x' }), APP_ORIGIN), null);
});

test('origin guard: a cookie-less sign-in from a foreign origin is still refused', () => {
  // Login CSRF: a foreign page must not be able to sign a visitor into an
  // account of the attacker's choosing.
  assert.equal(requestOriginProblem(request('POST', { origin: 'https://evil.example' }), APP_ORIGIN), 'foreign');
  assert.equal(requestOriginProblem(request('POST', { origin: 'https://exam.xdars.ir' }), APP_ORIGIN), null);
});

test('origin guard: reads are never blocked', () => {
  assert.equal(requestOriginProblem(request('GET', { origin: 'https://evil.example' }, { cmec_at: 't' }), APP_ORIGIN), null);
  assert.equal(requestOriginProblem(request('OPTIONS', {}), APP_ORIGIN), null);
});

test('origin guard: the middleware answers 403 for a refused write and calls next otherwise', () => {
  withAppOrigin('https://exam.xdars.ir', () => {
    const guard = originGuard();
    const invoke = (req: any) => {
      const res: any = {
        statusCode: 0,
        body: null,
        status(code: number) { this.statusCode = code; return this; },
        json(payload: any) { this.body = payload; return this; }
      };
      let nextCalled = false;
      guard(req, res, () => { nextCalled = true; });
      return { nextCalled, statusCode: res.statusCode, body: res.body };
    };

    const refused = invoke(request('POST', { origin: 'https://evil.example' }, { cmec_at: 't' }));
    assert.equal(refused.nextCalled, false);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.body.error.code, 'FORBIDDEN');

    const missing = invoke(request('POST', {}, { cmec_at: 't' }));
    assert.equal(missing.nextCalled, false);
    assert.equal(missing.statusCode, 403);

    const allowed = invoke(request('POST', { origin: 'https://exam.xdars.ir' }, { cmec_at: 't' }));
    assert.equal(allowed.nextCalled, true);
    assert.equal(allowed.statusCode, 0, 'no response is written for an accepted request');
  });
});
