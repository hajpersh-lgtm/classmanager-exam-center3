'use strict';
/*
 * Identity proof for a remote (staging) target — in both runtimes.
 *
 * The finding: the guard blocked the `xdars.ir` zone by name, but any *other*
 * destination that reached the same production server — a direct IP, an alias
 * domain, a DNS name pointing elsewhere — was accepted with three staging
 * confirmation variables. A name is not an environment.
 *
 * What is pinned here:
 *
 *   1. no environment variable authorizes a remote target: the seeder and the
 *      bootstrap refuse every non-local BASE before their first request, even
 *      with `LOADTEST_ENV=staging`, `ALLOW_REMOTE=1` and
 *      `CONFIRM_REMOTE_TARGET` all set, and produce **zero** HTTP requests;
 *   2. an authorized target (an audited entry) is proven by the address it
 *      answers from: the Node probe reads the peer address of one request to the
 *      API root, and the shared guard accepts only a committed address;
 *   3. a redirect, a different address or no answer at all is a refusal — there
 *      is no "assume it is staging" path;
 *   4. k6 uses the same guard and the same decision, and pins the connection to
 *      the committed address; it carries no policy of its own.
 *
 * Every network use here is loopback: a throwaway HTTP server on 127.0.0.1. No
 * real target is contacted, and no load is generated.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const guardUrl = pathToFileURL(path.join(root, 'tools', 'loadtest', 'guard.js')).href;
const proofUrl = pathToFileURL(path.join(root, 'tools', 'loadtest', 'staging-proof.mjs')).href;
const seedUrl = pathToFileURL(path.join(root, 'tools', 'loadtest', 'seed.mjs')).href;
const bootstrapUrl = pathToFileURL(path.join(root, 'tools', 'loadtest', 'bootstrap-teacher.mjs')).href;

let guard = null;
let proof = null;
before(async () => {
  guard = await import(guardUrl);
  proof = await import(proofUrl);
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** A throwaway server on loopback; `url` is the API root the probe will call. */
async function loopbackServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server: server, url: `http://127.0.0.1:${server.address().port}/api/v1` };
}

/** A target as `resolveTarget` would return it for an approved entry. */
function approvedTarget(base, addresses) {
  return {
    base: base,
    host: 'staging.r12.example.net',
    port: '',
    scheme: 'http',
    environment: 'staging',
    remote: true,
    staging: { host: 'staging.r12.example.net', scheme: 'http', port: '80', addresses: addresses }
  };
}

// --------------------------------- 1. no variable authorizes a remote target

const REFUSED_TARGETS = [
  ['the production domain', 'https://xdars.ir/api/v1'],
  ['a production subdomain', 'https://exam.xdars.ir/api/v1'],
  ['a direct public IP', 'http://203.0.113.10:4100/api/v1'],
  ['a private IP', 'http://10.0.0.5:4100/api/v1'],
  ['an alias domain', 'https://load.example-staging.net/api/v1']
];

/** Runs a script once against a counting fetch stub and returns what happened. */
async function runWithCountedFetch(url, env) {
  const savedFetch = globalThis.fetch;
  const saved = {};
  const keys = Object.keys(env);
  for (const key of keys) saved[key] = process.env[key];
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    throw new Error('network access is not allowed in staging-identity tests');
  };
  Object.assign(process.env, env);
  let error = null;
  const savedLog = console.log;
  console.log = () => {};
  try {
    await import(`${url}?case=${calls}-${Math.random().toString(36).slice(2)}`);
  } catch (thrown) {
    error = thrown;
  } finally {
    console.log = savedLog;
    globalThis.fetch = savedFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  return { error: error, calls: calls };
}

for (const [label, base] of REFUSED_TARGETS) {
  test(`the seeder refuses ${label} with zero requests, whatever the flags say`, async (t) => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-identity-'));
    t.after(() => fs.rmSync(out, { recursive: true, force: true }));
    const run = await runWithCountedFetch(seedUrl, {
      BASE: base,
      LOADTEST_ENV: 'staging',
      ALLOW_REMOTE: '1',
      CONFIRM_REMOTE_TARGET: 'load.example-staging.net',
      OUT_DIR: out
    });

    assert.ok(run.error, 'the seeder must stop');
    assert.equal(run.error.name, 'TargetRefused');
    assert.equal(run.calls, 0, 'not one HTTP request is made to a refused target');
    assert.deepEqual(fs.readdirSync(out), [], 'nothing is written either');
  });
}

test('the bootstrap refuses a remote target with zero requests, same as the seeder', async () => {
  const run = await runWithCountedFetch(bootstrapUrl, {
    BASE: 'https://load.example-staging.net/api/v1',
    LOADTEST_ENV: 'staging',
    ALLOW_REMOTE: '1',
    CONFIRM_REMOTE_TARGET: 'load.example-staging.net'
  });

  assert.ok(run.error);
  assert.equal(run.error.name, 'TargetRefused');
  assert.match(run.error.message, /not an approved staging target/);
  assert.equal(run.calls, 0);
});

