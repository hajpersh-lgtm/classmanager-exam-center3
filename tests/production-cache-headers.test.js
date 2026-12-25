import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('production cache policy only targets 16-character fingerprinted JS and PNG files', () => {
  const policy = read('deploy/cpanel/public-assets.htaccess');
  assert.ok(policy.includes('<IfModule mod_headers.c>'));
  assert.ok(policy.includes('<FilesMatch "\\.[a-f0-9]{16}\\.(?:js|png)$">'));
  assert.ok(policy.includes('Header set Cache-Control "public, max-age=31536000, immutable"'));
  assert.equal((policy.match(/Header set Cache-Control/g) || []).length, 1);
  assert.doesNotMatch(policy, /\.css|woff2|index\.html/i);
});

test('production frontend build copies the reviewed cache policy to public/assets/.htaccess', () => {
  const build = read('tools/build-frontend.mjs');
  assert.ok(build.includes("const publicAssetsHtaccess = path.join(root, 'deploy', 'cpanel', 'public-assets.htaccess');"));
  assert.ok(build.includes("fs.copyFileSync(publicAssetsHtaccess, path.join(assetDir, '.htaccess'));"));
  assert.doesNotMatch(build, /copyFileSync\([^)]*outputDir[^)]*\.htaccess/);
});
