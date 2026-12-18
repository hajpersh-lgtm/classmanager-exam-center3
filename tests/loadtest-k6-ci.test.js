'use strict';
/*
 * The k6 CI step is runtime validation, not a load test.
 *
 * `k6 inspect` executes the script's init context — the target guard, the fixture
 * reads and the exported options — and prints those options as JSON. It starts no
 * VU, runs no scenario and sends no request. This test pins that shape: a pinned
 * k6 version with its published checksum, a loopback target, fixtures fabricated
 * inside the job, and no `k6 run` anywhere in the workflow, so a later edit can
 * not quietly turn CI into traffic against a real environment.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');

/** The text of one CI job, up to the next job at the same indentation. */
function job(name) {
  const start = workflow.indexOf(`\n  ${name}:`);
  assert.ok(start > -1, `CI must define the ${name} job`);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n  [a-z][a-z0-9-]*:/);
  return next === -1 ? rest : rest.slice(0, next);
}

test('CI validates the k6 script with the official tool at a pinned version', () => {
  const loadtest = job('loadtest');

  // A version and its published checksum, both pinned: a different archive fails.
  assert.match(loadtest, /K6_VERSION: v0\.54\.0/);
  assert.match(loadtest, /K6_SHA256: [0-9a-f]{64}/);
  assert.match(loadtest, /sha256sum -c -/);
  assert.match(loadtest, /k6 inspect/);

  // Only a loopback literal and fixtures fabricated in the job.
  assert.match(loadtest, /-e BASE=http:\/\/127\.0\.0\.1:4100\/api\/v1/);
  assert.match(loadtest, /fixtures\.json/);
  assert.match(loadtest, /students\.json/);

  // The refusal is proven in k6's init context, before a request can be built.
  assert.match(loadtest, /-e BASE=http:\/\/localhost:4100\/api\/v1/);
  assert.match(loadtest, /not a loopback destination/);

  // Destination pinning is validated in the same job, against fabricated
  // policies: the pin k6 fixed in its init context has to be the address the
  // probe proved, and a multi-address entry is refused before the probe.
  assert.match(loadtest, /node --test tests\/loadtest-k6-destination-parity\.test\.js/);

  // Only `k6 inspect`: no load, cloud or archive run — and no real environment.
  const withoutRunnerLabels = loadtest.replace(/runs-on/g, '');
  assert.equal(/\bk6\s+(run|cloud|archive)\b/.test(withoutRunnerLabels), false, 'CI must never run a load test');
  assert.equal(/"\$RUNNER_TEMP\/k6"\s+(run|cloud|archive)\b/.test(withoutRunnerLabels), false);
  // Comments may explain the policy; no command may name a real environment.
  const commands = withoutRunnerLabels
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  assert.equal(/STAGING_TARGETS|xdars\.ir|staging\./i.test(commands), false, 'CI names no real environment');
});
