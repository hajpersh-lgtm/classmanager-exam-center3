'use strict';
/*
 * Final hardening of the load-test destination policy.
 *
 * Two findings are pinned here, in both runtimes:
 *
 *   1. **local alias bypass** — `api` and `api-r12` were local *by name*, so the
 *      guard never looked at the address the connection reached. A compose
 *      service name is not a destination: the same name can answer from another
 *      network, another compose project or a DNS search domain. "Local" is now a
 *      loopback address and nothing else.
 *   2. **the gap between the identity proof and the requests that follow** — the
 *      proof read the peer address of one request, and every later request was
 *      resolved again with normal DNS, so a name that changed its answer after the
 *      proof moved the run to a destination the guard never authorized. The proven
 *      address is now the pin for every request, redirects are never followed, and
 *      TLS verification is untouched.
 *
 * Everything here uses loopback listeners and fabricated policies. No real
 * target is contacted, no staging environment is created and no load is
 * generated. `pinned.invalid` is deliberately unresolvable: a request that
 * reaches the listener anyway proves the resolver was replaced rather than
 * consulted.
 *
 * `fetch` is a throwing stub for the whole file, so "the refused target sent no
 * request" is proven rather than assumed: a path that reached the network would
 * fail the test. Two assertions send a deliberate unpinned request to a loopback
 * literal and take the real `fetch` back for exactly that call. The DNS control
 * resolves nothing either: a stub fails only `pinned.invalid`, so the test asks
 * no resolver and opens no socket.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const loadtest = (name) => pathToFileURL(path.join(root, 'tools', 'loadtest', name)).href;
const guardUrl = loadtest('guard.js');
const proofUrl = loadtest('staging-proof.mjs');
const clientUrl = loadtest('client.js');
const seedUrl = loadtest('seed.mjs');

// Any path that reaches `fetch` in this file is a failure, not a request: the
// destination policy has to refuse before a request is built, so a stub that
// throws proves "zero requests" instead of assuming it.
const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = (input) => {
  fetchCalls += 1;
  throw new Error(`network access is not allowed in this test: ${String(input)}`);
};

/** Runs `body` with the real `fetch` restored, for a deliberate loopback request. */
async function withRealFetch(body) {
  const stub = globalThis.fetch;
  globalThis.fetch = realFetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = stub;
  }
}

/** The failure `fetch` reports for a host that does not resolve: no socket, no DNS. */
function unresolvable(hostname) {
  const cause = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname: hostname });
  return Object.assign(new TypeError('fetch failed'), { cause: cause });
}

/**
 * Runs `body` with `fetch` replaced by one that resolves nothing: the named host
 * fails with a DNS-shaped error, and any other host fails as a stray request.
 * The URLs the client asked for are returned, so a test can show the pin — not a
 * resolver — is why a request reached its listener.
 */
async function withUnresolvableHost(hostname, body) {
  const stub = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (input) => {
    fetchCalls += 1;
    asked.push(String(input));
    if (new URL(String(input)).hostname !== hostname) {
      throw new Error(`network access is not allowed in this test: ${String(input)}`);
    }
    throw unresolvable(hostname);
  };
  try {
    await body();
  } finally {
    globalThis.fetch = stub;
  }
  return asked;
}

