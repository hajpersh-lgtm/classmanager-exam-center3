'use strict';
/*
 * Page CSP `connect-src` for a two-subdomain deployment.
 *
 * The page policy must stay strict; the only thing a separate API origin may
 * change is one source expression in `connect-src`. These tests exercise the
 * resolver, the nginx rendering and the production wiring (entrypoint,
 * Dockerfile, preview server, frontend build) that all consume it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const C = require('../deploy/csp.js');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const nginxTemplate = read('deploy/nginx.conf');

const API_ORIGIN = 'https://api.exam.xdars.ir';
const PAGE_ORIGIN = 'https://exam.xdars.ir';
const API_BASE = API_ORIGIN + '/api/v1';

function render(env, pageHtml) {
  return C.renderNginxConfig(nginxTemplate, C.resolveDeployment(env, { pageHtml: pageHtml }));
}

/** The CSP header value nginx would send after rendering. */
function cspHeader(rendered) {
  const match = /add_header Content-Security-Policy "([^"]+)" always;/.exec(rendered);
  assert.ok(match, 'the rendered config must still send one CSP header');
  return match[1];
}

function directives(policy) {
  return policy.split(';').map((part) => part.trim());
}

test('with no API origin the policy is exactly the previous same-origin policy', () => {
  const deployment = C.resolveDeployment({});
  assert.deepEqual(deployment.origins, []);
  assert.equal(deployment.connectSrc, "connect-src 'self'");

  const policy = cspHeader(render({}));
  assert.equal(directives(policy).filter((d) => d.startsWith('connect-src')).length, 1);
  assert.ok(directives(policy).includes("connect-src 'self'"));
  assert.ok(directives(policy).includes("default-src 'self'"));
  assert.ok(directives(policy).includes("script-src 'self'"));
  assert.ok(directives(policy).includes("object-src 'none'"));
  assert.ok(directives(policy).includes("base-uri 'self'"));
  assert.ok(directives(policy).includes("form-action 'self'"));
  assert.ok(directives(policy).includes("frame-ancestors 'self'"));
  assert.equal(policy.includes('*'), false, 'the default policy must never contain a wildcard');
  // The template keeps the previous strict prefix unchanged.
  assert.match(nginxTemplate, /add_header Content-Security-Policy "default-src 'self'; script-src 'self';/);
});

test('an allowed API origin is added to connect-src and nothing else changes', () => {
  const rendered = render({ CMEC_API_ORIGIN: API_ORIGIN, CMEC_API_BASE: API_BASE });
  const policy = cspHeader(rendered);
  assert.ok(
    directives(policy).includes("connect-src 'self' " + API_ORIGIN),
    'the API origin must be a connect-src source: ' + policy
  );
  assert.equal(policy.includes('*'), false);

  // Every other directive is byte-identical to the same-origin policy.
  const before = directives(cspHeader(render({})));
  const after = directives(policy);
  assert.equal(after.length, before.length, 'no directive may be added or dropped');
  for (let i = 0; i < before.length; i += 1) {
    if (before[i].startsWith('connect-src')) continue;
    assert.equal(after[i], before[i], 'directive ' + before[i] + ' must stay unchanged');
  }
  assert.equal(policy.split('connect-src').length - 1, 1, 'connect-src must appear once');

  // The page base and the policy agree, and the built page is told about it.
  assert.equal(C.resolveDeployment({ CMEC_API_ORIGIN: API_ORIGIN, CMEC_API_BASE: API_BASE }).apiBase, API_BASE);
});

test('a wildcard, a non-https origin, a path or an injected directive is refused', () => {
  const rejected = [
    '*',
    'https://*',
    'https://*.exam.xdars.ir',
    'http://api.exam.xdars.ir',
    'https://api.exam.xdars.ir/',
    'https://api.exam.xdars.ir/api/v1',
    'https://api.exam.xdars.ir?x=1',
    'https://api.exam.xdars.ir#frag',
    'https://user:pass@api.exam.xdars.ir',
    'https://api.exam.xdars.ir:443',
    "https://api.exam.xdars.ir; script-src *",
    "https://api.exam.xdars.ir 'unsafe-inline'",
    "'self'",
    'javascript:alert(1)',
    'data:text/html,x',
    'api.exam.xdars.ir',
    API_ORIGIN + ',',
    API_ORIGIN + ',,https://other.example'
  ];
  for (const value of rejected) {
    assert.throws(
      () => C.parseApiOrigins(value),
      C.CspConfigError,
      'CMEC_API_ORIGIN must reject ' + JSON.stringify(value)
    );
    assert.throws(
      () => render({ CMEC_API_ORIGIN: value }),
      C.CspConfigError,
      'rendering must refuse ' + JSON.stringify(value)
    );
  }
});

test('a foreign or mismatched API base is refused instead of shipping a blocked page', () => {
  // The base origin must be listed in the allowlist.
  assert.throws(
    () => C.resolveDeployment({ CMEC_API_ORIGIN: API_ORIGIN, CMEC_API_BASE: 'https://evil.example/api/v1' }),
    /not listed in CMEC_API_ORIGIN/
  );
  // A page built for a foreign API is refused even when the env is silent.
  assert.throws(
    () => C.resolveDeployment({}, { pageHtml: '<html lang="fa" data-api-base="' + API_BASE + '">' }),
    /not listed in CMEC_API_ORIGIN/
  );
  // The env base and the base baked into the page must be the same.
  assert.throws(
    () =>
      C.resolveDeployment(
        { CMEC_API_ORIGIN: API_ORIGIN, CMEC_API_BASE: API_BASE },
        { pageHtml: '<html data-api-base="' + API_ORIGIN + '/api/v2">' }
      ),
    /does not match the data-api-base/
  );
  // A relative base is same-origin: no origin has to be listed.
  assert.equal(C.resolveDeployment({ CMEC_API_BASE: '/api/v1' }).connectSrc, "connect-src 'self'");
  // An allowed page base is accepted without any environment value.
  const deployment = C.resolveDeployment(
    { CMEC_API_ORIGIN: API_ORIGIN },
    { pageHtml: '<html lang="fa" dir="rtl" data-api-base="' + API_BASE + '">' }
  );
  assert.equal(deployment.apiBase, API_BASE);
  assert.equal(deployment.connectSrc, "connect-src 'self' " + API_ORIGIN);
});

test('the frontend build bakes the same base it validated against the policy', () => {
  assert.equal(C.buildApiBaseAttribute({}), '');
  assert.equal(C.buildApiBaseAttribute({ CMEC_API_BASE: '/api/v1' }), ' data-api-base="/api/v1"');
  assert.equal(
    C.buildApiBaseAttribute({ CMEC_API_ORIGIN: API_ORIGIN, CMEC_API_BASE: API_BASE }),
    ' data-api-base="' + API_BASE + '"'
  );
  // A base without a matching allowlist entry fails the build.
  assert.throws(() => C.buildApiBaseAttribute({ CMEC_API_BASE: API_BASE }), /CMEC_API_ORIGIN must list/);
  assert.throws(
    () => C.buildApiBaseAttribute({ CMEC_API_ORIGIN: PAGE_ORIGIN, CMEC_API_BASE: API_BASE }),
    /CMEC_API_ORIGIN must list/
  );
  // Quotes cannot escape the HTML attribute.
  assert.throws(
    () => C.buildApiBaseAttribute({ CMEC_API_BASE: 'https://api.exam.xdars.ir/api/v1" onload="x' }),
    C.CspConfigError
  );
});

test('the render command writes a valid config and fails on a bad origin', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-csp-'));
  try {
    const templatePath = path.join(dir, 'default.conf.template');
    const outputPath = path.join(dir, 'default.conf');
    fs.writeFileSync(templatePath, nginxTemplate, 'utf8');

    const ok = spawnSync(
      process.execPath,
      [path.join(root, 'deploy', 'csp.js'), 'render-nginx', templatePath, outputPath],
      {
        encoding: 'utf8',
        env: Object.assign({}, process.env, {
          CMEC_API_ORIGIN: API_ORIGIN,
          CMEC_API_BASE: API_BASE
        })
      }
    );
    assert.equal(ok.status, 0, ok.stderr);
    const written = fs.readFileSync(outputPath, 'utf8');
    assert.ok(directives(cspHeader(written)).includes("connect-src 'self' " + API_ORIGIN));
    assert.equal(written.includes(C.CONNECT_SRC_PLACEHOLDER), false, 'the placeholder must be substituted');
    assert.match(written, /location \/api\/ \{[\s\S]*proxy_pass http:\/\/127\.0\.0\.1:4000/);

    fs.writeFileSync(outputPath, 'untouched', 'utf8');
    const bad = spawnSync(
      process.execPath,
      [path.join(root, 'deploy', 'csp.js'), 'render-nginx', templatePath, outputPath],
      {
        encoding: 'utf8',
        env: Object.assign({}, process.env, { CMEC_API_ORIGIN: '*' })
      }
    );
    assert.equal(bad.status, 1, 'a wildcard origin must stop the container');
    assert.match(bad.stderr, /CSP configuration error/);
    assert.equal(fs.readFileSync(outputPath, 'utf8'), 'untouched', 'a rejected config must not be written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the entrypoint renders the policy and validates it before nginx starts', () => {
  const start = read('deploy/start.sh');
  assert.match(start, /node \/app\/deploy\/csp\.js render-nginx "\$NGINX_TEMPLATE" "\$NGINX_CONF" \/app\/public\/index\.html/);
  assert.match(start, /nginx -t -q/, 'the rendered config must be tested');
  assert.ok(
    start.indexOf('csp.js render-nginx') < start.indexOf("nginx -g 'daemon off;'"),
    'the policy must be rendered before nginx starts'
  );
  // The entrypoint still never touches the schema.
  assert.equal(/run-migrations/.test(start), false);
});

test('the image ships the template and the resolver instead of a frozen policy', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /COPY deploy\/nginx\.conf \/etc\/nginx\/conf\.d\/default\.conf\.template/);
  assert.match(dockerfile, /COPY deploy\/csp\.js \/app\/deploy\/csp\.js/);
  assert.equal(
    /COPY deploy\/nginx\.conf \/etc\/nginx\/conf\.d\/default\.conf\n/.test(dockerfile),
    false,
    'nginx must not receive the unrendered template as its config'
  );
  assert.match(dockerfile, /ARG CMEC_API_ORIGIN=/);
  assert.match(dockerfile, /ARG CMEC_API_BASE=/);
});

test('the preview server and the frontend build use the shared resolver', () => {
  const server = read('tools/dev-server.mjs');
  assert.match(server, /require\('\.\.\/deploy\/csp\.js'\)/);
  assert.match(server, /csp\.resolveDeployment\(process\.env\)/);
  assert.match(server, /deployment\.connectSrc/);
  assert.equal(/connect-src 'self'/.test(server), false, 'the preview must not hardcode its own connect-src');

  const build = read('tools/build-frontend.mjs');
  assert.match(build, /buildApiBaseAttribute\(process\.env\)/);
  assert.match(build, /data-api-base/);
});
