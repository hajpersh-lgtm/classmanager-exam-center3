'use strict';
/*
 * Load-harness safety and threshold contract.
 *
 * These tests are the executable form of the audit blockers: the target guard
 * must refuse production unconditionally, a remote target must need several
 * explicit confirmations, and the harness must publish the per-step thresholds
 * and integrity metrics the audit asked for. Nothing here performs a network
 * request — `fetch` is replaced with a throwing stub for the whole file, so a
 * regression that reaches for the network fails the test instead of the site.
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

test('a local target needs no confirmation and is not remote', () => {
  for (const base of [
    'http://localhost:4100/api/v1',
    'http://127.0.0.1:4100/api/v1',
    'http://[::1]:4100/api/v1',
    'http://api:4000/api/v1',
    'http://api-r12:4100/api/v1'
  ]) {
    const target = guard.resolveTarget({ BASE: base });
    assert.equal(target.remote, false, base);
    assert.equal(target.environment, 'local', base);
    assert.equal(target.base, base);
  }
});

test('the default target is local', () => {
  const target = guard.resolveTarget({});
  assert.equal(target.host, 'localhost');
  assert.equal(target.remote, false);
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

test('a remote target needs all three confirmations', () => {
  const base = 'https://load.example-staging.net/api/v1';
  const full = { BASE: base, LOADTEST_ENV: 'staging', ALLOW_REMOTE: '1', CONFIRM_REMOTE_TARGET: 'load.example-staging.net' };
  const target = guard.resolveTarget(full);
  assert.equal(target.remote, true);
  assert.equal(target.environment, 'staging');

  for (const [label, env] of [
    ['missing LOADTEST_ENV', { ...full, LOADTEST_ENV: undefined }],
    ['local environment', { ...full, LOADTEST_ENV: 'local' }],
    ['missing ALLOW_REMOTE', { ...full, ALLOW_REMOTE: undefined }],
    ['ALLOW_REMOTE=yes', { ...full, ALLOW_REMOTE: 'yes' }],
    ['missing CONFIRM_REMOTE_TARGET', { ...full, CONFIRM_REMOTE_TARGET: undefined }],
    ['wrong host confirmed', { ...full, CONFIRM_REMOTE_TARGET: 'other.example-staging.net' }]
  ]) {
    assert.throws(() => guard.resolveTarget(env), guard.TargetRefused, label);
  }
});

test('production is refused as an environment name for any target', () => {
  for (const base of ['http://localhost:4100/api/v1', 'https://load.example-staging.net/api/v1']) {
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
    'http://localhost:abc/x'
  ]) {
    assert.throws(() => guard.resolveTarget({ BASE: base }), guard.TargetRefused, JSON.stringify(base));
  }
  assert.throws(() => guard.parseTarget('https://'), guard.TargetRefused);
});

test('single-label names are local, public names are not', () => {
  assert.equal(guard.isLocalHost('api'), true);
  assert.equal(guard.isLocalHost('api-r12'), true);
  assert.equal(guard.isLocalHost('localhost'), true);
  assert.equal(guard.isLocalHost('127.0.0.1'), true);
  assert.equal(guard.isLocalHost('example.com'), false);
  assert.equal(guard.isLocalHost('exam.xdars.ir'), false);
});

test('reset/cleanup needs RESET confirmation and never reaches production', () => {
  const local = guard.resolveTarget({ BASE: 'http://localhost:4100/api/v1' });
  assert.throws(() => guard.assertDestructiveAllowed(local, {}), guard.TargetRefused);
  assert.throws(() => guard.assertDestructiveAllowed(local, { CONFIRM_RESET: 'yes' }), guard.TargetRefused);
  assert.doesNotThrow(() => guard.assertDestructiveAllowed(local, { CONFIRM_RESET: '1' }));

  const remote = guard.resolveTarget({
    BASE: 'https://load.example-staging.net/api/v1',
    LOADTEST_ENV: 'staging',
    ALLOW_REMOTE: '1',
    CONFIRM_REMOTE_TARGET: 'load.example-staging.net'
  });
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
  for (const step of ['login_ms', 'assignments_ms', 'start_ms', 'save_ms', 'submit_ms', 'result_ms']) {
    const line = new RegExp(`${step}: \\['p\\(95\\)<\\d+', 'p\\(99\\)<\\d+'\\]`).exec(script);
    assert.ok(line, `${step} must carry p(95) and p(99) thresholds`);
  }
  for (const gate of [
    'login_success',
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
    'cycles_completed'
  ]) {
    assert.match(script, new RegExp(`new (Rate|Counter)\\('${metric}'\\)`), `${metric} must be a metric`);
  }
  assert.match(script, /status === 409 \|\| status === 410 \|\| status === 423 \|\| status === 429/);
});

test('a duplicate submit is read from the real contract: 201 with duplicate:true', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  assert.match(script, /body\.duplicate === true/);
  assert.match(script, /duplicateSubmits\.add\(1\)/);
  // The retired assumption: a duplicate submit is not a 409.
  assert.equal(/duplicate[^\n]*status === 409/i.test(script), false);
});

test('one sign-in and one submit per VU, with the hold inside the iteration', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  assert.match(script, /executor: 'per-vu-iterations'/);
  assert.match(script, /iterations: 1/);
  assert.equal((script.match(/\/auth\/student\/login/g) || []).length, 1, 'exactly one login call site');
  assert.equal((script.match(/\/submit`/g) || []).length, 1, 'exactly one submit call site');
  assert.match(script, /THINK_MIN/);
  assert.match(script, /THINK_MAX/);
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
