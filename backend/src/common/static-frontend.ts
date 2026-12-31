import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { INestApplication } from '@nestjs/common';

/*
 * Optional single-process frontend for hosts without a reverse proxy.
 *
 * The shipped image serves the page from nginx and proxies `/api/` to this
 * process, so the browser only ever talks to one origin. A cPanel/LiteSpeed
 * host has no such proxy in front of a Passenger application: the application
 * receives every request for its domain. Mounting the built page here keeps the
 * single-origin layout — and therefore the session-cookie, CSRF and CSP
 * behaviour — identical to the image, instead of inventing a second origin.
 *
 * The layer is opt-in through CMEC_STATIC_ROOT. When it is empty (the image, the
 * tests, local API-only development) nothing is mounted and nginx keeps serving
 * the page exactly as before.
 */

/**
 * The page policy, directive for directive identical to `deploy/nginx.conf`.
 * `connect-src` is the only value that depends on the deployment and comes from
 * `deploy/csp.js`, the resolver the image, the frontend build and the preview
 * server already share, so the three can never drift apart.
 */
const PAGE_CSP_DIRECTIVES: Array<string | null> = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  null, // connect-src, filled from the resolver
  "frame-src 'self'",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
];

export function pageContentSecurityPolicy(connectSrc: string): string {
  return PAGE_CSP_DIRECTIVES.map((directive) => (directive === null ? connectSrc : directive)).join('; ');
}

/**
 * Indexation policy of the exam centre.
 *
 * exam.xdars.ir is an authenticated application, not a public site: every page
 * behind `/` is either a sign-in form or private data. The creator-profile
 * (`/c/<slug>`) and reset routes are also part of the application, not public
 * marketing pages. Every route must stay out of search results.
 *
 * Do not block crawling in robots.txt. A crawler blocked there cannot fetch a
 * page to read its X-Robots-Tag or robots meta directive, so an old indexed URL
 * can remain listed. Allow fetching, then noindex every page and API response:
 *
 *  - this rules file (served by this layer, nginx and the preview server);
 *  - `X-Robots-Tag: noindex, nofollow` on page and API responses
 *    (`pageSecurityHeaders`, `main.ts`, nginx);
 *  - `<meta name="robots">` in index.html as an additional page-level signal.
 *
 * `deploy/robots.txt` is the checked-in copy the static builds publish;
 * `tests/seo-indexation.test.js` fails if the policy sources drift apart.
 */
export const ROBOTS_TXT = 'User-agent: *\nAllow: /\n';

/** Headers for the /robots.txt response: plain text, cacheable, not indexed. */
export function robotsHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
    'X-Robots-Tag': 'noindex, nofollow'
  };
}

/**
 * Headers for a page response. HSTS is only sent over TLS: a permanent HSTS
 * header on a plain-http origin would lock the browser out of the site.
 *
 * `X-Robots-Tag` repeats the robots.txt verdict on every page (and on the
 * published assets this layer serves) so a crawler that reached the URL some
 * other way — a link, a redirect, a stale sitemap elsewhere — still drops it.
 */
export function pageSecurityHeaders(connectSrc: string, secure: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy': pageContentSecurityPolicy(connectSrc),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=()',
    'X-Robots-Tag': 'noindex, nofollow'
  };
  if (secure) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return headers;
}

/**
 * Cache policy for a published static file, decided from its own name.
 *
 * The production build names every asset whose content it hashes with a
 * 16-hex fingerprint (`app.<hash>.js`, `brand-logo.<hash>.png`). Such a URL can
 * never describe different bytes, so it is immutable for a year. Stylesheets
 * and fonts the build copies without a fingerprint keep the default
 * revalidating cache (`max-age=0` + ETag/Last-Modified), and the HTML is
 * `no-cache` so every release is discovered on the next visit.
 *
 * The decision is made from the resolved file path, never from the request
 * URL: a query string cannot change or bypass the policy.
 */
const FINGERPRINTED_ASSET = /\.[a-f0-9]{16}\.(?:js|mjs|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf)$/i;

export function staticFileCacheControl(filePath: string): string | null {
  const name = path.basename(String(filePath || ''));
  if (FINGERPRINTED_ASSET.test(name)) return 'public, max-age=31536000, immutable';
  if (/\.html?$/i.test(name)) return 'no-cache';
  return null;
}

export type StaticDecision = 'api' | 'deny' | 'file' | 'robots' | 'sitemap' | 'spa';

/**
 * What a request path means, mirroring the nginx locations:
 *  - `/api/…` and `/health` belong to the API and are never served as files;
 *  - `/src/styles/`, `/src/assets/` and `/src/vendor/` are public assets, the
 *    same three directories nginx publishes; everything else under `/src/` is
 *    source and answers 404, so no module can be fetched even if the uploaded
 *    tree accidentally contains it;
 *  - `/robots.txt` is generated from `ROBOTS_TXT` and `/sitemap.xml` answers
 *    404, so neither depends on the uploaded tree and neither can fall through
 *    to the page (an HTML document at /robots.txt is ignored by every crawler,
 *    and a 200 HTML page at /sitemap.xml would be a soft 404);
 *  - a path whose last segment has an extension is a file request;
 *  - anything else is a client route and gets the page.
 */
