import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HealthController, readDeployedCommit } from '../modules/health/health.controller';

/**
 * `/health/db` is the detail probe an uptime monitor reads next to
 * `/health/ready`. It used to answer 200 while PostgreSQL was unreachable,
 * which made a dead database look healthy, so both branches are covered here.
 */

function fakeResponse() {
  const res: any = { statusCode: 200 };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  return res;
}

test('health/db answers 503 while the database is unreachable', async () => {
  const controller = new HealthController({
    query: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
    }
  } as any);
  const res = fakeResponse();
  const body = await controller.database(res);
  assert.equal(res.statusCode, 503, 'an unreachable database must not report 200');
  assert.deepEqual(body, { status: 'error', database: 'unavailable' });
});

test('health/db answers 200 with the migration count while the database is reachable', async () => {
  const controller = new HealthController({
    query: async (sql: string) => (/migrations/.test(sql) ? [{ migrations: 14 }] : [{ '?column?': 1 }])
  } as any);
  const res = fakeResponse();
  const body = await controller.database(res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(body, { status: 'ok', database: 'connected', migrations: 14 });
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
  const controller = new HealthController({ query: async () => [] } as any);
  const body = controller.health();
  assert.ok('deployedCommit' in body, 'the deploy agent needs this field to prove a release is live');
  assert.equal(body.status, 'ok');
});
