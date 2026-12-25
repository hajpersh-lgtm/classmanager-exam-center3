'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

require(path.join(__dirname, '..', 'src', 'core', 'creator-profile.js'));

test('creator profile — the public slug is normalized and unique-safe', () => {
  const P = CM.creatorProfile;
  assert.equal(P.slugify('Maryam Creator'), 'maryam-creator');
  assert.equal(P.slugify('  ریاضی -- فصل ۱  '), '');
  assert.equal(P.slugify('a--b___c'), 'a-b-c');
  assert.equal(P.slugify('x'.repeat(60)).length, 40);

  assert.equal(P.isValidSlug('maryam-creator'), true);
  assert.equal(P.isValidSlug('ab'), false);
  assert.equal(P.isValidSlug('has space'), false);
  // Upper-case is normalized by both the client and the server.
  assert.equal(P.isValidSlug('MAYAM'), true);
  assert.equal(P.isValidSlug('has_space'), false);
  assert.equal(P.isValidSlug('admin'), false, 'a route-like identifier is reserved');
  assert.equal(P.isValidSlug('c'), false);
});

test('creator profile — username rules mirror the server contract', () => {
  const P = CM.creatorProfile;
  assert.equal(P.normalizeUsername('  Maryam.Creator '), 'maryam.creator');
  assert.equal(P.isValidUsername('maryam.creator'), true);
  assert.equal(P.isValidUsername('maryam_creator-2'), true);
  assert.equal(P.isValidUsername('ab'), false);
  assert.equal(P.isValidUsername('-leading'), false);
  assert.equal(P.isValidUsername('فارسی'), false);
  assert.equal(P.isValidUsername('admin'), false);
});

test('creator profile — statuses and kinds have Persian labels', () => {
  const P = CM.creatorProfile;
  assert.equal(P.statusLabel('draft'), 'پیش‌نویس');
  assert.equal(P.statusLabel('published'), 'منتشرشده');
  assert.equal(P.statusLabel('disabled'), 'غیرفعال');
  assert.equal(P.statusTone('published'), 'green');
  assert.equal(P.kindLabel('exam'), 'آزمون');
  assert.equal(P.kindLabel('game'), 'بازی آموزشی');
  assert.equal(P.kindLabel('unknown'), 'محتوا');
});

test('creator profile — the shareable address is built from the slug only', () => {
  const P = CM.creatorProfile;
  assert.equal(P.publicPath('maryam-creator'), '/c/maryam-creator');
  assert.equal(P.publicUrl('maryam-creator', 'https://exam.xdars.ir/'), 'https://exam.xdars.ir/c/maryam-creator');
  assert.equal(P.publicPath(''), '');
  assert.equal(P.publicPath(null), '');
  // The slug is the only identifier: no user id, no workspace id, no token.
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}/.test(P.publicPath('maryam-creator')), false);
});

test('creator profile — the public route is read from a real path or hash', () => {
  const P = CM.creatorProfile;
  const loc = (pathname, hash) => ({ location: { pathname: pathname, hash: hash || '' } });
  assert.equal(P.slugFromLocation(loc('/c/maryam-creator')), 'maryam-creator');
  assert.equal(P.slugFromLocation(loc('/c/maryam-creator/')), 'maryam-creator');
  assert.equal(P.slugFromLocation(loc('/c/' + encodeURIComponent('طراح'))), 'طراح');
  assert.equal(P.slugFromLocation(loc('/', '#/c/maryam-creator')), 'maryam-creator');
  assert.equal(P.slugFromLocation(loc('/')), null);
  assert.equal(P.slugFromLocation(loc('/settings')), null);
  assert.equal(P.slugFromLocation(loc('/c/')), null);
});

test('creator profile — the province list matches the server (31 provinces)', () => {
  assert.equal(CM.creatorProfile.PROVINCES.length, 31);
  assert.ok(CM.creatorProfile.PROVINCES.indexOf('تهران') >= 0);
  assert.ok(CM.creatorProfile.PROVINCES.indexOf('خراسان رضوی') >= 0);
});

test('creator profile — the page is RTL and has a real mobile breakpoint', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<html[^>]*\sdir="rtl"/);
  assert.match(html, /lang="fa"/);

  const css = fs.readFileSync(path.join(root, 'src', 'styles', 'app.css'), 'utf8');
  // The public page collapses to one column and never allows sideways overflow.
  assert.match(css, /\.public-grid\s*\{[^}]*minmax\(min\(100%,\s*260px\),\s*1fr\)/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.public-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.public-hero\s*\{[^}]*flex-direction:\s*column/);
  // Long Persian words and URLs wrap instead of widening the page.
  assert.match(css, /\.public-card h3\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.public-bio p\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test('creator profile — the public page loads its assets from the site root', () => {
  // /c/<slug> is a nested route: a relative `src/…` reference would resolve to
  // /c/src/… and 404, leaving the public page on its boot screen forever.
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)].map((match) => match[1]);
  assert.ok(scripts.length > 0);
  for (const src of scripts) assert.ok(src.startsWith('/'), src + ' must be root-absolute');
  const links = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
  for (const href of links) assert.ok(href.startsWith('/'), href + ' must be root-absolute');

  const build = fs.readFileSync(path.join(root, 'tools', 'build-frontend.mjs'), 'utf8');
  assert.ok(
    build.includes("'<script src=\"/assets/' + appAssetName + '\"></script>"),
    'the built page must reference its fingerprinted bundle from the site root'
  );
});