export function classifyStaticPath(rawUrl: string): StaticDecision {
  const pathname = String(rawUrl || '/').split('?')[0].split('#')[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return 'deny';
  }
  if (decoded.includes('\0')) return 'deny';
  if (/^\/api(\/|$)/.test(decoded) || decoded === '/health') return 'api';
  if (decoded === '/src' || decoded.startsWith('/src/')) {
    // The page's own stylesheet and the vendored KaTeX CSS + fonts live under
    // /src/vendor/, and the built page links them by that path; refusing it
    // served an unstyled page with no formula metrics.
    const publicAsset =
      decoded.startsWith('/src/styles/') ||
      decoded.startsWith('/src/assets/') ||
      decoded.startsWith('/src/vendor/');
    return publicAsset ? 'file' : 'deny';
  }
  if (decoded.split('/').includes('..')) return 'deny';
  if (decoded === '/robots.txt') return 'robots';
  // A private application publishes no sitemap. Answered explicitly so the
  // request cannot reach the SPA fallback and return the page with a 200.
  if (decoded === '/sitemap.xml') return 'sitemap';
  const lastSegment = decoded.split('/').pop() || '';
  return lastSegment.includes('.') ? 'file' : 'spa';
}

/**
 * `req.secure` honours the `TRUST_PROXY` setting, so a forged
 * `X-Forwarded-Proto` header cannot turn on HSTS by itself. Behind LiteSpeed set
 * `TRUST_PROXY=1` (also required for correct rate-limiting keys).
 */
export function isSecureRequest(req: any): boolean {
  return Boolean(req && req.secure);
}

function sendNotFound(res: any): void {
  res.status(404).type('text/plain; charset=utf-8').send('Not found');
}

export interface StaticFrontendOptions {
  /** Absolute path of the built page directory (CMEC_STATIC_ROOT). */
  root: string;
  /** Repository root, where deploy/csp.js lives. */
  repoRoot: string;
}

/**
 * Mounts the built page in front of the API middleware stack.
 *
 * It must run before helmet and the body parsers: helmet's API policy
 * (`default-src 'none'`) would otherwise be sent alongside the page policy and
 * the browser would enforce the intersection of both, blocking the page.
 */
export function installStaticFrontend(app: INestApplication, options: StaticFrontendOptions): void {
  const root = path.resolve(options.root);
  const indexFile = path.join(root, 'index.html');
  if (!fs.existsSync(indexFile)) {
    throw new Error(
      `CMEC_STATIC_ROOT does not contain index.html (${indexFile}). Run the production frontend build first (deploy/cpanel/build.sh).`
    );
  }
  const resolverPath = path.join(path.resolve(options.repoRoot), 'deploy', 'csp.js');
  if (!fs.existsSync(resolverPath)) {
    throw new Error(`deploy/csp.js is missing at ${resolverPath}; the page policy cannot be resolved.`);
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const csp = require(resolverPath);
  // Validates CMEC_API_ORIGIN / CMEC_API_BASE and the data-api-base the page was
  // built with. A page whose own policy blocks its API stops the process here
  // instead of serving a broken sign-in.
  const deployment = csp.resolveDeployment(process.env, { pageHtml: fs.readFileSync(indexFile, 'utf8') });
  deployment.warnings.forEach((warning: string) => process.stderr.write('warning: ' + warning + '\n'));

  const files = express.static(root, {
    index: ['index.html'],
    dotfiles: 'ignore',
    fallthrough: true,
    redirect: false,
    // The cache policy is applied here, on the response this process actually
    // sends. Passenger/LiteSpeed forwards the request to the application (the
    // production responses carry Express's own `x-powered-by`), so a web-server
    // rules file such as an `.htaccess` is never consulted for these files.
    setHeaders: (res: any, filePath: string) => {
      const cacheControl = staticFileCacheControl(filePath);
      if (cacheControl) res.setHeader('Cache-Control', cacheControl);
    }
  });

  app.use((req: any, res: any, next: any) => {
    const decision = classifyStaticPath(req.url || '/');
    if (decision === 'api') {
      // This layer runs before Nest's global API middleware on cPanel. Set
      // the same noindex header before handing the request to the API; the
      // main.ts middleware remains the fallback when this layer is not mounted.
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return next();
    }
    if (decision === 'deny') {
      sendNotFound(res);
      return undefined;
    }
    if (decision === 'robots') {
      // Generated rather than read from the published tree: the rules are the
      // same on every release, and a host whose public/ predates this change
      // still answers a valid file instead of falling back to the page.
      for (const [name, value] of Object.entries(robotsHeaders())) res.setHeader(name, value);
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      res.status(200).send(ROBOTS_TXT);
      return undefined;
    }
    if (decision === 'sitemap') {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      sendNotFound(res);
      return undefined;
    }
    for (const [name, value] of Object.entries(pageSecurityHeaders(deployment.connectSrc, isSecureRequest(req)))) {
      res.setHeader(name, value);
    }
    if (decision === 'spa') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      // The page itself is never cached, so a new release is picked up on the
      // next request; the bundle keeps its own validator-based caching.
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(indexFile, (error: any) => {
        if (error) next(error);
      });
    }
    return files(req, res, () => sendNotFound(res));
  });
}
