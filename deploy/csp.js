#!/usr/bin/env node
'use strict';
/*
 * Page-level CSP `connect-src` for the frontend.
 *
 * The page talks to its API with `fetch` (see src/core/api.js), so the only
 * directive a separate API origin has to appear in is `connect-src`. The
 * shipped image serves the page and the API from one origin (nginx proxies
 * `/api/`), where `connect-src 'self'` is enough. A two-subdomain deployment
 * (page on https://exam.xdars.ir, API on https://api.exam.xdars.ir) needs that
 * one origin added, and nothing else in the policy may change.
 *
 * One resolver serves all three consumers so the policy cannot drift:
 *   - deploy/start.sh   renders deploy/nginx.conf before nginx starts
 *   - tools/dev-server.mjs   sends the same policy in the preview
 *   - tools/build-frontend.mjs   bakes `data-api-base` into the built page
 *
 * Inputs:
 *   CMEC_API_ORIGIN  comma-separated API origin(s) allowed in connect-src.
 *                    https only (http only for loopback), bare origin, no
 *                    path, no wildcard.
 *   CMEC_API_BASE    API base URL the client uses, e.g.
 *                    https://api.exam.xdars.ir/api/v1 (or a relative path).
 *                    Its origin must be listed in CMEC_API_ORIGIN.
 *
 * Anything that would widen the policy (a wildcard, a non-https origin, a
 * source expression with CSP syntax in it) is rejected with a message instead
 * of being rendered.
 */

const DEFAULT_API_BASE = '/api/v1';

/** Directive name the nginx template carries; replaced at container start. */
const CONNECT_SRC_PLACEHOLDER = '__CMEC_CONNECT_SRC__';

/** Characters that would break out of a CSP source list or an HTML attribute. */
const UNSAFE_CSP_CHARS = /[\s;,'"`\\<>]/;
const UNSAFE_ATTRIBUTE_CHARS = /[\s"'`<>&\\]/;
/** A rendered directive may hold `'self'` and spaces, but never CSP syntax. */
const UNSAFE_HEADER_CHARS = /[;"`\\<>\r\n]/;

class CspConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CspConfigError';
  }
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function transportIsAllowed(url) {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

/**
 * Validates one `CMEC_API_ORIGIN` entry and returns its normalized origin.
 * A wildcard, a non-https host, a path, a query, a fragment, credentials or a
 * default port spelled out are all refused: none of them can be rendered into
 * `connect-src` without either widening the policy or silently not matching.
 */
function normalizeApiOrigin(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) throw new CspConfigError('CMEC_API_ORIGIN contains an empty entry');
  if (value.includes('*')) {
    throw new CspConfigError('CMEC_API_ORIGIN must not contain a wildcard: ' + value);
  }
  if (UNSAFE_CSP_CHARS.test(value)) {
    throw new CspConfigError('CMEC_API_ORIGIN contains characters that are not allowed in a CSP source: ' + value);
  }
  let url;
  try {
    url = new URL(value);
  } catch (err) {
    throw new CspConfigError('CMEC_API_ORIGIN is not an absolute origin: ' + value);
  }
  if (!transportIsAllowed(url)) {
    throw new CspConfigError('CMEC_API_ORIGIN must be an https origin (http is only accepted for loopback): ' + value);
  }
  if (url.username || url.password) {
    throw new CspConfigError('CMEC_API_ORIGIN must not carry credentials: ' + value);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new CspConfigError('CMEC_API_ORIGIN must be a bare origin without a path, query or fragment: ' + value);
  }
  if (url.origin !== value) {
    throw new CspConfigError('CMEC_API_ORIGIN must be written exactly as its origin (no default port, no trailing slash): ' + value);
  }
  return url.origin;
}

function parseApiOrigins(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return [];
  return Array.from(new Set(value.split(',').map((entry) => normalizeApiOrigin(entry))));
}

/**
 * Validates the API base the client uses. A relative path stays same-origin; an
 * absolute URL must be https (loopback http for local work) and is returned
 * without a trailing slash, exactly as `src/core/api.js` normalizes it.
 */
function normalizeApiBase(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (UNSAFE_ATTRIBUTE_CHARS.test(value)) {
    throw new CspConfigError('CMEC_API_BASE contains characters that are not allowed in a URL or HTML attribute: ' + value);
  }
  if (value.startsWith('/')) {
    if (value.startsWith('//')) {
      throw new CspConfigError('CMEC_API_BASE must be a path or an absolute https URL, not a scheme-relative URL: ' + value);
    }
    if (value.includes('..')) {
      throw new CspConfigError('CMEC_API_BASE must not contain "..": ' + value);
    }
    return value.replace(/\/+$/, '') || DEFAULT_API_BASE;
  }
  let url;
  try {
    url = new URL(value);
  } catch (err) {
    throw new CspConfigError('CMEC_API_BASE is neither a path nor an absolute URL: ' + value);
  }
  if (!transportIsAllowed(url)) {
    throw new CspConfigError('CMEC_API_BASE must use https (http is only accepted for loopback): ' + value);
  }
  if (url.username || url.password) {
    throw new CspConfigError('CMEC_API_BASE must not carry credentials: ' + value);
  }
  if (url.search || url.hash) {
    throw new CspConfigError('CMEC_API_BASE must not carry a query or fragment: ' + value);
  }
  return value.replace(/\/+$/, '');
}

/** The `data-api-base` the built page carries, or '' when it carries none. */
function readDataApiBase(html) {
  const match = /<html\b[^>]*\sdata-api-base="([^"]*)"/i.exec(String(html || ''));
  return match ? match[1] : '';
}

