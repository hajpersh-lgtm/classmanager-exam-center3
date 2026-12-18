'use strict';
/*
 * Scenario capacity: the hold window, the save cap and the soak.
 *
 * The audit finding: `MAX_SAVES` (200 by default) ended the save loop long
 * before a multi-hour HOLD did, so a documented four-hour soak was really a few
 * minutes of activity followed by idle VUs — and nothing said so.
 *
 * The rule these tests pin: the cap is derived from HOLD and THINK_MIN, an
 * explicit cap below that capacity is refused at init, and a run that still
 * reaches its cap early reports a scenario failure. No network is used.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

globalThis.fetch = () => {
  throw new Error('network access is not allowed in load-harness tests');
};

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const budgetUrl = pathToFileURL(path.join(root, 'tools', 'loadtest', 'hold-budget.js')).href;

let budget = null;
before(async () => {
  budget = await import(budgetUrl);
});

test('capacity follows the window and the minimum think time', () => {
  assert.equal(budget.requiredSaveCapacity(60, 15), 5);
  assert.equal(budget.requiredSaveCapacity(30, 5), 7);
  assert.equal(budget.requiredSaveCapacity(1800, 15), 121);
  assert.equal(budget.requiredSaveCapacity(14400, 15), 961);
});

test('the four-hour soak is four hours of activity, not a capped burst', () => {
  const resolved = budget.resolveSaveBudget({ holdSeconds: 14400, thinkMinSeconds: 15 });
  assert.equal(resolved.explicit, false);
  assert.equal(resolved.maxSaves, 961);
  // 961 saves at the minimum 15 s gap cover the whole 14 400 s window.
  assert.ok((resolved.maxSaves - 1) * 15 >= 14400 - 15, 'the cap must cover the hold window');
});

test('a cap below the window is refused instead of shortening the run', () => {
  // The retired default: 200 saves can not keep a VU busy for four hours.
  assert.throws(
    () => budget.resolveSaveBudget({ holdSeconds: 14400, thinkMinSeconds: 15, maxSaves: 200 }),
    (error) => /MAX_SAVES=200 would end the hold early/.test(error.message) && /961/.test(error.message)
  );
  assert.throws(
    () => budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 15, maxSaves: 4 }),
    /MAX_SAVES=4/
  );
});

test('an explicit cap at or above the capacity is honoured', () => {
  assert.equal(budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 15, maxSaves: 5 }).maxSaves, 5);
  const roomy = budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 15, maxSaves: 40 });
  assert.equal(roomy.maxSaves, 40);
  assert.equal(roomy.explicit, true);
});

test('junk input is refused instead of guessed', () => {
  assert.throws(() => budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 15, maxSaves: 'many' }), /MAX_SAVES/);
  assert.throws(() => budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 15, maxSaves: 0 }), /MAX_SAVES/);
  assert.throws(() => budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 0 }), /THINK_MIN/);
  assert.throws(() => budget.resolveSaveBudget({ holdSeconds: 0, thinkMinSeconds: 15 }), /HOLD/);
  assert.throws(() => budget.resolveSaveBudget({ holdSeconds: 60, thinkMinSeconds: 'x' }), /THINK_MIN/);
});

test('the harness derives the cap instead of hardcoding one', () => {
  const script = read('tools/loadtest/k6-exam-cycle.js');
  assert.match(script, /resolveSaveBudget\(\{ holdSeconds: HOLD, thinkMinSeconds: THINK_MIN, maxSaves: __ENV\.MAX_SAVES \}\)/);
  assert.equal(/__ENV\.MAX_SAVES \|\| 200/.test(script), false, 'the fixed 200-save default must be gone');
  assert.equal(/__ENV\.MAX_SAVES \|\| \d+/.test(script), false, 'no fixed fallback may replace the derived cap');
  // The scenario still declares its window, including the hold.
  assert.match(script, /maxDuration: `\$\{Math\.ceil\(RAMP \+ HOLD \+ 180\)\}s`/);
  // A truncated hold fails the run's own checks.
  assert.match(script, /'hold window kept'/);
});

test('the soak is documented with its real capacity', () => {
  const readme = read('tools/loadtest/README.md');
  assert.match(readme, /HOLD=14400/);
  assert.match(readme, /961/);
  const plan = read('docs/R12-LOAD-TESTING-PLAN.md');
  assert.match(plan, /961|14400/);
});
