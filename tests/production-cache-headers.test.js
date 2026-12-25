import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * The cache policy is applied by the application (the static layer Express
 * serves the built page through), not by a web-server rules file: Passenger
 * forwards these requests to the app, so an `.htaccess` under public/assets is
 * never read. The real HTTP assertions live in
 * backend/src/test/production-cache-headers.test.ts; this file keeps the build
 * and package from reintroducing a second, contradictory policy.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));

test('no web-server cache rules file is published for static assets', () => {
  assert.equal(exists('deploy/cpanel/public-assets.htaccess'), false);
  assert.equal(exists('public/assets/.htaccess'), false);
  const build = read('tools/build-frontend.mjs');
  assert.doesNotMatch(build, /public-assets\.htaccess/);
  assert.doesNotMatch(build, /copyFileSync\([^)]*\.htaccess/);
  const buildScript = read('deploy/cpanel/build.sh');
  assert.doesNotMatch(buildScript, /public\/assets\/\.htaccess/);
  const dockerfile = read('Dockerfile');
  assert.doesNotMatch(dockerfile, /public-assets\.htaccess/);
});

test('the static layer sets the cache policy on the responses it serves', () => {
  const layer = read('backend/src/common/static-frontend.ts');
  assert.match(layer, /setHeaders:/);
  assert.match(layer, /staticFileCacheControl\(filePath\)/);
  assert.match(layer, /public, max-age=31536000, immutable/);
  // Only content-fingerprinted assets (16 hex chars) are immutable; HTML is
  // no-cache and un-fingerprinted files keep the default revalidating cache.
  assert.match(layer, /\\\.\[a-f0-9\]\{16\}\\\./);
  assert.match(layer, /'no-cache'/);
  // The API keeps its own no-store rule and is never served as a file.
  const main = read('backend/src/main.ts');
  assert.match(main, /app\.use\('\/api\/v1', \(_req, res, next\) => \{\s*res\.setHeader\('Cache-Control', 'no-store'\)/);
});
