'use strict';
/*
 * Load-harness safety and threshold contract.
 *
 * These tests are the executable form of the audit blockers: the target guard
 * must refuse production unconditionally, "local" must be a closed list instead
 * of "anything without a dot", a remote target must be authorized only by an
 * audited entry (never by an environment variable) and must then prove its
 * identity by the address it answers from, and the harness must publish the
 * per-step thresholds and integrity metrics the audit asked for. Nothing here
 * performs a network request — `fetch` is replaced with a throwing stub for the
 * whole file, so a regression that reaches for the network fails the test
 * instead of the site.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const guardUrl = pathToFileURL(path.join(root, 'tools', 'loadtest', 'guard.js')).href;
const seedPath = path.join(root, 'tools', 'loadtest', 'seed.mjs');

// Any accidental network use in this file is a failure, not a request.
globalThis.fetch = () => {
  throw new Error('network access is not allowed in load-harness tests');
};

let guard = null;
before(async () => {
  guard = await import(guardUrl);
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ------------------------------------------------------------------ guard

test('a local target is a loopback address literal and is not remote', () => {
  for (const base of [
    'http://127.0.0.1:4100/api/v1',
    'http://127.10.20.30:4100/api/v1',
    'http://127.255.255.254:4100/api/v1',
    'http://[::1]:4100/api/v1'
  ]) {
    const target = guard.resolveTarget({ BASE: base });
    assert.equal(target.remote, false, base);
    assert.equal(target.environment, 'local', base);
    assert.equal(target.base, base);
    // The approved host is an address, so no runtime resolves anything for it.
    assert.notEqual(guard.normalizeAddress(target.host), '', `${base} must carry an address literal`);
  }
});

test('localhost, 0.0.0.0 and :: are refused: neither is a destination the guard can approve', () => {
  // `localhost` is a name whose answer depends on /etc/hosts, the resolver and
  // the stack's preference; `0.0.0.0`/`::` are bind addresses, not peers. Both
  // look local and neither proves where the connection went.
  for (const host of ['localhost', '0.0.0.0', '[::]']) {
    const base = `http://${host}:4100/api/v1`;
    assert.equal(guard.isLocalHost(host.replace(/^\[|\]$/g, '')), false, `${host} must not be local`);
    assert.throws(
      () => guard.resolveTarget({ BASE: base }),
      (error) =>
        error instanceof guard.TargetRefused && /not a loopback destination/.test(error.message) && /127\.0\.0\.1|\[::1\]/.test(error.message),
      host
    );
    // No policy and no flag makes one of them local either.
    assert.throws(
      () => guard.resolveTarget({ BASE: base, LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: host }),
      guard.TargetRefused,
      host
    );
  }
});

test('the default target is a loopback literal, not a name', () => {
  const target = guard.resolveTarget({});
  assert.equal(target.host, '127.0.0.1');
  assert.equal(target.base, 'http://127.0.0.1:4100/api/v1');
  assert.equal(target.remote, false);
  assert.equal(guard.DEFAULT_BASE, 'http://127.0.0.1:4100/api/v1');
});

test('an unknown single-label name is remote, not local', () => {
  // The finding: any name without a dot used to be treated as local, so a typo,
  // a search-domain expansion or a container on another network skipped every
  // staging confirmation.
  for (const host of ['api2', 'r12-api', 'web', 'db', 'exam-server', 'intranet']) {
    assert.equal(guard.isLocalHost(host), false, `${host} must not be local`);
    assert.throws(() => guard.resolveTarget({ BASE: `http://${host}:4100/api/v1` }), guard.TargetRefused, host);
  }
});

test('an unknown single-label name is remote and can never be confirmed by a flag', () => {
  for (const env of [
    { LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: 'loadtest-box' },
    { LOADTEST_ENV: 'staging' },
    {}
  ]) {
    assert.throws(
      () => guard.resolveTarget({ BASE: 'http://loadtest-box:4100/api/v1', ...env }),
      (error) => error instanceof guard.TargetRefused && /not an approved staging target/.test(error.message)
    );
  }
});

test('the production zone is refused even with every confirmation flag set', () => {
  for (const host of ['exam.xdars.ir', 'xdars.ir', 'www.xdars.ir', 'app.xdars.ir', 'staging.xdars.ir']) {
    assert.throws(
      () =>
        guard.resolveTarget({
          BASE: `https://${host}/api/v1`,
          LOADTEST_ENV: 'staging',
          ALLOW_REMOTE: '1',
          CONFIRM_REMOTE_TARGET: host,
          CONFIRM_RESET: '1'
        }),
      (error) => error instanceof guard.TargetRefused && /production zone/.test(error.message),
      host
    );
  }
});

test('the production refusal is case- and dot-insensitive', () => {
  for (const host of ['EXAM.XDARS.IR', 'Exam.Xdars.Ir.', 'exam.xdars.ir.']) {
    assert.throws(
      () =>
        guard.resolveTarget({
          BASE: `https://${host}/api/v1`,
          LOADTEST_ENV: 'staging',
          ALLOW_REMOTE: '1',
          CONFIRM_REMOTE_TARGET: host
        }),
      guard.TargetRefused,
      host
    );
  }
  assert.equal(guard.isProductionHost('EXAM.XDARS.IR.'), true);
});

// ------------------------------------------- the approved staging policy

/** A fixture policy: an audited entry, with TEST-NET-3 as its committed address. */
const POLICY = Object.freeze([
  Object.freeze({
    host: 'staging.r12.example.net',
    scheme: 'https',
    port: '443',
    addresses: Object.freeze(['203.0.113.10']),
    note: 'test fixture — never a real environment'
  })
]);
const STAGING_BASE = 'https://staging.r12.example.net/api/v1';

