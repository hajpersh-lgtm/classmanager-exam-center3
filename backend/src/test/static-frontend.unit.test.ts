import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { INestApplication } from '@nestjs/common';
import {
  ROBOTS_TXT,
  classifyStaticPath,
  installStaticFrontend,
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

/*
 * Indexation of the exam centre, exercised over loopback.
 *
 * exam.xdars.ir is an authenticated application: no page of it is a search
 * result. The rules file, the header on every page and the absence of a sitemap
 * are the whole contract, so they are checked against a real server rather than
 * by reading the source. `tests/seo-indexation.test.js` checks that nginx, the
 * production build and the preview server agree with this layer.
 */
test('static: the host answers /robots.txt, noindexes pages and refuses a sitemap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-seo-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'app.0123456789abcdef.js'), 'window.__hashedAsset = true;');
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'window.__legacyAsset = true;');
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    '<!doctype html><html><head><meta name="robots" content="noindex, nofollow"></head><body><div id="app">boot</div></body></html>'
  );
  // The page layer takes an INestApplication; an Express app has the `use` it
  // calls, and this keeps the test independent of the database.
  const app = express();
  installStaticFrontend(app as unknown as INestApplication, { root: dir, repoRoot });
  app.get('/api/v1/ping', (_req, res) => res.json({ ok: true }));
  const server = await new Promise<any>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = 'http://127.0.0.1:' + String(server.address().port);
  try {
    // Only content-fingerprinted assets are safe to cache across releases.
    const immutableAsset = await fetch(base + '/assets/app.0123456789abcdef.js');
    assert.equal(immutableAsset.status, 200);
    assert.equal(
      immutableAsset.headers.get('cache-control'),
      'public, max-age=31536000, immutable'
    );
    const legacyAsset = await fetch(base + '/assets/app.js');
    assert.equal(legacyAsset.status, 200);
    assert.doesNotMatch(legacyAsset.headers.get('cache-control') || '', /immutable/);

    // The rules file: plain text, crawl is allowed so Google can read noindex.
    const robots = await fetch(base + '/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get('content-type') || '', /^text\/plain/);
    assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(await robots.text(), ROBOTS_TXT);
    assert.match(ROBOTS_TXT, /^User-agent: \*\nAllow: \/\n$/);
    assert.doesNotMatch(ROBOTS_TXT, /^Disallow:/m);

    // The application still loads, and it is marked noindex. `/c/<slug>` is the
    // one client route the app serves by path (everything else is a hash), and
    // it is a sign-in-free page that must stay out of search results too.
    for (const route of ['/', '/c/example-slug']) {
      const page = await fetch(base + route);
      assert.equal(page.status, 200, `${route} must still serve the page`);
      assert.match(page.headers.get('content-type') || '', /^text\/html/);
      assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.match(await page.text(), /<div id="app">/);
    }

    // No sitemap, and not a 200 HTML soft 404 either.
    const sitemap = await fetch(base + '/sitemap.xml');
    assert.equal(sitemap.status, 404);
    assert.match(sitemap.headers.get('content-type') || '', /^text\/plain/);

    // The API keeps its own paths and is never served as a file.
    const api = await fetch(base + '/api/v1/ping');
    assert.equal(api.status, 200);
    assert.equal(api.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.deepEqual(await api.json(), { ok: true });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
