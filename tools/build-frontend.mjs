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
import { createHash } from 'node:crypto';
import { assignsLocalPreviewStarter, externalizeBrandPngDataUris, findLocalPreviewLeaks, selectProductionSources } from './production-bundle.mjs';

// One resolver for the page base and the CSP: a CMEC_API_BASE whose origin is
// not listed in CMEC_API_ORIGIN fails the build instead of shipping a page
// whose own policy blocks every API call. Both empty → single-origin image.
const require = createRequire(import.meta.url);
const { buildApiBaseAttribute } = require('../deploy/csp.js');

const root = process.cwd();
const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const htmlPath = path.join(root, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const apiBaseAttribute = buildApiBaseAttribute(process.env);
// A `data-early-recovery` script must run before the page loads anything else
// (it strips the recovery token from the URL fragment), so it is published as
// its own small asset and keeps its place in <head> instead of being folded
// into the bundle that runs at the end of <body>.
const earlySources = [...html.matchAll(/<script src="([^"]+)" data-early-recovery><\/script>/g)].map((match) => match[1]);
const bundledHtml = html.replace(/<script src="[^"]+" data-early-recovery><\/script>\s*/g, '');
// Every module index.html marks `data-local-preview` is left out of the bundle:
// the client-only demonstration workspace and its browser-local data layer are
// not published at all, so no DOM attribute or console call can re-open them.
const { selected: sources, excluded: localPreviewSources } = selectProductionSources(bundledHtml);
if (!sources.length) throw new Error('No frontend scripts found in index.html');
if (!localPreviewSources.length) {
  throw new Error('index.html marks no data-local-preview module; the production separation would silently disappear');
}
const outputDir = path.join(root, 'public');
const assetDir = path.join(outputDir, 'assets');
fs.rmSync(outputDir, { recursive: true, force: true });
fs.mkdirSync(assetDir, { recursive: true });
// Passenger/LiteSpeed answers a request for an existing file in public/ itself,
// so the immutable cache policy for the fingerprinted assets has to be part of
// the published tree. It goes in the assets directory, never in public/.htaccess:
// that path is the cPanel/Passenger-managed file, and replacing it stops the
// application from starting.
const publicAssetsHtaccess = path.join(root, 'deploy', 'cpanel', 'public-assets.htaccess');
if (!fs.existsSync(publicAssetsHtaccess)) {
  throw new Error('deploy/cpanel/public-assets.htaccess is missing; static asset caching cannot be configured');
}
fs.copyFileSync(publicAssetsHtaccess, path.join(assetDir, '.htaccess'));
const bundle = sources.map((source) => {
  const absolute = path.join(root, source);
  if (!fs.existsSync(absolute)) throw new Error('Missing frontend module: ' + source);
  let code = fs.readFileSync(absolute, 'utf8');
  if (source === '/src/ui/brand.js') {
    // Keep the offline single-file build self-contained, but move the same
    // official PNG bytes out of the production JavaScript payload.
    const externalized = externalizeBrandPngDataUris(code);
    externalized.assets.forEach((asset) => {
      fs.writeFileSync(path.join(assetDir, asset.filename), asset.bytes);
    });
    code = externalized.code;
  }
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
if (!minified.code) throw new Error('Terser produced no output for public frontend bundle');
// The published asset is checked, not assumed: a marked module that leaked back
// into the bundle brings its API names with it, and the build refuses to ship.
const leakedMarkers = findLocalPreviewLeaks(minified.code);
if (leakedMarkers.length) {
  throw new Error('The production bundle still carries local-preview code: ' + leakedMarkers.join(', '));
}
if (assignsLocalPreviewStarter(minified.code)) {
  throw new Error('The production bundle assigns the local-preview starter');
}
if (minified.code.includes('data:image/png;base64,')) {
  throw new Error('The production JavaScript still embeds a PNG data URI.');
}
const appAssetName = 'app.' + fingerprint(minified.code) + '.js';
fs.writeFileSync(path.join(assetDir, appAssetName), minified.code, 'utf8');
const earlyAssets = [];
for (const source of earlySources) {
  const absolute = path.join(root, source);
  if (!fs.existsSync(absolute)) throw new Error('Missing frontend module: ' + source);
  const code = fs.readFileSync(absolute, 'utf8');
  if (code.includes('</script>')) throw new Error('Unsafe closing script tag in ' + source);
  const early = await minify(code, {
    compress: { toplevel: false },
    mangle: { toplevel: false },
    format: { comments: false },
    sourceMap: false
  });
  if (!early.code) throw new Error('Terser produced no output for ' + source);
  const sourceName = path.basename(source);
  const extension = path.extname(sourceName);
  const baseName = path.basename(sourceName, extension);
  const name = baseName + '.' + fingerprint(early.code) + extension;
  fs.writeFileSync(path.join(assetDir, name), early.code, 'utf8');
  earlyAssets.push({ source, name });
}
// The public page references only the combined asset, never the source modules.
// `data-api-base` is added only when the build targets a separate API origin.
//
// `data-runtime="server"` is always added: it is what closes the client-only
// demonstration workspace ("local offline preview") on the deployed site. The
// standalone single-file build (build.mjs) never carries it, so the offline
// artifact keeps that workspace. See src/core/runtime.js.
// Every source tag goes, marked or not; the early-recovery tag stays because it
// is rewritten below to its own published asset.
let publicHtml = html
  .replace(/<script src="([^"]+)"([^>]*)><\/script>\s*/g, (tag, _source, attributes) =>
    String(attributes).includes('data-early-recovery') ? tag : ''
  )
  // Root-absolute so a nested route (/c/<slug>) still resolves the bundle.
  .replace('</body>', '<script src="/assets/' + appAssetName + '"></script>\n</body>')
  .replace(/<html([^>]*)>/, (tag, attributes) => '<html' + attributes + ' data-runtime="server"' + apiBaseAttribute + '>');
// The early asset keeps its own tag in <head>, ahead of every other resource.
for (const asset of earlyAssets) {
  publicHtml = publicHtml.replace(
    '<script src="' + asset.source + '" data-early-recovery></script>',
    '<script src="/assets/' + asset.name + '"></script>'
  );
}
// The page deliberately carries no font preload: on a throttled mobile profile
// the preload competed with the critical stylesheet and bundle and cost first
// paint without improving LCP, so the font is discovered from its @font-face in
// app.css instead. The missing-stylesheet check below still guarantees the page
// it links is published.
// A served page without the flag would silently re-open the client-only
// workspace, so the build refuses to emit one.
if (!/data-runtime="server"/.test(publicHtml)) {
  throw new Error('the production page is missing data-runtime="server"');
}
// The published page must not load a local-preview module either (the page
// comment that documents the marker is not a script tag and stays).
if (/<script[^>]*data-local-preview/.test(publicHtml)) {
  throw new Error('the production page still loads a data-local-preview module');
}
fs.writeFileSync(path.join(outputDir, 'index.html'), publicHtml, 'utf8');
// The exam centre is an authenticated application, so the published tree closes
// the whole host to crawlers. The rules live in one checked-in file that the
// single-process layer (backend/src/common/static-frontend.ts) and the preview
// server serve as well; nginx serves this copy through its `try_files` fallback,
// which is why it has to exist as a real file rather than as a header alone.
// A missing source file fails the build: publishing the page without it would
// leave /robots.txt to the SPA fallback, and crawlers ignore an HTML robots.txt.
const robotsSource = path.join(root, 'deploy', 'robots.txt');
if (!fs.existsSync(robotsSource)) throw new Error('deploy/robots.txt is missing; /robots.txt cannot be published');
fs.copyFileSync(robotsSource, path.join(outputDir, 'robots.txt'));
const publicSourceDir = path.join(outputDir, 'src');
fs.mkdirSync(publicSourceDir, { recursive: true });
fs.cpSync(path.join(root, 'src', 'styles'), path.join(publicSourceDir, 'styles'), { recursive: true });
fs.cpSync(path.join(root, 'src', 'assets'), path.join(publicSourceDir, 'assets'), { recursive: true });
// The vendored KaTeX stylesheet stays a stylesheet link (its JavaScript is
// already in the bundle), so the public tree must carry that CSS and the woff2
// fonts it points at — otherwise the published page typesets formulas without
// their fonts and metrics. Same path the page requests.
const vendorDir = path.join(publicSourceDir, 'vendor', 'katex');
fs.mkdirSync(vendorDir, { recursive: true });
fs.copyFileSync(path.join(root, 'src', 'vendor', 'katex', 'katex.min.css'), path.join(vendorDir, 'katex.min.css'));
fs.cpSync(path.join(root, 'src', 'vendor', 'katex', 'fonts'), path.join(vendorDir, 'fonts'), { recursive: true });
// A stylesheet the page asks for but the public tree lacks would ship a broken
// page, so the build refuses instead of publishing it.
const missingStylesheets = [...publicHtml.matchAll(/<link rel="stylesheet" href="(\/[^"]+)"/g)]
  .map((match) => match[1])
  .filter((href) => !fs.existsSync(path.join(outputDir, href)));
if (missingStylesheets.length) {
  throw new Error('Stylesheet missing from the public tree: ' + missingStylesheets.join(', '));
}
process.stdout.write(
  'Built public frontend: ' + sources.length + ' modules -> public/assets/' + appAssetName + ' (' +
  bundle.length + ' -> ' + minified.code.length + ' bytes)\n'
);
