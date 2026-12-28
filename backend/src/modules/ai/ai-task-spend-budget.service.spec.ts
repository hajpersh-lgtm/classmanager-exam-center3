import test from 'node:test';
import assert from 'node:assert/strict';
import { AiTaskSpendBudgetService } from './ai-task-spend-budget.service';

function mockSource(responses: any[]) {
  const calls: any[] = [];
  const query = async (sql: string, params?: any[]) => {
    calls.push({ sql, params });
    return responses.shift() ?? [];
  };
  return {
    calls,
    source: {
      query,
      transaction: async (work: (tx: any) => Promise<any>) => work({ query })
    } as any
  };
}

test('tasks without an explicit spend budget preserve unlimited legacy behavior', async () => {
  const mock = mockSource([[{ day: '2026-12-28' }], [], []]);
  const service = new AiTaskSpendBudgetService(mock.source, {} as any);

  assert.equal(await service.reserve('teacher.assistant', 'groq', 'qwen/qwen3.8-27b', 'hello', undefined, 500), null);
  assert.equal(mock.calls.length, 3);
  assert.match(mock.calls[1].sql, /pg_advisory_xact_lock/);
});

test('reservation is atomic and snapshots a verified price card before dispatch', async () => {
  const mock = mockSource([
    [{ day: '2026-12-28' }], [], [{ daily_budget_usd: '5' }],
    [{ input_usd_per_million: '1', output_usd_per_million: '2', version: 3 }],
    [], [{ spent_usd: '0', reserved_usd: '0' }], [],
    [{ id: '41' }]
  ]);
  const service = new AiTaskSpendBudgetService(mock.source, {} as any);

  const reservation = await service.reserve(
    'teacher.assistant', 'groq', 'qwen/qwen3.8-27b', 'x'.repeat(100), undefined, 1000
  );

  assert.deepEqual(reservation, {
    id: '41', taskKey: 'teacher.assistant', provider: 'groq',
    model: 'qwen/qwen3.8-27b', reservedUsd: 0.00275
  });
  assert.match(mock.calls[1].sql, /pg_advisory_xact_lock/);
  assert.match(mock.calls[2].sql, /FOR UPDATE/);
  assert.match(mock.calls[3].sql, /verified = true/);
  assert.match(mock.calls[7].sql, /price_version/);
});

test('a zero task budget rejects before creating a provider reservation', async () => {
  const mock = mockSource([
    [{ day: '2026-12-28' }], [], [{ daily_budget_usd: '0' }],
    [{ input_usd_per_million: '1', output_usd_per_million: '2', version: 1 }],
    [], [{ spent_usd: '0', reserved_usd: '0' }], []
  ]);
  const service = new AiTaskSpendBudgetService(mock.source, {} as any);

  await assert.rejects(
    service.reserve('exam.grading', 'groq', 'qwen/qwen3.8-27b', 'prompt', undefined, 1000),
    (error: any) => error?.code === 'RATE_LIMITED'
  );
  assert.equal(mock.calls.some((call) => /INSERT INTO ai_task_spend_reservations/.test(call.sql)), false);
});

test('settlement locks in a consistent order and charges token usage against the price snapshot', async () => {
  const mock = mockSource([
    [{ task_key: 'teacher.assistant', utc_day: '2026-12-28' }], [], [],
    [{ state: 'reserved', reserved_usd: '0.01', input_rate_snapshot: '1', output_rate_snapshot: '2', utc_day: '2026-12-28' }],
    [], []
  ]);
  const service = new AiTaskSpendBudgetService(mock.source, {} as any);

  await service.settle({
    id: '41', taskKey: 'teacher.assistant', provider: 'groq',
    model: 'qwen/qwen3.8-27b', reservedUsd: 0.01
  }, { promptTokens: 1000, completionTokens: 2000 }, true);

  assert.match(mock.calls[1].sql, /pg_advisory_xact_lock/);
  assert.match(mock.calls[2].sql, /ai_task_spend_daily.*FOR UPDATE/s);
  assert.match(mock.calls[3].sql, /ai_task_spend_reservations.*FOR UPDATE/s);
  assert.deepEqual(mock.calls[4].params, ['teacher.assistant', '2026-12-28', '0.01', 0.005]);
});

test('already-settled reservations are idempotent', async () => {
  const mock = mockSource([
    [{ task_key: 'teacher.assistant', utc_day: '2026-12-28' }], [], [],
    [{ state: 'settled', reserved_usd: '0.01', utc_day: '2026-12-28' }]
  ]);
  const service = new AiTaskSpendBudgetService(mock.source, {} as any);

  await service.settle({
    id: '41', taskKey: 'teacher.assistant', provider: 'groq',
    model: 'qwen/qwen3.8-27b', reservedUsd: 0.01
  }, { promptTokens: 1000, completionTokens: 2000 }, true);

  assert.equal(mock.calls.length, 4);
});
