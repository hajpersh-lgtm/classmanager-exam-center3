import test from 'node:test';
import assert from 'node:assert/strict';
import { GameContentTokenCleanup } from '../modules/games/game-content-token-cleanup.service';

/**
 * Housekeeping for `game_content_tokens`. The database itself is exercised by
 * the integration suite; these tests pin the contract: only expired rows are
 * targeted, runs never overlap, and a database error never escapes.
 */
function stubRepository(handler: (criteria: any) => Promise<any>) {
  const calls: any[] = [];
  const repository = {
    delete: (criteria: any) => {
      calls.push(criteria);
      return handler(criteria);
    }
  } as any;
  return { calls, repository };
}

test('token cleanup deletes only tokens whose expiry has passed', async () => {
  const { calls, repository } = stubRepository(async () => ({ affected: 2 }));
  const service = new GameContentTokenCleanup(repository);
  const now = new Date('2026-12-05T10:00:00.000Z');

  const outcome = await service.runOnce(now);

  assert.deepEqual(outcome, { skipped: false, deleted: 2, failed: false });
  assert.equal(calls.length, 1);
  const criteria = calls[0].expiresAt;
  assert.equal(criteria.type, 'lessThan', 'the delete is bounded by an expiry comparison, never a table wipe');
  assert.equal(criteria.value.getTime(), now.getTime());
});

test('token cleanup never overlaps itself', async () => {
  let release: (value: any) => void = () => undefined;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { calls, repository } = stubRepository(() => gate);
  const service = new GameContentTokenCleanup(repository);

  const first = service.runOnce();
  const second = await service.runOnce();
  assert.deepEqual(second, { skipped: true, deleted: 0, failed: false }, 'a tick during a running cleanup is a no-op');
  assert.equal(calls.length, 1, 'the database is asked once while a cleanup is in flight');

  release({ affected: 5 });
  assert.deepEqual(await first, { skipped: false, deleted: 5, failed: false });

  // The guard is released, so the next scheduled run works again.
  const third = await service.runOnce();
  assert.equal(third.skipped, false);
  assert.equal(calls.length, 2);
});

test('token cleanup reports a database error instead of throwing', async () => {
  let attempt = 0;
  const { calls, repository } = stubRepository(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('connection terminated unexpectedly');
    return { affected: 1 };
  });
  const service = new GameContentTokenCleanup(repository);

  const failed = await service.runOnce();
  assert.deepEqual(failed, { skipped: false, deleted: 0, failed: true });

  // A failed run must not wedge the guard: the next tick still runs.
  const recovered = await service.runOnce();
  assert.deepEqual(recovered, { skipped: false, deleted: 1, failed: false });
  assert.equal(calls.length, 2);
});
