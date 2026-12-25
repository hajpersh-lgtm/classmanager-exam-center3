'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('production cache policy only targets 16-character fingerprinted JS and PNG files', () => {
  const policy = read('deploy/cpanel/public-assets.htaccess');
  assert.match(policy, /<IfModule mod_headers\\.c>/);
  assert.match(policy, /<FilesMatch "\\\\?\\\\?\.[a-f0-9]\{16\}\\\\?\\\\?\.(?:js\|png)\$">/);
  assert.match(policy, /Header set Cache-Control "public, max-age=31536000, immutable"/);
  assert.equal((policy.match(/Header set Cache-Control/g) || []).length, 1);
  assert.doesNotMatch(policy, /\\.css|woff2|index\\.html/i);
});

test('production frontend build copies the reviewed cache policy to public/.htaccess', () => {
  const build = read('tools/build-frontend.mjs');
  assert.match(build, /deploy', 'cpanel', 'public-assets\\.htaccess'/);
  assert.match(build, /fs\\.copyFileSync\\(publicAssetHtaccess, path\\.join\\(outputDir, '\\.htaccess'\\)\\)/);
});

