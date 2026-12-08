import test from 'node:test';
import assert from 'node:assert/strict';
import { HealthController } from '../modules/health/health.controller';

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
