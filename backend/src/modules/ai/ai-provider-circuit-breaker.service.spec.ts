import { AiProviderCircuitBreakerService } from './ai-provider-circuit-breaker.service';

describe('AiProviderCircuitBreakerService', () => {
  const candidate = {
    provider: { id: 'groq' },
    config: { model: 'qwen/qwen3.8-27b' }
  } as any;

  it('keeps a closed circuit available without writing a probe lease', async () => {
    const dataSource = { query: jest.fn().mockResolvedValue([{ state: 'closed' }]) } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await expect(service.filterAvailable('teacher.assistant', [candidate])).resolves.toEqual([candidate]);
    expect(dataSource.query).toHaveBeenCalledTimes(1);
  });

  it('excludes an open circuit until its cooldown expires', async () => {
    const dataSource = {
      query: jest.fn().mockResolvedValue([{
        state: 'open',
        opened_until: new Date(Date.now() + 60_000),
        probe_lease_until: null
      }])
    } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await expect(service.filterAvailable('teacher.assistant', [candidate])).resolves.toEqual([]);
    expect(dataSource.query).toHaveBeenCalledTimes(1);
  });

  it('allows only the worker that acquires the half-open lease to probe', async () => {
    const dataSource = {
      query: jest.fn()
        .mockResolvedValueOnce([{
          state: 'open',
          opened_until: new Date(Date.now() - 1),
          probe_lease_until: null
        }])
        .mockResolvedValueOnce([{ task_key: 'teacher.assistant' }])
    } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await expect(service.filterAvailable('teacher.assistant', [candidate])).resolves.toEqual([candidate]);
    expect(dataSource.query).toHaveBeenCalledTimes(2);
    expect(String(dataSource.query.mock.calls[1][0])).toContain('probe_lease_until');
  });

  it('does not count non-retryable errors toward circuit opening', async () => {
    const dataSource = { query: jest.fn() } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await service.recordRetryableFailure('teacher.assistant', 'groq', 'qwen/qwen3.8-27b', 'AI_INVALID_CREDENTIALS');
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('persists retryable failures using an atomic upsert', async () => {
    const dataSource = { query: jest.fn().mockResolvedValue([{ state: 'closed', failures: 2 }]) } as any;
    const service = new AiProviderCircuitBreakerService(dataSource);

    await service.recordRetryableFailure('teacher.assistant', 'groq', 'qwen/qwen3.8-27b', 'AI_TIMEOUT');
    expect(dataSource.query).toHaveBeenCalledTimes(1);
    expect(String(dataSource.query.mock.calls[0][0])).toContain('ON CONFLICT');
    expect(String(dataSource.query.mock.calls[0][0])).toContain('make_interval');
  });
});