test('a remote target is refused unless an audited entry authorizes it, whatever the flags say', () => {
  // The finding: any alternative destination for the same server was acceptable
  // with three staging confirmations. No flag authorizes a remote target now.
  for (const env of [
    {},
    { LOADTEST_ENV: 'staging' },
    { LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: 'load.example-staging.net' },
    { LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: 'load.example-staging.net', CONFIRM_RESET: '1' }
  ]) {
    assert.throws(
      () => guard.resolveTarget({ BASE: 'https://load.example-staging.net/api/v1', ...env }),
      (error) => error instanceof guard.TargetRefused && /not an approved staging target/.test(error.message),
      JSON.stringify(env)
    );
  }
});

test('an approved entry authorizes exactly its host, scheme and port', () => {
  const target = guard.resolveTarget({ BASE: STAGING_BASE }, { policy: POLICY });
  assert.equal(target.remote, true);
  assert.equal(target.environment, 'staging');
  assert.equal(target.staging.host, 'staging.r12.example.net');

  for (const base of [
    'https://other.r12.example.net/api/v1', // another name
    'https://staging.r12.example.net:8443/api/v1', // another port
    'http://staging.r12.example.net/api/v1', // another scheme
    'https://staging.r12.example.net.evil.test/api/v1', // a suffix look-alike
    'https://sub.staging.r12.example.net/api/v1' // a subdomain of the entry
  ]) {
    assert.throws(() => guard.resolveTarget({ BASE: base }, { policy: POLICY }), guard.TargetRefused, base);
  }
});

test('a direct IP — public or private — is never authorized by flags or by an entry for another host', () => {
  for (const base of ['http://203.0.113.10:4100/api/v1', 'http://10.0.0.5:4100/api/v1', 'http://192.168.1.10/api/v1']) {
    assert.throws(
      () =>
        guard.resolveTarget(
          { BASE: base, LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: '203.0.113.10' },
          { policy: POLICY }
        ),
      (error) => error instanceof guard.TargetRefused && /not an approved staging target/.test(error.message),
      base
    );
  }
  // Even the committed address is not a target on its own: the entry names a
  // host, and only that host may be addressed.
  assert.throws(
    () => guard.resolveTarget({ BASE: 'https://203.0.113.10/api/v1' }, { policy: POLICY }),
    guard.TargetRefused
  );
});

test('a production address is refused even when an entry names it', () => {
  const polluted = [{ host: 'exam.xdars.ir', scheme: 'https', port: '443', addresses: ['203.0.113.10'] }];
  assert.throws(
    () => guard.validateStagingPolicy(polluted),
    (error) => error instanceof guard.TargetRefused && /production zone/.test(error.message)
  );
  assert.throws(
    () => guard.resolveTarget({ BASE: 'https://exam.xdars.ir/api/v1' }, { policy: polluted }),
    (error) => error instanceof guard.TargetRefused && /production zone/.test(error.message)
  );
});

