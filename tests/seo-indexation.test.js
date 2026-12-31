'use strict';
/*
 * Indexation of the exam centre (exam.xdars.ir).
 *
 * The exam centre is an authenticated application, not a public site: every page
 * behind `/` is a sign-in form or private data. It must not appear in search
 * results and it must not publish a sitemap. The public landing page is a
 * separate repository and is indexed on its own terms (docs/SEO-INDEXATION.md).
 *
 * Crawling is allowed only so Google can fetch the noindex directives. Blocking
 * the host in robots.txt would prevent Google from reading those directives and
 * could leave an old URL in search results.
 *
 * The noindex policy is repeated across nginx, the in-process cPanel/Passenger
 * layer, the sandbox preview server and the API. These tests check that the
 * sources agree; served behaviour is exercised over loopback in
 * backend/src/test/static-frontend.unit.test.ts (root tests may not open a
 * network connection — tests/release-readiness.test.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** Let crawlers fetch the per-response noindex directives; publish no sitemap. */
const ROBOTS_TXT = 'User-agent: *\nAllow: /\n';
const NOINDEX = 'noindex, nofollow';

test('seo: crawlers may read noindex directives but the host publishes no sitemap', () => {
  assert.equal(read('deploy/robots.txt'), ROBOTS_TXT);
  assert.match(ROBOTS_TXT, /^User-agent: \*\nAllow: \/\n$/);
  // A Disallow would stop Google from fetching the noindex header.
  assert.equal(/^\s*Disallow:/im.test(ROBOTS_TXT), false);
  assert.equal(/^\s*Sitemap:/im.test(ROBOTS_TXT), false);
});

test('seo: the single-process layer serves those rules and refuses a sitemap', () => {
  const layer = read('backend/src/common/static-frontend.ts');
  const literal = /export const ROBOTS_TXT = '([^']*)'/.exec(layer);
  assert.ok(literal, 'ROBOTS_TXT must be exported from static-frontend.ts');
  // The TypeScript source holds the two lines escaped; the file on disk does not.
  assert.equal(literal[1].replace(/\\n/g, '\n'), ROBOTS_TXT, 'the generated rules must equal deploy/robots.txt');
  assert.match(layer, /if \(decoded === '\/robots\.txt'\) return 'robots';/);
  // A 200 HTML page at /sitemap.xml would be a soft 404 that crawlers keep.
  assert.match(layer, /if \(decoded === '\/sitemap\.xml'\) return 'sitemap';/);
  // The header belongs to the page headers themselves, so no route can be
  // added that forgets it.
  const pageHeaders = /export function pageSecurityHeaders[\s\S]*?\n}/.exec(layer);
  assert.ok(pageHeaders, 'pageSecurityHeaders must exist');
  assert.match(pageHeaders[0], new RegExp("'X-Robots-Tag': '" + NOINDEX + "'"));
  // The rules response is plain text, not a document.
  const robotsHeaders = /export function robotsHeaders[\s\S]*?\n}/.exec(layer);
  assert.ok(robotsHeaders, 'robotsHeaders must exist');
  assert.match(robotsHeaders[0], /text\/plain/);
  assert.match(robotsHeaders[0], new RegExp("'X-Robots-Tag': '" + NOINDEX + "'"));
});

test('seo: the image sends the same verdict and no sitemap soft 404', () => {
  const conf = read('deploy/nginx.conf');
  assert.match(conf, /add_header X-Robots-Tag "noindex, nofollow" always;/, 'the page response must be noindex');
  // Any add_header inside a location disables inheritance, so the proxied
  // locations repeat the header; the API sets it itself as well.
  const apiStart = conf.indexOf('location /api/ {');
  assert.ok(apiStart > 0, 'the /api/ location must exist');
  const apiBlock = conf.slice(apiStart, conf.indexOf('\n    }', apiStart));
  assert.match(apiBlock, /add_header X-Robots-Tag "noindex, nofollow" always;/);
  // /sitemap.xml must answer 404 instead of falling back to index.html.
  assert.match(conf, /location = \/sitemap\.xml \{\s*return 404;\s*\}/);
});

test('seo: the production build publishes the rules file into public/', () => {
  const build = read('tools/build-frontend.mjs');
  assert.match(build, /robotsSource = path\.join\(root, 'deploy', 'robots\.txt'\)/);
  assert.match(build, /fs\.copyFileSync\(robotsSource, path\.join\(outputDir, 'robots\.txt'\)\)/);
  // A published tree without the file would leave /robots.txt to the SPA
  // fallback, and every crawler ignores an HTML robots.txt.
  assert.match(build, /if \(!fs\.existsSync\(robotsSource\)\) throw new Error/);
});

test('seo: the preview server answers the same rules and the same header', () => {
  const server = read('tools/dev-server.mjs');
  // Served from the same checked-in file the production build publishes, not a
  // second copy that can drift.
  assert.match(server, /=== '\/robots\.txt'/);
  assert.match(server, /path\.join\(root, 'deploy', 'robots\.txt'\)/);
  // One header for the rules response, one for every page/file response.
  assert.equal((server.match(/'X-Robots-Tag': 'noindex, nofollow'/g) || []).length, 2);
});

test('seo: the API marks every route it owns noindex', () => {
  const main = read('backend/src/main.ts');
  assert.match(main, new RegExp("res\\.setHeader\\('X-Robots-Tag', '" + NOINDEX + "'\\)"));
});

test('seo: index.html carries the robots meta tag as the third fallback', () => {
  const html = read('index.html');
  assert.match(html, new RegExp('<meta name="robots" content="' + NOINDEX + '">'));
});
