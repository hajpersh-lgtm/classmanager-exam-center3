import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { productionFrontendProblem } from '../tools/package-cpanel-release.mjs';

test('the cPanel package follows fingerprinted app, recovery and brand assets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-package-frontend-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const publicDir = path.join(root, 'public');
  const assetsDir = path.join(publicDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const app = 'app.0123456789abcdef.js';
  const recovery = 'recovery-token.fedcba9876543210.js';
  const logo = 'brand-logo.1111111111111111.png';
  const icon = 'brand-icon.2222222222222222.png';
  const katex = 'katex.3333333333333333.js';
  fs.writeFileSync(path.join(publicDir, 'index.html'),
    '<script src="/assets/' + recovery + '"></script>\n' +
    '<script src="/assets/' + app + '"></script>\n');
  fs.writeFileSync(path.join(assetsDir, app),
    "CM.brand.logo='/assets/" + logo + "'; CM.brand.icon='/assets/" + icon + "'; CM.mathAsset='/assets/" + katex + "';");
  fs.writeFileSync(path.join(assetsDir, katex), '/* deferred KaTeX */');
  fs.writeFileSync(path.join(publicDir, '.htaccess'),
    '<IfModule mod_headers.c>\\n' +
    '<FilesMatch "\\.[a-f0-9]{16}\\.(js|css)$">\\n' +
    'Header set Cache-Control "no-cache"\\n' +
    'Header set Cache-Control "public, max-age=31536000, immutable"\\n' +
    '</FilesMatch>\\n' +
    '</IfModule>\\n');
  fs.writeFileSync(path.join(assetsDir, recovery), '/* recovery */');
  fs.writeFileSync(path.join(assetsDir, logo), 'logo');
  fs.writeFileSync(path.join(assetsDir, icon), 'icon');

  assert.equal(productionFrontendProblem(root), null);

  const cachePolicyPath = path.join(publicDir, '.htaccess');
  const validPolicy = fs.readFileSync(cachePolicyPath, 'utf8');
  fs.unlinkSync(cachePolicyPath);
  assert.equal(
    productionFrontendProblem(root),
    'public/.htaccess is missing the LiteSpeed static cache policy'
  );
  fs.writeFileSync(cachePolicyPath, validPolicy);

  // A nested rules file under assets would override the root policy and is not allowed.
  fs.writeFileSync(path.join(assetsDir, '.htaccess'), 'Header set Cache-Control "max-age=1"\n');
  assert.equal(
    productionFrontendProblem(root),
    'public/assets/.htaccess must not ship: the root public/.htaccess is the single static cache policy'
  );
  fs.unlinkSync(path.join(assetsDir, '.htaccess'));

  fs.unlinkSync(path.join(assetsDir, icon));
  assert.equal(
    productionFrontendProblem(root),
    'the production app bundle references a missing brand asset: ' + icon
  );
});

test('the cPanel packager rejects a fixed-name or missing app bundle', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-package-frontend-invalid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const publicDir = path.join(root, 'public');
  const assetsDir = path.join(publicDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<script src="/assets/app.js"></script>');
  fs.writeFileSync(path.join(assetsDir, 'app.js'), 'legacy');

  assert.equal(
    productionFrontendProblem(root),
    'public/index.html does not reference a fingerprinted app bundle'
  );
});
