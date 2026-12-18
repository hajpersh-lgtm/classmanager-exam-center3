'use strict';
/*
 * Destination pinning: the address k6 pins has to be the address its probe proved.
 *
 * The finding: `stagingHostsPin` took the *first* address of an approved entry
 * (`entry.addresses[0]`), while `verifyStagingIdentity` accepted *any* of them. An
 * entry that committed two addresses could therefore be proven by a probe that
 * answered from the second one, and then send every VU to the first — the proof
 * and the load were about different servers.
 *
 * k6 chooses `options.hosts` in the init context, before `setup` can send the
 * probe, so a k6 run can only be pinned to a value fixed before the proof. The
 * policy is therefore limited to exactly one address per entry
 * (`guard.committedAddress`), which makes the set of acceptable probe answers and
 * the pinned address the same value in both runtimes. A multi-address entry is
 * refused at validation, in Node and in k6 alike.
 *
 * Everything here uses fabricated policies and loopback listeners: no real target
 * is contacted, no VU runs and no load is generated.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const loadtest = (name) => pathToFileURL(path.join(root, 'tools', 'loadtest', name)).href;

let guard = null;
let proof = null;
before(async () => {
  guard = await import(loadtest('guard.js'));
  proof = await import(loadtest('staging-proof.mjs'));
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const HOST = 'staging.r12.example.net';
const COMMITTED = '203.0.113.10';
const OTHER = '203.0.113.11';

/** A fabricated, reviewed-looking entry; never a real environment. */
function entry(addresses) {
  return { host: HOST, scheme: 'https', port: '443', addresses: addresses, note: 'test fixture — never a real environment' };
}

/** A target as `resolveTarget` returns it for an approved entry. */
function approvedTarget(base, addresses) {
  return {
    base: base,
    host: HOST,
    port: '',
    scheme: 'http',
    environment: 'staging',
    remote: true,
    staging: entry(addresses)
  };
}

/** A loopback listener that answers 200 and counts what reaches it. */
async function listener(t) {
  const state = { hits: 0 };
  const server = http.createServer((request, response) => {
    state.hits += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${server.address().port}/api/v1`, state: state };
}

// ---------------------------------------------- 1. one address is accepted

test('a single-address entry pins exactly the address the probe proved', () => {
  const target = guard.resolveTarget({ BASE: `https://${HOST}/api/v1` }, { policy: [entry([COMMITTED])] });
  assert.equal(target.remote, true);

  // The probe answered from the committed address: accepted, and the pin is that
  // same value in the Node path and in k6.
  assert.doesNotThrow(() => guard.verifyStagingIdentity(target, COMMITTED));
  assert.equal(guard.connectionPin(target, COMMITTED), COMMITTED);
  assert.deepEqual(guard.stagingHostsPin(target), { [HOST]: COMMITTED });
  assert.deepEqual(guard.k6HostsPin(target, COMMITTED), { [HOST]: COMMITTED });

  // A dual-stack socket reports the IPv4-mapped form; it is the same address.
  assert.equal(guard.connectionPin(target, `::ffff:${COMMITTED}`), COMMITTED);
  assert.deepEqual(guard.k6HostsPin(target, `::ffff:${COMMITTED}`), { [HOST]: COMMITTED });

  // A local target has nothing to pin, in either runtime.
  const local = guard.resolveTarget({ BASE: 'http://127.0.0.1:4100/api/v1' });
  assert.deepEqual(guard.stagingHostsPin(local), {});
  assert.deepEqual(guard.k6HostsPin(local, undefined), {});
});

// ------------------------------------------ 2. more than one is refused

test('a multi-address entry is refused at validation, before a target exists', () => {
  // The finding's exact shape: two addresses, so `addresses[0]` and "any of them"
  // are different sets. The policy is refused instead of picking one.
  assert.throws(
    () => guard.validateStagingPolicy([entry([COMMITTED, OTHER])]),
    (error) => error instanceof guard.TargetRefused && /commits 2 addresses/.test(error.message) && /Exactly one address/.test(error.message)
  );
  assert.throws(
    () => guard.resolveTarget({ BASE: `https://${HOST}/api/v1` }, { policy: [entry([COMMITTED, OTHER])] }),
    (error) => error instanceof guard.TargetRefused && /Exactly one address/.test(error.message)
  );
  // Even a repeated address is refused: the entry either names one address or it
  // is ambiguous, and "ambiguous" is not a reviewed policy.
  assert.throws(() => guard.validateStagingPolicy([entry([COMMITTED, COMMITTED])]), guard.TargetRefused);
  // The shipped policy has no such entry, and none may be added at run time.
  assert.deepEqual([...guard.STAGING_TARGETS], []);
});

test('no pin is derived from a multi-address entry by either runtime', () => {
  const target = approvedTarget(`https://${HOST}/api/v1`, [COMMITTED, OTHER]);

  // Not even the probe is allowed to confirm one of them.
  assert.throws(() => guard.verifyStagingIdentity(target, COMMITTED), guard.TargetRefused);
  assert.throws(() => guard.verifyStagingIdentity(target, OTHER), guard.TargetRefused);
  // And no function falls back to "the first one".
  assert.throws(() => guard.stagingHostsPin(target), guard.TargetRefused);
  assert.throws(() => guard.connectionPin(target, COMMITTED), guard.TargetRefused);
  assert.throws(() => guard.k6HostsPin(target, COMMITTED), guard.TargetRefused);
});

test('a multi-address entry is refused without sending the probe request', async (t) => {
  const real = await listener(t);
  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(real.base, ['127.0.0.1', '127.0.0.2'])),
    (error) => error.name === 'TargetRefused' && /Exactly one address/.test(error.message)
  );
  assert.equal(real.state.hits, 0, 'an entry k6 could not honour is refused before the probe');
});

