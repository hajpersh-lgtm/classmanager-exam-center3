import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyStaticPath,
  pageContentSecurityPolicy,
  pageSecurityHeaders
} from '../common/static-frontend';

/*
 * The optional single-process frontend (cPanel/LiteSpeed + Passenger) must not
 * change what the nginx image does. Two things are checked here without a
 * server: which requests are the API's, which are files, which are client
 * routes, and that the page policy is directive-for-directive the nginx one.
 */

const repoRoot = path.resolve(__dirname, '../../..');

test('static: the API keeps its own paths', () => {
  assert.equal(classifyStaticPath('/api/v1/health'), 'api');
  assert.equal(classifyStaticPath('/api/v1/auth/me?x=1'), 'api');
  assert.equal(classifyStaticPath('/api'), 'api');
  assert.equal(classifyStaticPath('/health'), 'api');
  // A path that merely starts with the same letters is not the API.
  assert.equal(classifyStaticPath('/apix'), 'spa');
});

test('static: source modules are never served', () => {
  assert.equal(classifyStaticPath('/src/core/api.js'), 'deny');
  assert.equal(classifyStaticPath('/src/ui/app.js'), 'deny');
  assert.equal(classifyStaticPath('/src'), 'deny');
  // Only the published asset directories are public, as in nginx.
  assert.equal(classifyStaticPath('/src/styles/app.css'), 'file');
  assert.equal(classifyStaticPath('/src/assets/xdars-logo.png'), 'file');
  // The page links the vendored KaTeX stylesheet and fonts by this path; a 404
  // here ships formulas with no metrics or fonts.
  assert.equal(classifyStaticPath('/src/vendor/katex/katex.min.css'), 'file');
  assert.equal(classifyStaticPath('/src/vendor/katex/fonts/KaTeX_Main-Regular.woff2'), 'file');
  // An encoded traversal must not reach a file decision either.
  assert.equal(classifyStaticPath('/src/%2e%2e/core/api.js'), 'deny');
  assert.equal(classifyStaticPath('/%2e%2e/etc/passwd'), 'deny');
  assert.equal(classifyStaticPath('/%zz'), 'deny');
});

test('static: every stylesheet the page itself links is served', () => {
  // The single-process host is the only thing serving the page there, so a
  // stylesheet the page asks for must never be refused. Regression guard for
  // the vendored KaTeX stylesheet (/src/vendor/…), which nginx published but
  // this layer answered 404 for. Scripts are excluded on purpose: the dev page
  // lists the source modules and the build rewrites them to /assets/.
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const referenced = [...html.matchAll(/<link rel="stylesheet" href="(\/src\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(referenced.length > 0, 'index.html must link its stylesheets');
  for (const href of referenced) {
    assert.equal(classifyStaticPath(href), 'file', `${href} is linked by the page but not served`);
  }
});

test('static: files and client routes are distinguished', () => {
  assert.equal(classifyStaticPath('/assets/app.js'), 'file');
  assert.equal(classifyStaticPath('/index.html'), 'file');
  assert.equal(classifyStaticPath('/'), 'spa');
  assert.equal(classifyStaticPath('/teacher'), 'spa');
  assert.equal(classifyStaticPath('/teacher/exams'), 'spa');
});

test('static: the page policy is the nginx page policy', () => {
  const conf = fs.readFileSync(path.join(repoRoot, 'deploy', 'nginx.conf'), 'utf8');
  const match = conf.match(/add_header Content-Security-Policy "([^"]+)"/);
  assert.ok(match, 'deploy/nginx.conf must carry the page policy');
  const rendered = match[1].replace('__CMEC_CONNECT_SRC__', "connect-src 'self'");
  assert.equal(pageContentSecurityPolicy("connect-src 'self'"), rendered);
});

test('static: HSTS is only sent over TLS', () => {
  const secure = pageSecurityHeaders("connect-src 'self'", true);
  assert.equal(secure['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
  const plain = pageSecurityHeaders("connect-src 'self'", false);
  assert.equal('Strict-Transport-Security' in plain, false);
  // The rest of the page policy is identical in both cases.
  for (const name of ['Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy', 'X-Frame-Options', 'Permissions-Policy']) {
    assert.equal(plain[name], secure[name]);
  }
});