test('a policy that could not prove an identity is refused instead of trusted', () => {
  const cases = [
    ['no addresses', { host: 'staging.r12.example.net', scheme: 'https', port: '443', addresses: [] }],
    ['no address list', { host: 'staging.r12.example.net', scheme: 'https', port: '443' }],
    ['a name instead of an address', { host: 'staging.r12.example.net', scheme: 'https', port: '443', addresses: ['staging.r12.example.net'] }],
    ['no port', { host: 'staging.r12.example.net', scheme: 'https', addresses: ['203.0.113.10'] }],
    ['no scheme', { host: 'staging.r12.example.net', port: '443', addresses: ['203.0.113.10'] }],
    ['a wildcard host', { host: '*.r12.example.net', scheme: 'https', port: '443', addresses: ['203.0.113.10'] }]
  ];
  for (const [label, entry] of cases) {
    assert.throws(() => guard.validateStagingPolicy([entry]), guard.TargetRefused, label);
  }
  assert.throws(() => guard.validateStagingPolicy(null), guard.TargetRefused);
  assert.throws(
    () => guard.validateStagingPolicy([POLICY[0], { ...POLICY[0], addresses: ['203.0.113.11'] }]),
    guard.TargetRefused,
    'two entries for one host and port are ambiguous'
  );
});

test('the identity of an approved target is proven by the address it answers from', () => {
  const target = guard.resolveTarget({ BASE: STAGING_BASE }, { policy: POLICY });
  assert.doesNotThrow(() => guard.verifyStagingIdentity(target, '203.0.113.10'));
  // A dual-stack socket reports the IPv4-mapped form; the same address passes.
  assert.doesNotThrow(() => guard.verifyStagingIdentity(target, '::ffff:203.0.113.10'));

  for (const [label, peer] of [
    ['another address', '198.51.100.7'],
    ['no address at all', undefined],
    ['an empty answer', ''],
    ['a hostname instead of an address', 'staging.r12.example.net']
  ]) {
    assert.throws(
      () => guard.verifyStagingIdentity(target, peer),
      (error) => error instanceof guard.TargetRefused && /identity|it answered from/.test(error.message),
      label
    );
  }
  // A local target has no remote environment to identify.
  assert.doesNotThrow(() => guard.verifyStagingIdentity(guard.resolveTarget({}), '198.51.100.7'));
});

test('an authorized remote target is pinned to its committed address for k6', () => {
  const target = guard.resolveTarget({ BASE: STAGING_BASE }, { policy: POLICY });
  assert.deepEqual(guard.stagingHostsPin(target), { 'staging.r12.example.net': '203.0.113.10' });
  assert.deepEqual(guard.stagingHostsPin(guard.resolveTarget({})), {}, 'a local target is not pinned');
});

test('the shipped policy authorizes no remote target', () => {
  assert.deepEqual([...guard.STAGING_TARGETS], [], 'no staging environment has been approved');
  assert.throws(
    () => guard.resolveTarget({ BASE: 'https://staging.example.net/api/v1', LOADTEST_ENV: 'staging' }),
    guard.TargetRefused
  );
});

test('production is refused as an environment name for any target', () => {
  for (const base of ['http://127.0.0.1:4100/api/v1', 'https://load.example-staging.net/api/v1']) {
    assert.throws(
      () =>
        guard.resolveTarget({
          BASE: base,
          LOADTEST_ENV: 'production',
          ALLOW_REMOTE: '1',
          CONFIRM_REMOTE_TARGET: 'load.example-staging.net'
        }),
      (error) => error instanceof guard.TargetRefused && /LOADTEST_ENV/.test(error.message),
      base
    );
  }
});

test('a malformed or non-http target is refused instead of defaulting', () => {
  for (const base of [
    'localhost:4100',
    'ftp://localhost/x',
    'http:///api/v1',
    'http://user:pass@localhost/x',
    'http://localhost:abc/x',
    'http://localhost:0/x',
    'http://localhost:65536/x',
    'http://localhost:99999/x',
    'http://localhost:4100:99/x',
    'http://exa mple.com/api/v1',
    'http://[zz]:4100/api/v1'
  ]) {
    assert.throws(() => guard.resolveTarget({ BASE: base }), guard.TargetRefused, JSON.stringify(base));
  }
  assert.throws(() => guard.parseTarget('https://'), guard.TargetRefused);
  // The boundaries themselves stay valid.
  assert.equal(guard.resolveTarget({ BASE: 'http://127.0.0.1:1/x' }).port, '1');
  assert.equal(guard.resolveTarget({ BASE: 'http://127.0.0.1:65535/x' }).port, '65535');
});

