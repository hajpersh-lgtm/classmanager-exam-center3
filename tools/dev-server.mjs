#!/usr/bin/env node
/*
 * Minimal static development server (no dependencies).
 * Serves the repository on 0.0.0.0:PORT with no-cache headers so source edits
 * are visible on the next request. Used by the sandbox preview and locally.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Same resolver the production entrypoint and the frontend build use, so the
// preview policy and the shipped policy cannot drift apart.
const require = createRequire(import.meta.url);
const csp = require('../deploy/csp.js');

let deployment;
try {
  deployment = csp.resolveDeployment(process.env);
} catch (err) {
  process.stderr.write('CSP configuration error: ' + (err && err.message ? err.message : String(err)) + '\n');
  process.exit(1);
}

const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const port = Number(process.env.PORT || process.argv[3] || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const normalized = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const target = path.join(root, normalized);
  if (!target.startsWith(root)) return null;
  return target;
}

/**
 * The same page-level policy the production nginx config sends, minus
 * `frame-ancestors`: the sandbox preview embeds this page in a cross-origin
 * iframe, so framing is left to the preview proxy here.
 *
 * `connect-src` comes from deploy/csp.js: `'self'` only unless a validated
 * CMEC_API_ORIGIN is configured, so a preview with the same-origin /api proxy
 * sends exactly the same policy as the production image.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  deployment.connectSrc,
  "frame-src 'self'",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

const apiTarget = process.env.CMEC_API_TARGET ? new URL(process.env.CMEC_API_TARGET) : null;

/**
 * Same-origin API proxy: the browser talks to /api/v1 on this origin, so
 * session cookies stay first-party. Enabled only when CMEC_API_TARGET is set.
 */
function proxy(req, res) {
  const upstream = http.request(
    {
      host: apiTarget.hostname,
      port: apiTarget.port || 80,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: apiTarget.host }
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    }
  );
  upstream.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'BAD_GATEWAY', message: 'سرویس API در دسترس نیست.' } }));
  });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  if (apiTarget && (req.url.startsWith('/api/') || req.url === '/health')) {
    return proxy(req, res);
  }
  // The exam centre is an authenticated application, so the preview answers the
  // same rules file and the same noindex header as the deployed host: what a
  // crawler — or a curl check — sees here is what production sends. The rules
  // live in deploy/robots.txt, the file the production build publishes and the
  // single-process layer generates.
  if (String(req.url || '').split('?')[0] === '/robots.txt') {
    let rules;
    try {
      rules = fs.readFileSync(path.join(root, 'deploy', 'robots.txt'));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Robots-Tag': 'noindex, nofollow'
    });
    res.end(rules);
    return;
  }
  let target = safePath(req.url || '/');
  if (!target) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  try {
    // Public client routes that are served the same page as / and rendered by
    // the SPA without a session: a creator page (/c/<slug>) and the teacher
    // password-recovery page (/reset#token=…; the fragment never reaches the
    // server, so only the path is matched). Production nginx and the
    // single-process static layer already fall back to index.html for any
    // client route, so the preview matches what is deployed.
    if (/^\/(?:c\/[^/]+|reset)\/?$/.test(String(req.url || '').split('?')[0])) {
      target = path.join(root, 'index.html');
    }
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
    if (!fs.existsSync(target)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not found');
      return;
    }
    const body = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Same indexation verdict as the deployed host (see deploy/nginx.conf and
      // backend/src/common/static-frontend.ts): nothing here is a search result.
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy': CONTENT_SECURITY_POLICY
    });
    res.end(body);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal error');
  }
});

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`Xdars dev server on http://0.0.0.0:${port} (root: ${root})\n`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