/** `connect-src 'self'` plus the validated API origins, in a stable order. */
function connectSrcDirective(origins) {
  const list = (Array.isArray(origins) ? origins : []).filter(Boolean);
  return ["connect-src 'self'"].concat(list).join(' ');
}

/**
 * Resolves the deployment once, for every consumer.
 *
 * `options.pageHtml` is the built page (the production image passes it) so the
 * `data-api-base` it carries and the CSP are checked against each other: a base
 * whose origin is not listed in `CMEC_API_ORIGIN` would be blocked by the page
 * policy, and that is a startup error, not a silent broken sign-in.
 */
function resolveDeployment(env, options) {
  const source = env || {};
  const opts = options || {};
  const origins = parseApiOrigins(source.CMEC_API_ORIGIN);
  const configuredBase = normalizeApiBase(source.CMEC_API_BASE);
  const pageBase = normalizeApiBase(readDataApiBase(opts.pageHtml));
  const warnings = [];

  if (configuredBase && pageBase && configuredBase !== pageBase) {
    throw new CspConfigError(
      'CMEC_API_BASE (' + configuredBase + ') does not match the data-api-base the page was built with (' +
        pageBase + '); rebuild the frontend with the same value.'
    );
  }

  const apiBase = configuredBase || pageBase;
  if (apiBase && !apiBase.startsWith('/')) {
    const origin = new URL(apiBase).origin;
    if (!origins.includes(origin)) {
      throw new CspConfigError(
        'the API base ' + apiBase + ' uses origin ' + origin + ', which is not listed in CMEC_API_ORIGIN; ' +
          'the page CSP would block every API call. Add ' + origin + ' to CMEC_API_ORIGIN.'
      );
    }
  }

  if (origins.length && !apiBase) {
    warnings.push(
      'CMEC_API_ORIGIN is set but no API base is configured for the page (CMEC_API_BASE or data-api-base); ' +
        'the page will call the API on its own origin.'
    );
  }

  const connectSrc = connectSrcDirective(origins);
  if (connectSrc.includes('*')) {
    throw new CspConfigError('the resolved connect-src must never contain a wildcard: ' + connectSrc);
  }

  return { origins: origins, apiBase: apiBase, connectSrc: connectSrc, warnings: warnings };
}

/** Renders the nginx template: only the connect-src directive is substituted. */
function renderNginxConfig(template, deployment) {
  const text = String(template == null ? '' : template);
  if (!text.includes(CONNECT_SRC_PLACEHOLDER)) {
    throw new CspConfigError('the nginx template does not contain ' + CONNECT_SRC_PLACEHOLDER);
  }
  if (!deployment || typeof deployment.connectSrc !== 'string' || !deployment.connectSrc) {
    throw new CspConfigError('a resolved deployment is required to render the nginx template');
  }
  if (UNSAFE_HEADER_CHARS.test(deployment.connectSrc)) {
    throw new CspConfigError('the resolved connect-src contains characters that are not allowed in a header: ' + deployment.connectSrc);
  }
  return text.split(CONNECT_SRC_PLACEHOLDER).join(deployment.connectSrc);
}

/**
 * The `data-api-base` attribute the production build adds to `<html>`, so the
 * client base and the CSP come from the same validated pair. Empty when the
 * build runs for the single-origin image.
 */
function buildApiBaseAttribute(env) {
  const source = env || {};
  const apiBase = normalizeApiBase(source.CMEC_API_BASE);
  if (!apiBase) return '';
  if (!apiBase.startsWith('/')) {
    const origins = parseApiOrigins(source.CMEC_API_ORIGIN);
    const origin = new URL(apiBase).origin;
    if (!origins.includes(origin)) {
      throw new CspConfigError(
        'CMEC_API_ORIGIN must list ' + origin + ' (the origin of CMEC_API_BASE) so the page CSP allows the API call.'
      );
    }
  }
  return ' data-api-base="' + apiBase + '"';
}

function renderNginxCli(argv) {
  const fs = require('node:fs');
  const [command, templatePath, outputPath, htmlPath] = argv;
  if (command !== 'render-nginx' || !templatePath || !outputPath) {
    process.stderr.write('usage: node deploy/csp.js render-nginx <template> <output> [built-index.html]\n');
    return 2;
  }
  try {
    const pageHtml = htmlPath && fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
    const deployment = resolveDeployment(process.env, { pageHtml: pageHtml });
    const rendered = renderNginxConfig(fs.readFileSync(templatePath, 'utf8'), deployment);
    fs.writeFileSync(outputPath, rendered, 'utf8');
    deployment.warnings.forEach((warning) => process.stderr.write('warning: ' + warning + '\n'));
    process.stdout.write(
      'page CSP rendered: ' + deployment.connectSrc + ' (api base: ' + (deployment.apiBase || 'same-origin') + ')\n'
    );
    return 0;
  } catch (err) {
    process.stderr.write('CSP configuration error: ' + (err && err.message ? err.message : String(err)) + '\n');
    return 1;
  }
}

module.exports = {
  CspConfigError: CspConfigError,
  CONNECT_SRC_PLACEHOLDER: CONNECT_SRC_PLACEHOLDER,
  DEFAULT_API_BASE: DEFAULT_API_BASE,
  normalizeApiOrigin: normalizeApiOrigin,
  normalizeApiBase: normalizeApiBase,
  parseApiOrigins: parseApiOrigins,
  connectSrcDirective: connectSrcDirective,
  readDataApiBase: readDataApiBase,
  resolveDeployment: resolveDeployment,
  renderNginxConfig: renderNginxConfig,
  buildApiBaseAttribute: buildApiBaseAttribute
};

if (require.main === module) {
  process.exitCode = renderNginxCli(process.argv.slice(2));
}
