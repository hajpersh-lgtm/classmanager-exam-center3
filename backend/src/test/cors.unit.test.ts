import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedOrigin, parseOrigins } from '../common/cors';

/*
 * CORS lets a browser read a cross-origin response; it does not stop the
 * request from being sent. The origin guard is the layer that refuses a
 * state-changing request whose browser-declared origin is not the application.
 */

const APP_ORIGIN = 'https://exam.xdars.ir,https://api.exam.xdars.ir';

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

test('origins: a request without an Origin header is left to the CSRF token', () => {
  // curl and server-to-server calls do not send Origin; they cannot ride a
  // browser session cookie, so the double-submit token is the control there.
  assert.equal(isAllowedOrigin(undefined, APP_ORIGIN), true);
  assert.equal(isAllowedOrigin('', APP_ORIGIN), true);
});

test('origins: an empty configuration allows no browser origin', () => {
  assert.deepEqual(parseOrigins(''), []);
  assert.equal(isAllowedOrigin('https://exam.xdars.ir', ''), false);
});