test('an IPv4 literal only counts as loopback when it really is 127.x with real octets', () => {
  assert.equal(guard.isLocalHost('127.0.0.1'), true);
  assert.equal(guard.isLocalHost('127.255.255.255'), true);
  assert.equal(guard.isLocalHost('127.0.0.256'), false);
  assert.equal(guard.isLocalHost('127.0.0.999'), false);
  assert.equal(guard.isLocalHost('10.0.0.5'), false);
  assert.equal(guard.isLocalHost('192.168.1.10'), false);
  assert.equal(guard.isLocalHost('example.com'), false);
  assert.equal(guard.isLocalHost('exam.xdars.ir'), false);
  // A private address is not local: it still needs the staging confirmations.
  assert.throws(() => guard.resolveTarget({ BASE: 'http://10.0.0.5:4100/api/v1' }), guard.TargetRefused);
});

test('a compose service name is never local, whatever it would resolve to', () => {
  // The finding: `api` and `api-r12` were local by name, so the guard never
  // looked at the address the connection reached. A service name is a claim
  // about the operator's setup, not about the destination.
  assert.deepEqual([...guard.RETIRED_LOCAL_ALIASES].sort(), ['api', 'api-r12']);
  assert.equal(guard.LOCAL_SERVICE_HOSTS, undefined, 'there is no hostname allowlist any more');
  for (const host of guard.RETIRED_LOCAL_ALIASES) {
    assert.equal(guard.isLocalHost(host), false, host);
    assert.throws(
      () => guard.resolveTarget({ BASE: `http://${host}:4100/api/v1` }),
      (error) =>
        error instanceof guard.TargetRefused && /compose service name|localhost:4100/.test(error.message),
      host
    );
  }
  // A loopback address literal is the documented replacement and stays allowed.
  assert.equal(guard.isLocalHost('127.0.0.1'), true);
  // `localhost` is a name, so it is not local either: its answer is whatever the
  // resolver says, which is the assumption this policy removed.
  assert.equal(guard.isLocalHost('localhost'), false);
  assert.equal(guard.isLocalHost('0.0.0.0'), false);
});

test('reset/cleanup needs RESET confirmation and never reaches production', () => {
  const local = guard.resolveTarget({ BASE: 'http://127.0.0.1:4100/api/v1' });
  assert.throws(() => guard.assertDestructiveAllowed(local, {}), guard.TargetRefused);
  assert.throws(() => guard.assertDestructiveAllowed(local, { CONFIRM_RESET: 'yes' }), guard.TargetRefused);
  assert.doesNotThrow(() => guard.assertDestructiveAllowed(local, { CONFIRM_RESET: '1' }));

  const remote = guard.resolveTarget({ BASE: STAGING_BASE }, { policy: POLICY });
  assert.throws(() => guard.assertDestructiveAllowed(remote, {}), guard.TargetRefused);
  assert.doesNotThrow(() => guard.assertDestructiveAllowed(remote, { CONFIRM_RESET: '1' }));

  // A production target can never be constructed, so it can never be reset.
  assert.throws(() => guard.resolveTarget({ BASE: 'https://exam.xdars.ir/api/v1' }), guard.TargetRefused);
});

// --------------------------------------------------------------- the script

test('the k6 script guards the target before it can send anything', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  const guardAt = script.indexOf('resolveTarget(__ENV)');
  const firstRequest = script.indexOf('http.post(');
  assert.ok(guardAt > -1, 'the script must call resolveTarget(__ENV)');
  assert.ok(firstRequest > -1, 'the script must send requests somewhere');
  assert.ok(guardAt < firstRequest, 'the guard must run before the first request is built');
  assert.match(script, /import \{[^}]*resolveTarget[^}]*\} from '\.\/guard\.js'/);
});

