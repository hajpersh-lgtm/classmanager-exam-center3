#!/usr/bin/env node
/*
 * Builds the standalone single-file HTML artifact by inlining the stylesheet
 * and the plain-script modules (no bundler, no dependencies).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionSource = fs.readFileSync(path.join(root, 'src', 'core', 'version.js'), 'utf8');
const versionMatch = versionSource.match(/CM\.VERSION\s*=\s*'([^']+)'/);
if (!versionMatch) throw new Error('CM.VERSION not found in src/core/version.js');
const version = versionMatch[1];
if (version !== pkg.version) {
  throw new Error('Version mismatch: package.json ' + pkg.version + ' vs src/core/version.js ' + version);
}

let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (match, href) => {
  const cssPath = path.join(root, href);
  // Locally bundled fonts become data URIs so the standalone file needs no server.
  // Locally bundled fonts become data URIs so the standalone file needs no
  // server. Quoted and unquoted url() forms both occur: app.css quotes its
  // fonts, the vendored KaTeX stylesheet does not.
  const css = fs.readFileSync(cssPath, 'utf8').replace(/url\((["']?)([^"')]+\.woff2)\1\)/g, (ref, quote, rel) => {
    const font = fs.readFileSync(path.join(path.dirname(cssPath), rel));
    return 'url("data:font/woff2;base64,' + font.toString('base64') + '")';
  });
  return '<style>\n' + css + '\n</style>';
});

// Attributes are allowed: index.html marks its local-preview-only modules with
// `data-local-preview`, and this artifact keeps every one of them — the local
// workspace is the product of the standalone file. The production build is the
// one that leaves them out (tools/production-bundle.mjs).
const scriptPattern = /<script src="([^"]+)"[^>]*><\/script>/g;
const scripts = [];
html = html.replace(scriptPattern, (match, src) => {
  scripts.push(src);
  const js = fs.readFileSync(path.join(root, src), 'utf8');
  if (js.includes('</script>')) throw new Error('Inline script contains a closing script tag: ' + src);
  return '<script>\n/* ==== ' + src + ' ==== */\n' + js + '\n</script>';
});

if (!scripts.length) throw new Error('No scripts found to inline.');
// The offline artifact is where the local workspace belongs, so the module that
// starts it must be inlined here — the mirror image of the production build
// leaving every marked module out.
if (!scripts.includes('/src/ui/local-preview.js')) {
  throw new Error('The standalone build must keep src/ui/local-preview.js');
}

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist', 'Xdars_v' + version + '.html');
fs.writeFileSync(out, html, 'utf8');

const stats = fs.statSync(out);
process.stdout.write('Built ' + path.relative(root, out) + ' (' + Math.round(stats.size / 1024) + ' KB, ' + scripts.length + ' modules)\n');
