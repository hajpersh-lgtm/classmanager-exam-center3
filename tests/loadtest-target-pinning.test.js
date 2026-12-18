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

let guard = null;
let proof = null;
let client = null;
before(async () => {
  guard = await import(guardUrl);
  proof = await import(proofUrl);
  client = await import(clientUrl);
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** A listener on loopback, counting the requests it answers. */
async function listener(t, handler) {
  const state = { hits: 0, paths: [] };
  const server = http.createServer((request, response) => {
    state.hits += 1;
    state.paths.push(request.url);
    return handler(request, response, state);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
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
  });
}

// ------------------------------- 3. an alias hostname aimed at production

test('an alias hostname is refused whether it names production or answers from elsewhere', async (t) => {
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

  // Control: the same base without the pin is resolved normally and fails, so the
  // reach above is the pin's doing and not a cached answer.
  await assert.rejects(() => client.createClient(`http://pinned.invalid:${committed.port}/api/v1`).call('GET', '/workspaces'));
});

test('the pin is the proven address, and an unproven address can not become one', async (t) => {
  const real = await listener(t, ok);
  const target = approvedTarget(`http://127.0.0.1:${real.port}/api/v1`, ['127.0.0.1']);
  assert.equal(guard.connectionPin(target, '127.0.0.1'), '127.0.0.1');
  assert.equal(guard.connectionPin(target, '::ffff:127.0.0.1'), '127.0.0.1', 'a dual-stack socket reports the mapped form');
  assert.throws(() => guard.connectionPin(target, '203.0.113.10'), guard.TargetRefused);
  assert.throws(() => guard.connectionPin(target, ''), guard.TargetRefused);
  // A local target is loopback by construction and is not pinned.
  assert.equal(guard.connectionPin(guard.resolveTarget({}), '198.51.100.7'), null);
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
  const saved = { BASE: process.env.BASE, LOADTEST_ENV: process.env.LOADTEST_ENV };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-refused-'));
  const savedLog = console.log;
  process.env.BASE = `http://203.0.113.10:${real.port}/api/v1`;
  process.env.LOADTEST_ENV = 'staging';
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

  assert.ok(error);
  assert.equal(error.name, 'TargetRefused');
  assert.equal(real.state.hits, 0);
});

// ---------------------------------------- 7. real loopback is allowed

test('a real loopback destination is local and works without a pin', async (t) => {
  const real = await listener(t, ok);

  for (const base of ['http://localhost:4100/api/v1', 'http://127.0.0.1:4100/api/v1', 'http://[::1]:4100/api/v1']) {
    const target = guard.resolveTarget({ BASE: base });
    assert.equal(target.remote, false, base);
    assert.equal(target.environment, 'local', base);
  }
  assert.equal(guard.isLoopbackAddress('127.0.0.1'), true);
  assert.equal(guard.isLoopbackAddress('127.255.255.254'), true);
  assert.equal(guard.isLoopbackAddress('::1'), true);
  assert.equal(guard.isLoopbackAddress('::ffff:127.0.0.1'), true);
  for (const address of ['10.0.0.5', '192.168.1.10', '203.0.113.10', 'localhost', '']) {
    assert.equal(guard.isLoopbackAddress(address), false, address);
  }

  // A local client is not pinned, resolves normally and still reaches the API.
  const local = client.createClient(`http://127.0.0.1:${real.port}/api/v1`);
  assert.equal(local.pinned, false);
  assert.deepEqual(await local.call('GET', '/workspaces'), { ok: true });
  assert.equal(real.state.hits, 1);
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
});
