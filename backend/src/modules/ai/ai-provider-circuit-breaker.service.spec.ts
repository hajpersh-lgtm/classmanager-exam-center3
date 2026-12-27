import test from 'node:test';
import assert from 'node:assert/strict';
import { AiProviderCircuitBreakerService } from './ai-provider-circuit-breaker.service';

test('closed circuits remain available without acquiring a probe lease', async () => {
  const candidate = {
    provider: { id: 'groq' },
    config: { model: 'qwen/qwen3.8-27b' }
  } as any;

  {
    const calls: any[] = [];
    const dataSource = { query: async (...args: any[]) => { calls.push(args); return [{ state: 'closed' }]; } } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    assert.deepEqual(await service.filterAvailable('teacher.assistant', [candidate]), [candidate]);
    assert.equal(calls.length, 1);
  }
);

test('open circuits are excluded until cooldown expires', async () => {
    const calls: any[] = [];
    const dataSource = {
      query: async (...args: any[]) => { calls.push(args); return [{
        state: 'open',
        opened_until: new Date(Date.now() + 60_000),
        probe_lease_until: null
      }]; }
    } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    assert.deepEqual(await service.filterAvailable('teacher.assistant', [candidate]), []);
    assert.equal(calls.length, 1);
  });

test('only the worker that acquires the half-open lease may probe', async () => {
    const calls: any[] = [];
    const responses = [[{
          state: 'open',
          opened_until: new Date(Date.now() - 1),
          probe_lease_until: null
        }], [{ task_key: 'teacher.assistant' }]];
    const dataSource = { query: async (...args: any[]) => { calls.push(args); return responses.shift(); } } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    assert.deepEqual(await service.filterAvailable('teacher.assistant', [candidate]), [candidate]);
    assert.equal(calls.length, 2);
    assert.match(String(calls[1][0]), /probe_lease_until/);
  }
);

test('non-retryable errors do not count toward circuit opening', async () => {
    const calls: any[] = [];
    const dataSource = { query: async (...args: any[]) => { calls.push(args); return []; } } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await service.recordRetryableFailure('teacher.assistant', 'groq', 'qwen/qwen3.8-27b', 'AI_INVALID_CREDENTIALS');
    assert.equal(calls.length, 0);
  }
);

test('retryable failures are persisted with an atomic upsert', async () => {
    const calls: any[] = [];
    const dataSource = { query: async (...args: any[]) => { calls.push(args); return [{ state: 'closed', failures: 2 }]; } } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await service.recordRetryableFailure('teacher.assistant', 'groq', 'qwen/qwen3.8-27b', 'AI_TIMEOUT');
    assert.equal(calls.length, 1);
    assert.match(String(calls[0][0]), /ON CONFLICT/);
    assert.match(String(calls[0][0]), /make_interval/);
  }
);
