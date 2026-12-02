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

let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (match, href) => {
  const css = fs.readFileSync(path.join(root, href), 'utf8');
  return '<style>\n' + css + '\n</style>';
});

const scriptPattern = /<script src="([^"]+)"><\/script>/g;
const scripts = [];
html = html.replace(scriptPattern, (match, src) => {
  scripts.push(src);
  const js = fs.readFileSync(path.join(root, src), 'utf8');
  if (js.includes('</script>')) throw new Error('Inline script contains a closing script tag: ' + src);
  return '<script>\n/* ==== ' + src + ' ==== */\n' + js + '\n</script>';
});

if (!scripts.length) throw new Error('No scripts found to inline.');

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist', 'ClassManager_Exam_Center_v' + pkg.version + '.html');
fs.writeFileSync(out, html, 'utf8');

const stats = fs.statSync(out);
process.stdout.write('Built ' + path.relative(root, out) + ' (' + Math.round(stats.size / 1024) + ' KB, ' + scripts.length + ' modules)\n');
