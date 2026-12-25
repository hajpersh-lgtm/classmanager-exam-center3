import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { productionFrontendProblem } from '../tools/package-cpanel-release.mjs';

const reviewedAssetPolicy = () =>
  fs.readFileSync(new URL('../deploy/cpanel/public-assets.htaccess', import.meta.url), 'utf8');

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
  fs.writeFileSync(path.join(assetsDir, '.htaccess'), reviewedAssetPolicy());
  fs.writeFileSync(path.join(publicDir, 'index.html'),
    '<script src="/assets/' + recovery + '"></script>\n' +
    '<script src="/assets/' + app + '"></script>\n');
  fs.writeFileSync(path.join(assetsDir, app),
    "CM.brand.logo='/assets/" + logo + "'; CM.brand.icon='/assets/" + icon + "';");
  fs.writeFileSync(path.join(assetsDir, recovery), '/* recovery */');
  fs.writeFileSync(path.join(assetsDir, logo), 'logo');
  fs.writeFileSync(path.join(assetsDir, icon), 'icon');

  assert.equal(productionFrontendProblem(root), null);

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
  fs.writeFileSync(path.join(assetsDir, '.htaccess'), reviewedAssetPolicy());
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<script src="/assets/app.js"></script>');
  fs.writeFileSync(path.join(assetsDir, 'app.js'), 'legacy');

  assert.equal(
    productionFrontendProblem(root),
    'public/index.html does not reference a fingerprinted app bundle'
  );
});