// -------------------------------- 3. a probe outside the committed address

test('a probe that answers from any other address is refused and yields no pin', async (t) => {
  const real = await listener(t);
  let pin = null;
  let error = null;
  try {
    // The entry commits TEST-NET-3; the server really answers from loopback.
    pin = await proof.proveStagingIdentity(approvedTarget(real.base, [COMMITTED]));
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error, 'the proof must refuse');
  assert.equal(error.name, 'TargetRefused');
  assert.match(error.message, /answered from 127\.0\.0\.1/);
  assert.match(error.message, new RegExp(`approved staging address is ${COMMITTED.replace(/\./g, '\\.')}`));
  assert.equal(pin, null, 'a refused proof yields no pin, so no client and no hosts pin can be built from it');
  assert.equal(real.state.hits, 1, 'only the probe was sent');

  // The k6 decision refuses the same observation.
  const target = approvedTarget(real.base, [COMMITTED]);
  assert.throws(() => guard.k6HostsPin(target, '127.0.0.1'), guard.TargetRefused);
});

test('an address the entry does not commit is refused even when it is a valid IP', () => {
  const target = approvedTarget(`https://${HOST}/api/v1`, [COMMITTED]);
  for (const peer of [OTHER, '198.51.100.7', '10.0.0.5']) {
    assert.throws(() => guard.verifyStagingIdentity(target, peer), guard.TargetRefused, peer);
    assert.throws(() => guard.connectionPin(target, peer), guard.TargetRefused, peer);
    assert.throws(() => guard.k6HostsPin(target, peer), guard.TargetRefused, peer);
  }
});

// ------------------------------------------------------ 4. IP mismatch

test('the pin is not the probe address: a mismatch stops the run instead of sending the load', async (t) => {
  // The k6 lifecycle, in the order k6 performs it: the pin is chosen in the init
  // context, the probe runs later in `setup`.
  const target = approvedTarget(`https://${HOST}/api/v1`, [COMMITTED]);
  const pin = guard.stagingHostsPin(target);
  assert.deepEqual(pin, { [HOST]: COMMITTED }, 'the pin is fixed before any probe');

  // The probe answers from another address. There is no path that keeps the pin
  // and carries on: the decision refuses, so `setup` throws before a VU starts.
  assert.throws(() => guard.k6HostsPin(target, OTHER), guard.TargetRefused);
  assert.equal(pin[HOST], COMMITTED, 'and the refused run never gets a pin to use');

  // With a real connection the same mismatch is refused after one probe.
  const real = await listener(t);
  await assert.rejects(
    () => proof.proveStagingIdentity(approvedTarget(real.base, [OTHER])),
    (error) => error.name === 'TargetRefused' && /answered from 127\.0\.0\.1/.test(error.message)
  );
  assert.equal(real.state.hits, 1, 'nothing follows a refused proof');
});

