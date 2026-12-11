import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HealthController, readDeployedCommit } from '../modules/health/health.controller';

/**
 * The public health surface.
 *
 * Phase I-2 split it: `/health` and `/health/live` are liveness, `/health/ready`
 * (and the `/health/db` compatibility alias) are readiness, and neither returns
 * a diagnostic. `/health` is the one documented exception: it also carries the
 * release identity (`version`, `apiVersion`, `deployedCommit`, `time`) because
 * the cPanel deploy agent proves a release is live by comparing
 * `deployedCommit` with the commit it just wrote. It still exposes no secret, no
 * host, no database detail and no internal diagnostic. The detailed report
 * lives behind Super Admin authorization in the health centre, so nothing here
 * may answer with a migration count, a latency table or a database message.
 */

function fakeResponse() {
  const res: any = { statusCode: 200 };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  return res;
}

function controllerWith(ready: boolean) {
  return new HealthController({
    readiness: async () => ({ ready, checkedAt: new Date().toISOString() })
  } as any);
}

test('health/ready answers 503 while the database is unreachable', async () => {
  const res = fakeResponse();
  const body = await controllerWith(false).ready(res);
  assert.equal(res.statusCode, 503, 'an unreachable database must not report 200');
  assert.deepEqual(body, { status: 'error' });
});

test('health/ready answers 200 while the database is reachable', async () => {
  const res = fakeResponse();
  const body = await controllerWith(true).ready(res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(body, { status: 'ok' });
});

test('health/db keeps the readiness contract but returns no diagnostics', async () => {
  const res = fakeResponse();
  const body = await controllerWith(true).database(res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(body, { status: 'ok' }, 'the migration count is no longer public');
  assert.equal('migrations' in body, false);

  const failing = fakeResponse();
  const failed = await controllerWith(false).database(failing);
  assert.equal(failing.statusCode, 503);
  assert.deepEqual(failed, { status: 'error' });
});

test('liveness answers without touching a dependency', () => {
  const body = controllerWith(false).live();
  assert.deepEqual(body, { status: 'ok' });
});

/**
 * The deploy agent proves a release is live by comparing the commit this
 * process reports with the one it just wrote. That only works if the value is
 * read from the application root and refused when it is not a real SHA.
 */
test('the deployed commit is read from the application root, and only when it is a SHA', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-deployed-'));
  assert.equal(readDeployedCommit(root), null, 'no marker file means no claim about the commit');

  const sha = 'a'.repeat(40);
  fs.writeFileSync(path.join(root, '.deployed-sha'), `${sha}\n`);
  assert.equal(readDeployedCommit(root), sha);

  fs.writeFileSync(path.join(root, '.deployed-sha'), 'not-a-commit\n');
  assert.equal(readDeployedCommit(root), null, 'a malformed marker is not reported as a commit');

  fs.rmSync(root, { recursive: true, force: true });
});

test('health reports the deployed commit field the deploy agent checks', () => {
  const body = controllerWith(true).health();
  assert.ok('deployedCommit' in body, 'the deploy agent needs this field to prove a release is live');
  assert.equal(body.status, 'ok');
  // The public liveness body carries no per-component detail.
  assert.equal('checks' in body, false);
  assert.equal('uptimeSeconds' in body, false);
});

/**
 * The documented metadata exception: release identity only. This is the guard
 * that keeps a future diagnostic from being added to the unauthenticated route
 * — the deploy agent's contract needs `deployedCommit`, not the health report.
 */
test('the public /health metadata exception exposes no secret, host or diagnostic', () => {
  const body = controllerWith(true).health();
  assert.deepEqual(
    Object.keys(body).sort(),
    ['apiVersion', 'application', 'deployedCommit', 'status', 'time', 'version'],
    'only release identity is public'
  );
  for (const value of Object.values(body)) {
    assert.ok(value === null || ['string', 'number'].includes(typeof value), 'every field is a scalar');
  }
  const serialized = JSON.stringify(body);
  for (const forbidden of [
    'postgres://',
    'password',
    'DATABASE_URL',
    'checks',
    'latencyMs',
    'migrations',
    'recentErrors',
    'uptimeSeconds',
    'incidents',
    'stack',
    'host'
  ]) {
    assert.equal(serialized.includes(forbidden), false, `the public body must not carry "${forbidden}"`);
  }
});
