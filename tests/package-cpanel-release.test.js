import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectTree, createArchive, listTree, productionFrontendProblem } from '../tools/package-cpanel-release.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicHtaccess = fs.readFileSync(path.join(repositoryRoot, 'deploy/cpanel/public-assets.htaccess'), 'utf8');

test('the cPanel package follows fingerprinted app, recovery and brand assets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-package-frontend-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const publicDir = path.join(root, 'public');
  const assetsDir = path.join(publicDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, '.htaccess'), publicHtaccess);

  const app = 'app.0123456789abcdef.js';
  const recovery = 'recovery-token.fedcba9876543210.js';
  const logo = 'brand-logo.1111111111111111.png';
  const icon = 'brand-icon.2222222222222222.png';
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
  fs.writeFileSync(path.join(publicDir, '.htaccess'), publicHtaccess);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<script src="/assets/app.js"></script>');
  fs.writeFileSync(path.join(assetsDir, 'app.js'), 'legacy');

  assert.equal(
    productionFrontendProblem(root),
    'public/index.html does not reference a fingerprinted app bundle'
  );
});

test('the cPanel packager rejects a public tree without the generated cache policy', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-package-no-htaccess-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<html></html>');
  assert.equal(productionFrontendProblem(root), 'public/.htaccess is missing');
});

test('the cPanel packager rejects a modified public cache policy', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-package-altered-htaccess-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, '.htaccess'), publicHtaccess + '\\n# unexpected rule');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<html></html>');
  assert.equal(
    productionFrontendProblem(root),
    'public/.htaccess does not match the reviewed Passenger static-asset cache policy'
  );
});

test('the cPanel package collection and tar archive preserve public/.htaccess', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-package-dotfile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, '.htaccess'), publicHtaccess);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(publicDir, 'assets', 'app.js'), 'window.ok = true;');

  const treeDir = path.join(root, 'tree');
  const collected = collectTree(root, treeDir, ['public']);
  assert.equal(collected.files, 3);
  assert.ok(listTree(treeDir).some((entry) => entry.path === 'public/.htaccess'));

  const archive = path.join(root, 'release.tar.gz');
  createArchive(treeDir, archive);
  const listing = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr || listing.stdout);
  assert.ok(
    listing.stdout.split(/\r?\n/).includes('./public/.htaccess'),
    'the deterministic release archive must include the public .htaccess dotfile'
  );
});