// ------------------------------------------- 2. the address is the identity

test('the Node probe reads the address the target answers from', async (t) => {
  const { url } = await loopbackServer(t, (request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not found"}');
  });

  assert.equal(await proof.probePeerAddress(url), '127.0.0.1');
});

test('an authorized target passes only when it answers from a committed address', async (t) => {
  const { url } = await loopbackServer(t, (request, response) => {
    response.writeHead(200);
    response.end('{}');
  });

  // The committed address is the one the server really answers from.
  await assert.doesNotReject(() => proof.proveStagingIdentity(approvedTarget(url, ['127.0.0.1'])));

  // The same host answering from another address is not that environment.
  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(url, ['203.0.113.10'])),
    (error) => error.name === 'TargetRefused' && /answered from 127\.0\.0\.1/.test(error.message)
  );
});

test('a target that redirects is refused instead of being followed', async (t) => {
  const { url } = await loopbackServer(t, (request, response) => {
    response.writeHead(302, { location: 'https://elsewhere.example.net/api/v1' });
    response.end();
  });

  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(url, ['127.0.0.1'])),
    (error) => error.name === 'TargetRefused' && /redirect/.test(error.message)
  );
});

test('a target that does not answer stops the run instead of assuming staging', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));

  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(`http://127.0.0.1:${port}/api/v1`, ['127.0.0.1'])),
    (error) => error.name === 'TargetRefused' && /could not prove the identity/.test(error.message)
  );
});

test('a local target needs no proof and sends no probe request', async (t) => {
  const realGet = http.get;
  let calls = 0;
  http.get = function countedGet() {
    calls += 1;
    return realGet.apply(http, arguments);
  };
  t.after(() => {
    http.get = realGet;
  });

  const target = guard.resolveTarget({ BASE: 'http://localhost:4100/api/v1' });
  await assert.doesNotReject(() => proof.proveStagingIdentity(target));
  assert.equal(calls, 0, 'a local run never probes');
});

// ----------------------------------------- 3. both runtimes, one policy

test('k6 uses the same guard decision and pins the committed address', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  assert.match(
    script,
    /import \{[^}]*resolveTarget[^}]*verifyStagingIdentity[^}]*stagingHostsPin[^}]*\} from '\.\/guard\.js'/,
    'k6 imports the shared guard functions'
  );
  assert.match(script, /hosts: stagingHostsPin\(target\)/, 'the connection is pinned to the committed address');
  assert.match(script, /verifyStagingIdentity\(target, probe\.remote_ip\)/, 'setup proves the peer address');
  // k6 runs `setup` once before any scenario/VU starts, so the proof lives there.
  const setupAt = script.indexOf('export function setup()');
  const setupEnd = script.indexOf('\n}\n', setupAt);
  const verifyAt = script.indexOf('verifyStagingIdentity(target, probe.remote_ip)');
  assert.ok(setupAt > -1 && setupEnd > setupAt, 'the script must export a setup function');
  assert.ok(verifyAt > setupAt && verifyAt < setupEnd, 'the proof runs inside setup, before any VU starts');
  assert.match(script, /const probe = http\.get\(BASE\)/, 'the proof is one request to the API root');
});

test('no caller carries its own target policy or confirmation flag', () => {
  for (const rel of ['tools/loadtest/k6-exam-cycle.js', 'tools/loadtest/seed.mjs', 'tools/loadtest/bootstrap-teacher.mjs']) {
    const source = read(rel);
    assert.equal(/ALLOW_REMOTE|CONFIRM_REMOTE_TARGET/.test(source), false, `${rel} must not read a confirmation flag`);
    assert.equal(/STAGING_TARGETS\s*=/.test(source), false, `${rel} must not define its own policy`);
  }
  // The policy lives in exactly one place, and it is the audited list.
  const guardSource = read('tools/loadtest/guard.js');
  assert.match(guardSource, /export const STAGING_TARGETS = Object\.freeze\(\[/);
});

test('the seeder and the bootstrap prove identity before their first request', () => {
  for (const rel of ['tools/loadtest/seed.mjs', 'tools/loadtest/bootstrap-teacher.mjs']) {
    const source = read(rel);
    const resolveAt = source.indexOf('resolveTarget(env)');
    const proofAt = source.indexOf('proveStagingIdentity(target)');
    const firstRequest = rel.endsWith('seed.mjs') ? source.indexOf('await call(') : source.indexOf('await signIn(');
    assert.ok(resolveAt > -1 && proofAt > resolveAt, `${rel}: the proof follows the guard`);
    assert.ok(firstRequest > proofAt, `${rel}: the proof runs before the first API request`);
  }
});