// ------------------------------------- 5. Node and k6 decide identically

test('both runtimes reach the same verdict for every peer address', () => {
  const target = guard.resolveTarget({ BASE: `https://${HOST}/api/v1` }, { policy: [entry([COMMITTED])] });
  const peers = [COMMITTED, `::ffff:${COMMITTED}`, OTHER, '198.51.100.7', '', undefined, 'staging.r12.example.net'];

  for (const peer of peers) {
    let nodePin = null;
    let nodeError = null;
    try {
      nodePin = guard.connectionPin(target, peer);
    } catch (thrown) {
      nodeError = thrown;
    }

    let k6Pin = null;
    let k6Error = null;
    try {
      k6Pin = guard.k6HostsPin(target, peer);
    } catch (thrown) {
      k6Error = thrown;
    }

    const label = String(peer);
    if (nodeError || k6Error) {
      assert.ok(nodeError && k6Error, `${label}: both runtimes must refuse`);
      assert.equal(nodeError.name, 'TargetRefused', label);
      assert.equal(k6Error.name, 'TargetRefused', label);
      assert.equal(nodePin, null, `${label}: Node yields no pin`);
      assert.equal(k6Pin, null, `${label}: k6 yields no pin`);
    } else {
      assert.equal(k6Pin[HOST], nodePin, `${label}: k6 pins the address Node proved`);
      assert.deepEqual(k6Pin, guard.stagingHostsPin(target), `${label}: the pin is the committed address`);
    }
  }
});

test('the k6 script checks its init-context pin against the probe address', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');

  // The shared decision, imported rather than reimplemented.
  assert.match(script, /import \{[^}]*k6HostsPin[^}]*\} from '\.\/guard\.js'/);
  assert.match(script, /hosts: stagingHostsPin\(target\)/, 'the pin is the committed address');
  assert.match(script, /k6HostsPin\(target, probe\.remote_ip\)/, 'the pin is checked against the probe peer');
  assert.match(script, /JSON\.stringify\(provenPin\) !== JSON\.stringify\(options\.hosts\)/);
  assert.match(script, /maxRedirects: 0/);

  // The check lives in `setup`, before any VU starts.
  const setupAt = script.indexOf('export function setup()');
  const setupEnd = script.indexOf('\n}\n', setupAt);
  const checkAt = script.indexOf('k6HostsPin(target, probe.remote_ip)');
  assert.ok(setupAt > -1 && setupEnd > setupAt, 'the script must export a setup function');
  assert.ok(checkAt > setupAt && checkAt < setupEnd, 'the parity check runs inside setup');

  // No path picks "the first address" out of a list any more: the pin and the
  // proof both go through `committedAddress`, which refuses anything but one.
  const guardSource = read('tools/loadtest/guard.js');
  const bodyOf = (name) => {
    const start = guardSource.indexOf(`export function ${name}`);
    assert.ok(start > -1, `guard must export ${name}`);
    return guardSource.slice(start, guardSource.indexOf('\n}\n', start));
  };
  for (const name of ['stagingHostsPin', 'verifyStagingIdentity', 'connectionPin']) {
    const body = bodyOf(name);
    assert.match(body, /committedAddress\(/, `${name} must use the single committed address`);
    assert.equal(/addresses\[0\]/.test(body), false, `${name} must not take a list position`);
  }
  assert.match(guardSource, /export function committedAddress/);
  assert.match(guardSource, /export function k6HostsPin/);
  assert.match(guardSource, /export const STAGING_TARGETS = Object\.freeze\(\[/);
  assert.deepEqual([...guard.STAGING_TARGETS], [], 'the shipped policy still authorizes nothing');
});