test('each measured step has its own p95/p99 threshold and the required 99% gates', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  for (const step of ['login_ms', 'me_ms', 'assignments_ms', 'start_ms', 'save_ms', 'submit_ms', 'result_ms']) {
    const line = new RegExp(`${step}: \\['p\\(95\\)<\\d+', 'p\\(99\\)<\\d+'\\]`).exec(script);
    assert.ok(line, `${step} must carry p(95) and p(99) thresholds`);
  }
  for (const gate of [
    'login_success',
    'me_success',
    'assignments_success',
    'start_success',
    'save_success',
    'submit_success',
    'result_success',
    'cycle_success'
  ]) {
    assert.match(script, new RegExp(`${gate}: \\['rate>=0\\.99'\\]`), `${gate} must gate at 99%`);
  }
  assert.match(script, /real_error_rate: \['rate<0\.01'\]/);
  // A semantically invalid 2xx fails the run instead of passing as a fast cycle.
  assert.match(script, /semantic_failures: \['count==0'\]/);
});

test('every threshold names a metric the script actually declares', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  const block = /thresholds: \{([\s\S]*?)\n  \}/.exec(script);
  assert.ok(block, 'the script must publish a thresholds block');
  const keys = [...block[1].matchAll(/^ {4}([a-z0-9_]+):/gm)].map((match) => match[1]);
  assert.ok(keys.length >= 15, `expected at least 15 thresholds, found ${keys.length}`);
  for (const key of keys) {
    assert.match(script, new RegExp(`new (Trend|Rate|Counter)\\('${key}'(?:,|\\))`), `${key} threshold has no metric`);
  }
});

test('controlled answers and real errors are counted separately', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  for (const metric of [
    'real_error_rate',
    'controlled_response_rate',
    'controlled_conflicts',
    'rate_limited_responses',
    'duplicate_submits',
    'answers_saved',
    'answer_save_failures',
    'attempts_started',
    'attempts_submitted',
    'results_received',
    'cycles_completed',
    'semantic_failures'
  ]) {
    assert.match(script, new RegExp(`new (Rate|Counter)\\('${metric}'\\)`), `${metric} must be a metric`);
  }
  assert.match(read('tools/loadtest/outcome.js'), /CONTROLLED_STATUSES = Object\.freeze\(\[409, 410, 423, 429\]\)/);
});

test('a duplicate submit is read from the real contract: 201 with duplicate:true', () => {
  const outcome = read('tools/loadtest/outcome.js');
  assert.match(outcome, /body\.duplicate === true/);
  assert.match(outcome, /DUPLICATE_SUBMIT/);
  assert.match(read('tools/loadtest/cycle.js'), /SEMANTIC_CODES\.DUPLICATE_SUBMIT/);
  // The retired assumption: a duplicate submit is not a 409.
  assert.equal(/duplicate[^\n]*status === 409/i.test(outcome), false);
});

test('one sign-in and one submit per VU, with the hold inside the iteration', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  const cycle = read('tools/loadtest/cycle.js');
  assert.match(script, /executor: 'per-vu-iterations'/);
  assert.match(script, /iterations: 1/);
  assert.equal((cycle.match(/\/auth\/student\/login/g) || []).length, 1, 'exactly one login call site');
  assert.equal((cycle.match(/\/submit`/g) || []).length, 1, 'exactly one submit call site');
  assert.match(cycle, /thinkMin/);
  assert.match(cycle, /thinkMax/);
});

test('no synthetic client address is sent unless SHARED_NAT_IP is set explicitly', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  assert.equal((script.match(/x-forwarded-for/g) || []).length, 1, 'one X-Forwarded-For assignment only');
  assert.match(script, /if \(SHARED_NAT_IP\) headers\['x-forwarded-for'\] = SHARED_NAT_IP;/);
  assert.equal(/clientIp\(/.test(script), false, 'the per-VU synthetic address generator must be gone');
});

test('the seeder runs the same guard before it builds a request', () => {
  const seed = fs.readFileSync(seedPath, 'utf8');
  const guardAt = seed.indexOf('resolveTarget(env)');
  const firstCall = seed.indexOf('await call(');
  assert.ok(guardAt > -1 && firstCall > -1);
  assert.ok(guardAt < firstCall, 'the guard must run before the first API call');
  assert.match(seed, /assertDestructiveAllowed\(target, env\)/);
  // The seeder must not read or re-implement a bypass flag of its own.
  assert.equal(/env\.ALLOW_REMOTE|process\.env\.ALLOW_REMOTE/.test(seed), false, 'remote confirmation lives in the guard, not in the seeder');
});