let guard = null;
let proof = null;
let client = null;
before(async () => {
  guard = await import(guardUrl);
  proof = await import(proofUrl);
  client = await import(clientUrl);
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** A listener on a loopback address, counting the requests it answers. */
async function listener(t, handler, address) {
  const state = { hits: 0, paths: [] };
  const server = http.createServer((request, response) => {
    state.hits += 1;
    state.paths.push(request.url);
    return handler(request, response, state);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    if (address) server.listen(0, address, resolve);
    else server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, state: state };
}

const ok = (request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end('{"ok":true}');
};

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

/** The fixture policy: an audited entry, with TEST-NET-3 as its committed address. */
const POLICY = Object.freeze([
  Object.freeze({
    host: 'staging.r12.example.net',
    scheme: 'https',
    port: '443',
    addresses: Object.freeze(['203.0.113.10']),
    note: 'test fixture — never a real environment'
  })
]);

// ------------------------------------- 1 & 2. no local alias, by any route

for (const alias of ['api', 'api-r12']) {
  test(`${alias} is refused even when it would resolve to a non-loopback address`, async (t) => {
    const callsBefore = fetchCalls;
    // The listener stands in for "whatever `api` resolves to". It must never be
    // reached: the name is refused before a resolver is asked, so the address it
    // would have produced is irrelevant.
    const target = await listener(t, ok);
    const base = `http://${alias}:${target.port}/api/v1`;

    assert.equal(guard.isLocalHost(alias), false, `${alias} must not be local by name`);
    assert.throws(
      () => guard.resolveTarget({ BASE: base }),
      (error) => error instanceof guard.TargetRefused && /compose service name/.test(error.message),
      alias
    );

    // Not even a fabricated staging policy turns the name into a destination:
    // it is refused before the policy is read.
    assert.throws(
      () => guard.resolveTarget({ BASE: base }, { policy: [{ host: alias, scheme: 'http', port: String(target.port), addresses: ['203.0.113.10'] }] }),
      guard.TargetRefused
    );

    // The real seeder stops on the same decision, with zero requests.
    const saved = { BASE: process.env.BASE, LOADTEST_ENV: process.env.LOADTEST_ENV };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-alias-'));
    const savedLog = console.log;
    process.env.BASE = base;
    process.env.LOADTEST_ENV = 'staging';
    console.log = () => {};
    let error = null;
    try {
      await import(`${seedUrl}?alias=${alias}-${Math.random().toString(36).slice(2)}`);
    } catch (thrown) {
      error = thrown;
    } finally {
      console.log = savedLog;
      if (saved.BASE === undefined) delete process.env.BASE;
      else process.env.BASE = saved.BASE;
      if (saved.LOADTEST_ENV === undefined) delete process.env.LOADTEST_ENV;
      else process.env.LOADTEST_ENV = saved.LOADTEST_ENV;
      fs.rmSync(dir, { recursive: true, force: true });
    }

    assert.ok(error, 'the seeder must stop');
    assert.equal(error.name, 'TargetRefused');
    assert.equal(target.state.hits, 0, 'not one request reaches the name the alias would resolve to');
    assert.equal(fetchCalls, callsBefore, 'the refused alias produced no fetch call at all');
  });
}

// ------------------------------- 3. an alias hostname aimed at production

test('an alias hostname is refused whether it names production or answers from elsewhere', async (t) => {
  const callsBefore = fetchCalls;
  // Inside the production zone: refused before any policy is read.
  assert.throws(
    () =>
      guard.resolveTarget(
        { BASE: 'https://exam.xdars.ir/api/v1', LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: 'exam.xdars.ir' },
        { policy: POLICY }
      ),
    (error) => error instanceof guard.TargetRefused && /production zone/.test(error.message)
  );

  // A look-alike name that points at the same server is not the entry's host.
  for (const base of [
    'https://load.example-staging.net/api/v1',
    'https://staging.r12.example.net.evil.test/api/v1',
    'https://sub.staging.r12.example.net/api/v1'
  ]) {
    assert.throws(
      () => guard.resolveTarget({ BASE: base, LOADTEST_ENV: 'staging' }, { policy: POLICY }),
      (error) => error instanceof guard.TargetRefused && /not an approved staging target/.test(error.message),
      base
    );
  }

  // An authorized host that actually answers from another address is refused at
  // the proof — the address is the identity, not the name.
  const real = await listener(t, ok);
  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(`http://127.0.0.1:${real.port}/api/v1`, ['203.0.113.10'])),
    (error) => error.name === 'TargetRefused' && /answered from 127\.0\.0\.1/.test(error.message)
  );
  assert.equal(fetchCalls, callsBefore, 'no refused destination produced a fetch call');
});

// ---------------------- 4. a DNS answer that changes after the proof

test('a name that changes its answer after the proof can not move a later request', async (t) => {
  const committed = await listener(t, ok);
  const elsewhere = await listener(t, ok);

  // The proof reaches the committed address and yields it as the run's pin.
  const pin = await proof.proveStagingIdentity(approvedTarget(`http://127.0.0.1:${committed.port}/api/v1`, ['127.0.0.1']));
  assert.equal(pin, '127.0.0.1');

  // From here on the name is not resolved at all. `pinned.invalid` has no DNS
  // record: reaching the committed listener proves the resolver was replaced.
  const pinned = client.createClient(`http://pinned.invalid:${committed.port}/api/v1`, { pin: pin });
  const answer = await pinned.call('GET', '/workspaces');
  assert.deepEqual(answer, { ok: true });
  assert.equal(committed.state.hits, 2, 'the probe and the operational request both reached the committed address');
  assert.equal(elsewhere.state.hits, 0, 'no other destination received anything');

  // Control: the same base without the pin goes to the name itself, and that name
  // does not resolve. The resolver is replaced, not consulted — the stub fails
  // only `pinned.invalid` — so no DNS query and no socket leave the process. The
  // failure has to be that stub's ENOTFOUND for the original hostname, not a
  // generic error and not the throwing stub used everywhere else.
  const asked = await withUnresolvableHost('pinned.invalid', () =>
    assert.rejects(
      () => client.createClient(`http://pinned.invalid:${committed.port}/api/v1`).call('GET', '/workspaces'),
      (error) =>
        error instanceof TypeError &&
        Boolean(error.cause) &&
        error.cause.code === 'ENOTFOUND' &&
        String(error.cause.message).includes('pinned.invalid') &&
        !/network access is not allowed/.test(String(error.message))
    )
  );
  assert.deepEqual(
    asked,
    [`http://pinned.invalid:${committed.port}/api/v1/workspaces`],
    'the unpinned client asked the name itself, once'
  );
  assert.equal(committed.state.hits, 2, 'the control reached no listener, so the count above is still the pinned request');
});

test('the pin is the proven address, and an unproven address can not become one', async (t) => {
  const real = await listener(t, ok);
  const target = approvedTarget(`http://127.0.0.1:${real.port}/api/v1`, ['127.0.0.1']);
  assert.equal(guard.connectionPin(target, '127.0.0.1'), '127.0.0.1');
  assert.equal(guard.connectionPin(target, '::ffff:127.0.0.1'), '127.0.0.1', 'a dual-stack socket reports the mapped form');
  assert.throws(() => guard.connectionPin(target, '203.0.113.10'), guard.TargetRefused);
  assert.throws(() => guard.connectionPin(target, ''), guard.TargetRefused);
  // A local target is an address literal, so nothing is resolved and no pin is
  // needed. A hand-built "local" target carrying a name is refused instead.
  assert.equal(guard.connectionPin(guard.resolveTarget({}), '198.51.100.7'), null);
  assert.throws(
    () => guard.connectionPin({ base: 'http://api:4100/api/v1', host: 'api', environment: 'local', remote: false }, null),
    (error) => error.name === 'TargetRefused' && /loopback address literal/.test(error.message)
  );
});

// ------------------------------------ 5. a redirect changes nothing

test('a redirect is refused instead of being followed to another destination', async (t) => {
  const elsewhere = await listener(t, ok);
  const redirecting = await listener(t, (request, response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${elsewhere.port}/api/v1/workspaces` });
    response.end();
  });

  const pinned = client.createClient(`http://pinned.invalid:${redirecting.port}/api/v1`, { pin: '127.0.0.1' });
  await assert.rejects(
    () => pinned.call('GET', '/workspaces'),
    (error) => error.name === 'TargetRefused' && /redirect/.test(error.message)
  );
  assert.equal(elsewhere.state.hits, 0, 'the redirect target never receives the request');

  // The proof request refuses a redirect for the same reason.
  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(`http://127.0.0.1:${redirecting.port}/api/v1`, ['127.0.0.1'])),
    (error) => error.name === 'TargetRefused' && /redirect/.test(error.message)
  );
  assert.equal(elsewhere.state.hits, 0);
});

// --------------------- 6. no operational request after a failed identity

test('a failed identity proof stops the run before any operational request', async (t) => {
  const real = await listener(t, ok);
  let pin = null;
  let error = null;
  try {
    // The committed address is not the one the server answers from.
    pin = await proof.proveStagingIdentity(approvedTarget(`http://127.0.0.1:${real.port}/api/v1`, ['203.0.113.10']));
  } catch (thrown) {
    error = thrown;
  }

  assert.ok(error, 'the proof must refuse');
  assert.equal(error.name, 'TargetRefused');
  assert.equal(pin, null, 'a refused proof yields no pin, so no client can be built from it');
  assert.equal(real.state.hits, 1, 'only the probe was sent — no operational request followed it');
});

test('a refused destination produces zero requests from the seeder', async (t) => {
  const real = await listener(t, ok);
  const callsBefore = fetchCalls;
  const saved = { BASE: process.env.BASE, LOADTEST_ENV: process.env.LOADTEST_ENV };
  const savedLog = console.log;

  // A remote IP with no entry, and the two look-alikes that are refused as
  // "not a loopback destination": the unspecified address and the name.
  for (const [base, environment] of [
    [`http://203.0.113.10:${real.port}/api/v1`, 'staging'],
    [`http://0.0.0.0:${real.port}/api/v1`, 'local'],
    [`http://localhost:${real.port}/api/v1`, 'local']
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-refused-'));
    process.env.BASE = base;
    process.env.LOADTEST_ENV = environment;
    console.log = () => {};
    let error = null;
    try {
      await import(`${seedUrl}?refused=${Math.random().toString(36).slice(2)}`);
    } catch (thrown) {
      error = thrown;
    } finally {
      console.log = savedLog;
      if (saved.BASE === undefined) delete process.env.BASE;
      else process.env.BASE = saved.BASE;
      if (saved.LOADTEST_ENV === undefined) delete process.env.LOADTEST_ENV;
      else process.env.LOADTEST_ENV = saved.LOADTEST_ENV;
      fs.rmSync(dir, { recursive: true, force: true });
    }

    assert.ok(error, `${base} must stop the seeder`);
    assert.equal(error.name, 'TargetRefused', base);
  }

  assert.equal(real.state.hits, 0, 'no refused target produced a request');
  assert.equal(fetchCalls, callsBefore, 'no refused target produced a fetch call either');
});

// ------------------------- 7. local is a loopback address literal only

test('a real loopback literal is local and works without a pin', async (t) => {
  const real = await listener(t, ok);

  for (const base of ['http://127.0.0.1:4100/api/v1', 'http://127.20.30.40:4100/api/v1', 'http://[::1]:4100/api/v1']) {
    const target = guard.resolveTarget({ BASE: base });
    assert.equal(target.remote, false, base);
    assert.equal(target.environment, 'local', base);
  }
  assert.equal(guard.isLoopbackAddress('127.0.0.1'), true);
  assert.equal(guard.isLoopbackAddress('127.255.255.254'), true);
  assert.equal(guard.isLoopbackAddress('::1'), true);
  assert.equal(guard.isLoopbackAddress('::ffff:127.0.0.1'), true);
  for (const address of ['10.0.0.5', '192.168.1.10', '203.0.113.10', 'localhost', '0.0.0.0', '::', '']) {
    assert.equal(guard.isLoopbackAddress(address), false, address);
  }

  // A local client is not pinned (nothing is resolved) and still reaches the API.
  const local = client.createClient(`http://127.0.0.1:${real.port}/api/v1`);
  assert.equal(local.pinned, false);
  // A deliberate unpinned request to a loopback literal, sent with the real
  // `fetch` that the throwing stub replaces everywhere else.
  assert.deepEqual(await withRealFetch(() => local.call('GET', '/workspaces')), { ok: true });
  assert.equal(real.state.hits, 1);
});

test('0.0.0.0 is refused: it is the unspecified address, not a loopback peer', () => {
  // A dev server binds 0.0.0.0, so it looked like a destination. A client that
  // connects to it lands on whatever the stack chooses (127.0.0.1 on Linux) and
  // the guard can neither name nor prove that address.
  assert.equal(guard.isLocalHost('0.0.0.0'), false);
  assert.throws(
    () => guard.resolveTarget({ BASE: 'http://0.0.0.0:4100/api/v1' }),
    (error) => error.name === 'TargetRefused' && /unspecified address/.test(error.message)
  );
  assert.throws(
    () => guard.resolveTarget({ BASE: 'http://[::]:4100/api/v1' }),
    (error) => error.name === 'TargetRefused' && /unspecified address/.test(error.message)
  );
});

test('a local destination can not change after approval: the literal decides it', async (t) => {
  const first = await listener(t, ok, '127.0.0.1');
  const second = await listener(t, ok, '127.0.0.2');

  const target = guard.resolveTarget({ BASE: `http://127.0.0.1:${first.port}/api/v1` });
  assert.equal(target.host, '127.0.0.1');
  assert.equal(guard.normalizeAddress(target.host), '127.0.0.1', 'the approved local target is an address literal');

  // Nothing is resolved: the request reaches the approved literal and the other
  // loopback address receives nothing. There is no name whose answer a DNS
  // change could redirect.
  const local = client.createClient(target.base);
  // The same deliberate unpinned loopback request as above.
  assert.deepEqual(await withRealFetch(() => local.call('GET', '/workspaces')), { ok: true });
  assert.equal(first.state.hits, 1);
  assert.equal(second.state.hits, 0);

  // And the only name a caller might try is refused before any request.
  assert.throws(
    () => guard.resolveTarget({ BASE: `http://localhost:${first.port}/api/v1` }),
    (error) => error.name === 'TargetRefused' && /not a loopback destination/.test(error.message)
  );
  assert.equal(first.state.hits, 1, 'the refused name sent nothing');
});

// ------------------------------- 8. an approved staging target works

test('an approved entry authorizes its exact host, and the pinned client reaches it', async (t) => {
  const committed = await listener(t, ok);

  // Authorization is still the committed policy: host, scheme and port.
  const target = guard.resolveTarget({ BASE: 'https://staging.r12.example.net/api/v1' }, { policy: POLICY });
  assert.equal(target.remote, true);
  assert.equal(target.staging.host, 'staging.r12.example.net');
  assert.throws(() => guard.resolveTarget({ BASE: 'https://staging.r12.example.net:8443/api/v1' }, { policy: POLICY }), guard.TargetRefused);
  assert.throws(() => guard.resolveTarget({ BASE: 'http://staging.r12.example.net/api/v1' }, { policy: POLICY }), guard.TargetRefused);

  // And the proven address is the one every request goes to.
  const pin = await proof.proveStagingIdentity(approvedTarget(`http://127.0.0.1:${committed.port}/api/v1`, ['127.0.0.1']));
  const pinned = client.createClient(`http://staging.r12.example.net:${committed.port}/api/v1`, { pin: pin });
  assert.deepEqual(await pinned.call('GET', '/workspaces'), { ok: true });
  assert.equal(committed.state.hits, 2);
});

// ------------------------- 9. a direct IP needs explicit authorization

test('a direct IP is refused without an explicit, committed entry', () => {
  const callsBefore = fetchCalls;
  for (const base of ['http://203.0.113.10:4100/api/v1', 'https://203.0.113.10/api/v1', 'http://10.0.0.5:4100/api/v1', 'http://192.168.1.10/api/v1']) {
    assert.throws(
      () => guard.resolveTarget({ BASE: base, LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: '203.0.113.10' }, { policy: POLICY }),
      (error) => error instanceof guard.TargetRefused && /not an approved staging target/.test(error.message),
      base
    );
  }
  // Even the committed address of another entry is not a target on its own.
  assert.throws(() => guard.resolveTarget({ BASE: 'https://203.0.113.10/api/v1' }, { policy: POLICY }), guard.TargetRefused);
  // The shipped policy authorizes nothing at all.
  assert.deepEqual([...guard.STAGING_TARGETS], []);
  assert.throws(() => guard.resolveTarget({ BASE: 'https://203.0.113.10/api/v1', LOADTEST_ENV: 'staging' }), guard.TargetRefused);
  assert.equal(fetchCalls, callsBefore, 'a direct IP refused without an entry produced no fetch call');
});

// ------------------------------- 10. Node and k6 decide identically

test('both runtimes share one policy: same guard, same pin, no side path', () => {
  const k6 = read('tools/loadtest/k6-exam-cycle.js');
  const seed = read('tools/loadtest/seed.mjs');
  const bootstrap = read('tools/loadtest/bootstrap-teacher.mjs');

  // k6 uses the shared decision, pins the proven address and follows nothing.
  assert.match(k6, /import \{[^}]*resolveTarget[^}]*verifyStagingIdentity[^}]*stagingHostsPin[^}]*\} from '\.\/guard\.js'/);
  assert.match(k6, /hosts: stagingHostsPin\(target\)/);
  assert.match(k6, /maxRedirects: 0/);
  assert.match(k6, /verifyStagingIdentity\(target, probe\.remote_ip\)/);

  // Node pins the same value for every request, and the raw probe is pinned too.
  for (const source of [seed, bootstrap]) {
    assert.match(source, /const pin = await proveStagingIdentity\(target\)/);
    assert.match(source, /createClient\(BASE, \{ pin/);
    assert.equal(/await fetch\(/.test(source), false, 'no caller reaches the network outside the pinned client');
  }
  assert.match(seed, /createClient\(BASE, \{ pin, jar: false \}\)/);

  // No caller carries a policy, a flag or a local allowlist of its own.
  for (const [label, source] of [
    ['k6', k6],
    ['seed', seed],
    ['bootstrap', bootstrap]
  ]) {
    assert.equal(/ALLOW_REMOTE|CONFIRM_REMOTE_TARGET/.test(source), false, `${label} reads no confirmation flag`);
    assert.equal(/STAGING_TARGETS\s*=/.test(source), false, `${label} defines no policy`);
    assert.equal(/LOCAL_SERVICE_HOSTS/.test(source), false, `${label} keeps no local hostname allowlist`);
  }

  const guardSource = read('tools/loadtest/guard.js');
  assert.equal(/export const LOCAL_SERVICE_HOSTS/.test(guardSource), false, 'the hostname allowlist is gone');
  assert.match(guardSource, /export const STAGING_TARGETS = Object\.freeze\(\[/);
  assert.match(guardSource, /export function connectionPin/);

  // The local default both runtimes receive is a loopback literal, and k6 pins
  // no name for it because there is no name to pin.
  assert.equal(guard.DEFAULT_BASE, 'http://127.0.0.1:4100/api/v1');
  assert.deepEqual(guard.stagingHostsPin(guard.resolveTarget({})), {});
  for (const [label, source] of [
    ['k6', k6],
    ['seed', seed],
    ['bootstrap', bootstrap]
  ]) {
    assert.equal(/http:\/\/localhost/.test(source), false, `${label} carries no localhost default`);
  }
});
