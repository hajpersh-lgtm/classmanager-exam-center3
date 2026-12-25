import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { INestApplication } from '@nestjs/common';
import { installStaticFrontend, staticFileCacheControl } from '../common/static-frontend';

/*
 * Cache policy over the real serving path.
 *
 * Passenger/LiteSpeed forwards these requests to the application (production
 * responses carry Express's own `x-powered-by`), so an `.htaccess` under
 * `public/assets` is never consulted. This suite starts the same static layer
 * the cPanel startup file mounts and reads the headers off real HTTP responses:
 * GET, HEAD, Range, a query string, an un-fingerprinted file, the HTML page, a
 * sensitive API route and a missing asset.
 */

const repoRoot = path.resolve(__dirname, '../../..');
const IMMUTABLE = 'public, max-age=31536000, immutable';

const ASSETS: Record<string, string | Buffer> = {
  'assets/app.0123456789abcdef.js': 'window.__app = true;',
  'assets/app.0123456789abcdef.css': 'body{color:#000}',
  'assets/brand-logo.0123456789abcdef.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
  'assets/KaTeX_Main-Regular.0123456789abcdef.woff2': Buffer.from('wOF2fakefontbytes'),
  // Deliberately without a fingerprint: the build copies these as-is.
  'assets/app.js': 'window.__legacy = true;',
  'src/styles/app.css': 'body{color:#111}',
  'src/assets/xdars-logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
  'src/vendor/katex/fonts/KaTeX_Main-Regular.woff2': Buffer.from('wOF2unhashed'),
  'index.html': '<!doctype html><html><body><div id="app">boot</div></body></html>'
};

function buildRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-cache-headers-'));
  for (const [rel, content] of Object.entries(ASSETS)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

test('static cache policy is decided from the file name only', () => {
  assert.equal(staticFileCacheControl('/root/assets/app.0123456789abcdef.js'), IMMUTABLE);
  assert.equal(staticFileCacheControl('/root/assets/app.0123456789abcdef.css'), IMMUTABLE);
  assert.equal(staticFileCacheControl('/root/assets/logo.0123456789abcdef.png'), IMMUTABLE);
  assert.equal(staticFileCacheControl('/root/assets/font.0123456789abcdef.woff2'), IMMUTABLE);
  // No fingerprint: never immutable.
  assert.equal(staticFileCacheControl('/root/assets/app.js'), null);
  assert.equal(staticFileCacheControl('/root/src/styles/app.css'), null);
  assert.equal(staticFileCacheControl('/root/src/vendor/katex/fonts/KaTeX_Main-Regular.woff2'), null);
  assert.equal(staticFileCacheControl('/root/assets/short.abc123.js'), null, 'a short hash is not the build fingerprint');
  assert.equal(staticFileCacheControl('/root/index.html'), 'no-cache');
});

test('production cache headers are applied on the responses the server sends', async () => {
  const dir = buildRoot();
  const app = express();
  installStaticFrontend(app as unknown as INestApplication, { root: dir, repoRoot });
  // The API keeps its own paths, exactly as backend/src/main.ts mounts them:
  // the static layer lets /api through, and the API marks its JSON no-store.
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/v1/auth/me', (_req, res) => res.status(401).json({ error: { code: 'UNAUTHORIZED' } }));

  const server = await new Promise<any>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = 'http://127.0.0.1:' + String(server.address().port);

  try {
    // 1. Fingerprinted JS, CSS, image and font: GET is immutable one year.
    for (const [rel, expectedType] of [
      ['assets/app.0123456789abcdef.js', /javascript/],
      ['assets/app.0123456789abcdef.css', /text\/css/],
      ['assets/brand-logo.0123456789abcdef.png', /image\/png/],
      ['assets/KaTeX_Main-Regular.0123456789abcdef.woff2', /font\/woff2|application\/octet-stream/]
    ] as Array<[string, RegExp]>) {
      const res = await fetch(base + '/' + rel);
      assert.equal(res.status, 200, rel);
      assert.match(res.headers.get('content-type') || '', expectedType, rel);
      assert.equal(res.headers.get('cache-control'), IMMUTABLE, rel);
      assert.ok(res.headers.get('etag'), `${rel} keeps ETag`);
      assert.ok(res.headers.get('last-modified'), `${rel} keeps Last-Modified`);
      await res.arrayBuffer();
    }

    // 2. HEAD keeps the headers and sends no body.
    const head = await fetch(base + '/assets/app.0123456789abcdef.js', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('cache-control'), IMMUTABLE);
    assert.ok(head.headers.get('etag'));
    assert.equal(await head.text(), '');

    // 3. Range stays a partial response with the same cache policy.
    const range = await fetch(base + '/assets/app.0123456789abcdef.js', {
      headers: { Range: 'bytes=0-5' }
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('cache-control'), IMMUTABLE);
    assert.match(range.headers.get('content-range') || '', /^bytes 0-5\//);
    assert.equal(await range.text(), 'window');

    // 4. A query string cannot change the policy or reach a different file.
    const queried = await fetch(base + '/assets/app.0123456789abcdef.js?v=999');
    assert.equal(queried.status, 200);
    assert.equal(queried.headers.get('cache-control'), IMMUTABLE);
    await queried.arrayBuffer();

    // 5. Un-fingerprinted files keep revalidating cache, never immutable.
    for (const rel of [
      'assets/app.js',
      'src/styles/app.css',
      'src/assets/xdars-logo.png',
      'src/vendor/katex/fonts/KaTeX_Main-Regular.woff2'
    ]) {
      const res = await fetch(base + '/' + rel);
      assert.equal(res.status, 200, rel);
      const cache = res.headers.get('cache-control') || '';
      assert.doesNotMatch(cache, /immutable/, rel);
      assert.doesNotMatch(cache, /31536000/, rel);
      await res.arrayBuffer();
    }

    // 6. HTML (SPA route and direct file) is no-cache so releases are found.
    for (const route of ['/', '/index.html']) {
      const res = await fetch(base + route);
      assert.equal(res.status, 200, route);
      assert.match(res.headers.get('content-type') || '', /^text\/html/, route);
      assert.equal(res.headers.get('cache-control'), 'no-cache', route);
      await res.arrayBuffer();
    }

    // 7. Sensitive API responses stay no-store and are never served as a file.
    const api = await fetch(base + '/api/v1/auth/me');
    assert.equal(api.status, 401);
    assert.equal(api.headers.get('cache-control'), 'no-store');
    assert.match(api.headers.get('content-type') || '', /^application\/json/);
    await api.arrayBuffer();

    // 8. A missing asset is a real 404, never the SPA HTML page.
    for (const missing of [
      '/assets/does-not-exist.0123456789abcdef.js',
      '/assets/does-not-exist.0123456789abcdef.js?cache=bust'
    ]) {
      const res = await fetch(base + missing);
      assert.equal(res.status, 404, missing);
      assert.match(res.headers.get('content-type') || '', /^text\/plain/, missing);
      assert.doesNotMatch(await res.text(), /<div id="app">/, missing);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
