#!/usr/bin/env node
/*
 * Production frontend assembly. Source modules remain in the repository for
 * development, but production serves one combined, minified asset. This is
 * friction, not DRM: browser code can always be inspected by a determined user.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { minify } from 'terser';

// One resolver for the page base and the CSP: a CMEC_API_BASE whose origin is
// not listed in CMEC_API_ORIGIN fails the build instead of shipping a page
// whose own policy blocks every API call. Both empty → single-origin image.
const require = createRequire(import.meta.url);
const { buildApiBaseAttribute } = require('../deploy/csp.js');

const root = process.cwd();
const htmlPath = path.join(root, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const apiBaseAttribute = buildApiBaseAttribute(process.env);
const sources = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((match) => match[1]);
if (!sources.length) throw new Error('No frontend scripts found in index.html');
const outputDir = path.join(root, 'public');
const assetDir = path.join(outputDir, 'assets');
fs.rmSync(outputDir, { recursive: true, force: true });
fs.mkdirSync(assetDir, { recursive: true });
const bundle = sources.map((source) => {
  const absolute = path.join(root, source);
  if (!fs.existsSync(absolute)) throw new Error('Missing frontend module: ' + source);
  const code = fs.readFileSync(absolute, 'utf8');
  if (code.includes('</script>')) throw new Error('Unsafe closing script tag in ' + source);
  return '\n/* ' + source.replaceAll('*/', '') + ' */\n' + code;
}).join('\n;\n');
/*
 * Minify with terser's safe defaults only: whitespace/comment removal, the
 * default compression passes and local-variable mangling. `unsafe`,
 * `unsafe_comps`, `pure_funcs` and top-level mangling are deliberately never
 * enabled, so module order, the globals shared between modules (CM, window)
 * and browser behaviour stay exactly as written. No source map is generated,
 * so none can leak into the published asset.
 */
const minified = await minify(bundle, {
  compress: { toplevel: false },
  mangle: { toplevel: false },
  format: { comments: false },
  sourceMap: false
});
if (!minified.code) throw new Error('Terser produced no output for public/assets/app.js');
fs.writeFileSync(path.join(assetDir, 'app.js'), minified.code, 'utf8');
// The public page references only the combined asset, never the source modules.
// `data-api-base` is added only when the build targets a separate API origin.
const publicHtml = html
  .replace(/<script src="[^"]+"><\/script>\s*/g, '')
  // Root-absolute so a nested route (/c/<slug>) still resolves the bundle.
  .replace('</body>', '<script src="/assets/app.js"></script>\n</body>')
  .replace(/<html([^>]*)>/, (tag, attributes) => '<html' + attributes + apiBaseAttribute + '>');
fs.writeFileSync(path.join(outputDir, 'index.html'), publicHtml, 'utf8');
const publicSourceDir = path.join(outputDir, 'src');
fs.mkdirSync(publicSourceDir, { recursive: true });
fs.cpSync(path.join(root, 'src', 'styles'), path.join(publicSourceDir, 'styles'), { recursive: true });
fs.cpSync(path.join(root, 'src', 'assets'), path.join(publicSourceDir, 'assets'), { recursive: true });
process.stdout.write(
  'Built public frontend: ' + sources.length + ' modules -> public/assets/app.js (' +
  bundle.length + ' -> ' + minified.code.length + ' bytes)\n'
);
