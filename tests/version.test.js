'use strict';
/*
 * Brand and version consistency: the product ships as Xdars and every place
 * that carries the version must agree with the single source in
 * src/core/version.js. This guards release artifacts and the visible UI from
 * drifting back to the old name.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));

function versionFromSource() {
  const match = read('src/core/version.js').match(/CM\.VERSION\s*=\s*'([^']+)'/);
  assert.ok(match, 'CM.VERSION must be declared in src/core/version.js');
  return match[1];
}

test('every version mirror matches the source of truth', () => {
  const version = versionFromSource();
  assert.equal(json('package.json').version, version);
  assert.equal(json('backend/package.json').version, version);
  assert.equal(json('backend/package-lock.json').version, version);
  assert.match(read('backend/src/version.ts'), new RegExp("APP_VERSION = '" + version + "'"));
  assert.equal(CM.schema.APP_VERSION, version);
});

test('the product identity is Xdars in the app metadata and the shell', () => {
  assert.equal(CM.schema.APP_NAME, 'Xdars');
  const html = read('index.html');
  assert.match(html, /<title>Xdars/);
  assert.equal(html.includes('ClassManager Exam Center'), false);
  assert.equal(read('src/ui/shell.js').includes('ClassManager'), false);
  assert.equal(read('src/ui/server.js').includes('ClassManager'), false);
});

test('every module inlined by the standalone build is safe to embed', () => {
  // build.mjs refuses a module containing a literal closing script tag, because
  // it inlines each one inside a <script> element. This caught a broken 2.2.0
  // build when the HTML5 bridge snippet was embedded in a prompt string.
  const closing = '</scr' + 'ipt>';
  const html = read('index.html');
  const sources = Array.from(html.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)).map((m) => m[1]);
  assert.ok(sources.length > 0, 'index.html must list the modules to inline');
  for (const src of sources) {
    assert.equal(read(src).includes(closing), false, src + ' must not contain a literal closing script tag');
  }
});

test('the build writes the Xdars artifact name', () => {
  assert.match(read('build.mjs'), /'Xdars_v' \+ version \+ '\.html'/);
  assert.match(read('tools/package-release.mjs'), /'xdars-' \+ version/);
});
