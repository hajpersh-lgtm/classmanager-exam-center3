import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../common/errors';
import { Principal } from '../common/principal';
import { AiGatewayService } from '../modules/ai/ai-gateway.service';
import { aiErrors } from '../modules/ai/ai.errors';
import {
  AiProvider,
  AiProviderError,
  AiProviderRequest,
  AiProviderResponse
} from '../modules/ai/providers/ai-provider';
import { AiProviderRegistry, createDefaultProviderRegistry } from '../modules/ai/providers/registry';
import { MockAiProvider } from '../modules/ai/providers/mock.provider';

const teacher: Principal = {
  kind: 'user',
  userId: '11111111-1111-1111-1111-111111111111',
  sessionId: '22222222-2222-2222-2222-222222222222'
};

const SECRET = 'sk-test-ai-credential-sentinel';

const ENV_KEYS = ['AI_PROVIDER', 'AI_MODEL', 'AI_API_KEY', 'AI_TIMEOUT_MS', 'AI_PROVIDER_SETTINGS', 'NODE_ENV'] as const;

/** Runs a check with a temporary environment, restoring every key afterwards. */
async function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, run: () => Promise<void>) {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

class StubProvider implements AiProvider {
  readonly requiresApiKey = true;
  calls = 0;

  constructor(
    readonly id: string,
    private readonly run: (request: AiProviderRequest) => Promise<AiProviderResponse>
  ) {}

  async generate(request: AiProviderRequest): Promise<AiProviderResponse> {
    this.calls += 1;
    return this.run(request);
  }
}

function harness(
  providers: AiProvider[],
  options: { reserve?: () => Promise<any>; recordFails?: boolean; taskRouter?: any; circuitBreaker?: any } = {}
) {
  const recorded: any[] = [];
  const refunds: Array<{ eventId: string; userId: string; period: string }> = [];
  const quota = {
    reserve: options.reserve || (async () => ({ period: '2026-12-05', limit: 10, used: 1, remaining: 9 })),
    refund: async (eventId: string, userId: string, period: string) => {
      refunds.push({ eventId, userId, period });
      return true;
    },
    summary: async () => ({ period: '2026-12-05', limit: 10, used: 1, remaining: 9 }),
    setLimit: async () => undefined,
    limitFor: async () => 10,
    used: async () => 0
  };
  const usage = {
    record: async (event: any) => {
      if (options.recordFails) throw new Error('ledger unavailable');
      recorded.push(event);
      return `event-${recorded.length}`;
    },
    listForUser: async () => []
  };
  const registry = new AiProviderRegistry(providers);
  // The gateway also asks the platform gates before calling a provider; these
  // unit tests exercise provider routing, so both gates are open.
  const flags = { isEnabled: async () => true };
  const settings = { get: async () => true };
  const taskRouter = options.taskRouter || { resolve: async () => null };
  const gateway = new AiGatewayService(registry, quota as any, usage as any, flags as any, settings as any, taskRouter as any, options.circuitBreaker);
  return { gateway, recorded, refunds, registry };
}


test('preflight route defers half-open circuit probe until provider dispatch', async () => {
  const provider = new StubProvider('alpha', async () => ({ text: 'dispatched' }));
  const route: any = {
    taskKey: 'teacher.assistant',
    mode: 'manual',
    requiresJson: false,
    allowFallback: false,
    maxAttempts: 1,
    candidates: [{
      provider,
      config: { provider: 'alpha', model: 'model-a', apiKey: SECRET, timeoutMs: 2000, providerSettings: {} }
    }],
    circuitBreakerDeferred: true
  };
  let resolveOptions: any = null;
  const breakerCalls: string[] = [];
  const { gateway } = harness([provider], {
    taskRouter: {
      resolve: async (_taskKey: string, _config: any, options: any) => {
        resolveOptions = options;
        return route;
      }
    },
    circuitBreaker: {
      filterAvailable: async (taskKey: string, candidates: any[]) => {
        breakerCalls.push(taskKey);
        return candidates;
      }
    }
  });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    const preflight = await gateway.resolveTaskRoute('teacher.assistant');
    assert.equal(resolveOptions?.deferCircuitBreaker, true);
    assert.equal(breakerCalls.length, 0, 'preflight must not consume the half-open probe lease');
    const result = await gateway.generateTask(teacher, 'teacher.assistant', {
      feature: 'test.deferred-circuit',
      prompt: 'anonymized',
      dataMinimized: true
    }, preflight);
    assert.equal(result.text, 'dispatched');
    assert.deepEqual(breakerCalls, ['teacher.assistant'], 'the probe is acquired once at dispatch');
    assert.equal(provider.calls, 1);
  });
});

test('task router falls back on transient provider failures and charges one teacher quota slot', async () => {
  const alpha = new StubProvider('alpha', async () => {
    throw new AiProviderError('AI_RATE_LIMITED');
  });
  const beta = new StubProvider('beta', async (request) => ({
    text: `beta:${request.model}`,
    usage: { totalTokens: 7 }
  }));
  const candidates = [
    { provider: alpha, config: { provider: 'alpha', model: 'model-a', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } },
    { provider: beta, config: { provider: 'beta', model: 'model-b', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } }
  ];
  const route = {
    taskKey: 'teacher.assistant',
    mode: 'manual',
    requiresJson: false,
    allowFallback: true,
    maxAttempts: 2,
    candidates
  };
  let reservations = 0;
  const { gateway, recorded, refunds } = harness([alpha, beta], {
    taskRouter: { resolve: async () => route },
    reserve: async () => {
      reservations += 1;
      return { period: '2026-12-05', limit: 10, used: 1, remaining: 9 };
    }
  });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    const result = await gateway.generateTask(teacher, 'teacher.assistant', {
      feature: 'test.task-routing',
      prompt: 'Summarize this anonymized class pattern.',
      dataMinimized: true
    });
    assert.equal(result.provider, 'beta');
    assert.equal(result.model, 'model-b');
    assert.equal(result.routing?.fallbackUsed, true);
    assert.equal(result.routing?.attemptCount, 2);
    assert.equal(alpha.calls, 1);
    assert.equal(beta.calls, 1);
  });

  assert.equal(reservations, 1, 'fallback attempts share one teacher quota reservation');
  assert.deepEqual(recorded.map((event) => event.status), ['failed', 'succeeded']);
  assert.equal(recorded[0].errorCode, 'AI_RATE_LIMITED');
  assert.equal(refunds.length, 0, 'successful fallback consumes the single reserved request');
});

test('task routing does not fall back after invalid credentials', async () => {
  const alpha = new StubProvider('alpha', async () => {
    throw new AiProviderError('AI_INVALID_CREDENTIALS');
  });
  const beta = new StubProvider('beta', async () => ({ text: 'must not run' }));
  const route = {
    taskKey: 'teacher.assistant',
    mode: 'manual',
    requiresJson: false,
    allowFallback: true,
    maxAttempts: 2,
    candidates: [
      { provider: alpha, config: { provider: 'alpha', model: 'model-a', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } },
      { provider: beta, config: { provider: 'beta', model: 'model-b', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } }
    ]
  };
  const { gateway, refunds } = harness([alpha, beta], { taskRouter: { resolve: async () => route } });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generateTask(teacher, 'teacher.assistant', {
        feature: 'test.invalid-credentials',
        prompt: 'anonymized',
        dataMinimized: true
      }),
      (error: any) => error.code === 'AI_INVALID_CREDENTIALS'
    );
  });
  assert.equal(alpha.calls, 1);
  assert.equal(beta.calls, 0);
  assert.equal(refunds.length, 1);
});

test('task routing does not fall back after provider access denial or geographic restriction', async () => {
  for (const providerCode of ['AI_PROVIDER_ACCESS_DENIED', 'AI_PROVIDER_REGION_RESTRICTED']) {
    const alpha = new StubProvider('alpha', async () => {
      throw new AiProviderError(providerCode as any);
    });
    const beta = new StubProvider('beta', async () => ({ text: 'must not run' }));
    const route = {
      taskKey: 'teacher.assistant',
      mode: 'manual',
      requiresJson: false,
      allowFallback: true,
      maxAttempts: 2,
      candidates: [
        { provider: alpha, config: { provider: 'alpha', model: 'model-a', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } },
        { provider: beta, config: { provider: 'beta', model: 'model-b', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } }
      ]
    };
    const { gateway, refunds } = harness([alpha, beta], { taskRouter: { resolve: async () => route } });

    await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
      await assert.rejects(
        () => gateway.generateTask(teacher, 'teacher.assistant', {
          feature: 'test.provider-access',
          prompt: 'anonymized',
          dataMinimized: true
        }),
        (error: any) => error.code === 'AI_PROVIDER_REJECTED'
      );
    });
    assert.equal(alpha.calls, 1, providerCode);
    assert.equal(beta.calls, 0, `${providerCode}: access failures must not trigger fallback`);
    assert.equal(refunds.length, 1, `${providerCode}: reserve must be refunded`);
  }
});

test('task routing does not fall back after a provider rejects its request configuration', async () => {
  const alpha = new StubProvider('alpha', async () => {
    throw new AiProviderError('AI_PROVIDER_REJECTED');
  });
  const beta = new StubProvider('beta', async () => ({ text: 'must not run' }));
  const route = {
    taskKey: 'teacher.assistant',
    mode: 'manual',
    requiresJson: false,
    allowFallback: true,
    maxAttempts: 2,
    candidates: [
      { provider: alpha, config: { provider: 'alpha', model: 'bad-model', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } },
      { provider: beta, config: { provider: 'beta', model: 'good-model', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } }
    ]
  };
  const { gateway, refunds } = harness([alpha, beta], { taskRouter: { resolve: async () => route } });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'bad-model', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generateTask(teacher, 'teacher.assistant', {
        feature: 'test.provider-rejected',
        prompt: 'anonymized',
        dataMinimized: true
      }),
      (error: any) => error.code === 'AI_PROVIDER_REJECTED'
    );
  });
  assert.equal(alpha.calls, 1);
  assert.equal(beta.calls, 0);
  assert.equal(refunds.length, 1);
});

test('high-sensitivity tasks require server-side data minimization and force JSON mode', async () => {
  const alpha = new StubProvider('alpha', async (request) => {
    assert.equal(request.json, true);
    return { text: 'not json' };
  });
  const beta = new StubProvider('beta', async (request) => {
    assert.equal(request.json, true);
    return { text: '{"score":4}', json: { score: 4 } };
  });
  const route = {
    taskKey: 'exam.grading',
    mode: 'manual',
    requiresJson: true,
    allowFallback: true,
    maxAttempts: 2,
    candidates: [
      { provider: alpha, config: { provider: 'alpha', model: 'model-a', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } },
      { provider: beta, config: { provider: 'beta', model: 'model-b', apiKey: SECRET, timeoutMs: 2000, providerSettings: {}, dailyRequestLimit: 10 } }
    ]
  };
  const { gateway } = harness([alpha, beta], { taskRouter: { resolve: async () => route } });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    assert.throws(
      () => gateway.generateTask(teacher, 'exam.grading', { feature: 'test.grading', prompt: 'identifiable student data' }),
      (error: any) => error.code === 'FORBIDDEN'
    );
    const result = await gateway.generateTask(teacher, 'exam.grading', {
      feature: 'test.grading',
      prompt: 'anonymized student answer and rubric',
      dataMinimized: true
    });
    assert.deepEqual(result.json, { score: 4 });
    assert.equal(result.provider, 'beta');
    assert.equal(result.routing?.humanApprovalRequired, true);
  });
  assert.equal(alpha.calls, 1);
  assert.equal(beta.calls, 1);
});

test('provider switching: the active adapter and model come from server configuration only', async () => {
  const alpha = new StubProvider('alpha', async (request) => ({
    text: `alpha:${request.model}:${request.prompt}`,
    usage: { totalTokens: 3 }
  }));
  const beta = new StubProvider('beta', async (request) => ({ text: `beta:${request.model}` }));
  const { gateway, recorded } = harness([alpha, beta]);

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    const first = await gateway.generate(teacher, { feature: 'test.switch', prompt: 'hello' });
    assert.equal(first.provider, 'alpha');
    assert.equal(first.model, 'model-a');
    assert.equal(first.text, 'alpha:model-a:hello');

    process.env.AI_PROVIDER = 'beta';
    process.env.AI_MODEL = 'model-b';
    const second = await gateway.generate(teacher, { feature: 'test.switch', prompt: 'hello' });
    assert.equal(second.provider, 'beta');
    assert.equal(second.model, 'model-b');
    assert.equal(beta.calls, 1, 'the switched adapter receives the next request');
    assert.equal(alpha.calls, 1, 'the previous adapter is not called again');
  });

  assert.deepEqual(
    recorded.map((event) => event.status),
    ['succeeded', 'succeeded']
  );
});

test('unconfigured or unknown providers return AI_NOT_CONFIGURED without calling anything', async () => {
  const provider = new StubProvider('alpha', async () => ({ text: 'never' }));
  const { gateway, recorded } = harness([provider]);

  await withEnv({ AI_PROVIDER: '', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.missing', prompt: 'hi' }),
      (error: any) => error instanceof ApiError && error.code === 'AI_NOT_CONFIGURED'
    );
  });

  await withEnv({ AI_PROVIDER: 'does-not-exist', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.missing', prompt: 'hi' }),
      (error: any) => error instanceof ApiError && error.code === 'AI_NOT_CONFIGURED'
    );
  });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: '' }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.missing', prompt: 'hi' }),
      (error: any) => error instanceof ApiError && error.code === 'AI_NOT_CONFIGURED'
    );
  });

  assert.equal(provider.calls, 0, 'an unconfigured gateway never reaches a provider');
  assert.equal(recorded.length, 0, 'nothing is charged when AI is not configured');
});

test('provider failures are normalized and never leak upstream detail', async () => {
  const cases: Array<[string, string]> = [
    ['AI_INVALID_CREDENTIALS', 'AI_INVALID_CREDENTIALS'],
    ['AI_UNAVAILABLE', 'AI_UNAVAILABLE'],
    ['AI_TIMEOUT', 'AI_TIMEOUT'],
    ['AI_RATE_LIMITED', 'AI_RATE_LIMITED'],
    ['AI_PROVIDER_QUOTA_EXHAUSTED', 'AI_PROVIDER_QUOTA_EXHAUSTED'],
    ['AI_PROVIDER_ACCESS_DENIED', 'AI_PROVIDER_REJECTED'],
    ['AI_PROVIDER_REGION_RESTRICTED', 'AI_PROVIDER_REJECTED'],
    ['AI_INVALID_RESPONSE', 'AI_INVALID_RESPONSE']
  ];

  for (const [providerCode, expected] of cases) {
    const provider = new StubProvider('alpha', async () => {
      throw new AiProviderError(providerCode as any);
    });
    const { gateway } = harness([provider]);
    await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
      await assert.rejects(
        () => gateway.generate(teacher, { feature: 'test.errors', prompt: 'hi' }),
        (error: any) => {
          assert.ok(error instanceof ApiError);
          assert.equal(error.code, expected);
          assert.equal(JSON.stringify(error).includes(SECRET), false);
          return true;
        }
      );
    });
  }

  // An unexpected adapter exception becomes a generic unavailable error whose
  // message never repeats the upstream text.
  const leaky = new StubProvider('alpha', async () => {
    throw new Error('upstream failed with key sk-live-do-not-echo');
  });
  const { gateway, recorded } = harness([leaky]);
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.errors', prompt: 'hi' }),
      (error: any) => {
        assert.equal(error.code, 'AI_UNAVAILABLE');
        assert.equal(error.message.includes('sk-live-do-not-echo'), false);
        return true;
      }
    );
  });
  assert.equal(recorded.at(-1).status, 'failed');
});

test('structured JSON output is validated, never trusted blindly', async () => {
  const valid = new StubProvider('alpha', async () => ({ text: '{"ok":true}', json: { ok: true } }));
  const { gateway: goodGateway } = harness([valid]);
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    const result = await goodGateway.generate(teacher, { feature: 'test.json', prompt: 'hi', json: true });
    assert.deepEqual(result.json, { ok: true });
  });

  const invalid = new StubProvider('alpha', async () => ({ text: 'this is not json' }));
  const { gateway: badGateway } = harness([invalid]);
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => badGateway.generate(teacher, { feature: 'test.json', prompt: 'hi', json: true }),
      (error: any) => error.code === 'AI_INVALID_RESPONSE'
    );
  });
});

test('credentials never appear in a gateway result or status description', async () => {
  const provider = new StubProvider('alpha', async () => ({ text: 'answer' }));
  const { gateway } = harness([provider]);
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    const result = await gateway.generate(teacher, { feature: 'test.secret', prompt: 'hi' });
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    assert.equal(JSON.stringify(gateway.describe()).includes(SECRET), false);
    assert.equal(provider.calls, 1);
  });
});

test('teacher quota is checked before the provider call and rejections are recorded', async () => {
  const provider = new StubProvider('alpha', async () => ({ text: 'never' }));
  const { gateway, recorded } = harness([provider], {
    reserve: async () => {
      throw aiErrors.teacherQuotaExhausted({ period: '2026-12-05', limit: 1, used: 1, remaining: 0 });
    }
  });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.quota', prompt: 'hi' }),
      (error: any) => error.code === 'AI_TEACHER_QUOTA_EXHAUSTED'
    );
  });

  assert.equal(provider.calls, 0, 'the provider is never called once quota is exhausted');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 'rejected');
  assert.equal(recorded[0].errorCode, 'AI_TEACHER_QUOTA_EXHAUSTED');
});

test('non-teacher principals cannot consume AI quota', async () => {
  const provider = new StubProvider('alpha', async () => ({ text: 'never' }));
  const { gateway } = harness([provider]);
  const student: Principal = {
    kind: 'student',
    studentId: '33333333-3333-3333-3333-333333333333',
    workspaceId: '44444444-4444-4444-4444-444444444444',
    sessionId: '55555555-5555-5555-5555-555555555555'
  };
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(student, { feature: 'test.auth', prompt: 'hi' }),
      (error: any) => error.code === 'FORBIDDEN'
    );
  });
  assert.equal(provider.calls, 0);
});

test('the mock adapter is test-only, clearly labelled and never a production fallback', async () => {
  await withEnv({ NODE_ENV: 'production' }, async () => {
    assert.equal(createDefaultProviderRegistry().resolve('mock'), null);
  });

  await withEnv({ NODE_ENV: 'test' }, async () => {
    assert.ok(createDefaultProviderRegistry().resolve('mock') instanceof MockAiProvider);
  });

  const mock = new MockAiProvider();
  const text = await mock.generate({
    model: 'mock-model',
    apiKey: '',
    prompt: 'سلام',
    json: false,
    timeoutMs: 1000,
    settings: {},
    signal: new AbortController().signal
  });
  assert.match(text.text, /^\[mock-ai\]/, 'mock output is always labelled');
  assert.ok(text.usage && Number(text.usage.totalTokens) > 0);

  const structured = await mock.generate({
    model: 'mock-model',
    apiKey: '',
    prompt: 'سلام',
    json: true,
    timeoutMs: 1000,
    settings: {},
    signal: new AbortController().signal
  });
  assert.equal((structured.json as any).mock, true);
});

// ---------------------------------------------------------------- refunds

test('every provider failure is recorded and refunds the reserved slot once', async () => {
  const codes = [
    'AI_INVALID_CREDENTIALS',
    'AI_UNAVAILABLE',
    'AI_TIMEOUT',
    'AI_RATE_LIMITED',
    'AI_PROVIDER_QUOTA_EXHAUSTED',
    'AI_PROVIDER_REJECTED',
    'AI_INVALID_RESPONSE'
  ];

  for (const code of codes) {
    const provider = new StubProvider('alpha', async () => {
      throw new AiProviderError(code as any);
    });
    const { gateway, recorded, refunds } = harness([provider]);

    await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
      await assert.rejects(
        () => gateway.generate(teacher, { feature: 'test.refund', prompt: 'hi' }),
        (error: any) => error instanceof ApiError && error.code === code
      );
    });

    assert.equal(recorded.length, 1, `${code}: the failed attempt stays in the ledger`);
    assert.equal(recorded[0].status, 'failed');
    assert.equal(recorded[0].errorCode, code);
    assert.equal(refunds.length, 1, `${code}: exactly one refund`);
    assert.equal(refunds[0].eventId, 'event-1', `${code}: the ledger row is the refund token`);
    assert.equal(refunds[0].userId, teacher.userId);
    assert.equal(refunds[0].period, '2026-12-05', `${code}: the reservation period is refunded`);
  }
});

test('an unexpected adapter exception is refunded as unavailable', async () => {
  const provider = new StubProvider('alpha', async () => {
    throw new Error('socket hang up');
  });
  const { gateway, recorded, refunds } = harness([provider]);

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.refund', prompt: 'hi' }),
      (error: any) => error.code === 'AI_UNAVAILABLE'
    );
  });

  assert.equal(recorded[0].status, 'failed');
  assert.equal(refunds.length, 1);
});

test('a refund keeps the reservation period, even after UTC midnight', async () => {
  const provider = new StubProvider('alpha', async () => {
    throw new AiProviderError('AI_TIMEOUT');
  });
  // The reservation happened on 2026-12-04; the failure is handled after midnight.
  const { gateway, refunds } = harness([provider], {
    reserve: async () => ({ period: '2026-12-04', limit: 10, used: 10, remaining: 0 })
  });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.midnight', prompt: 'hi' }),
      (error: any) => error.code === 'AI_TIMEOUT'
    );
  });

  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].period, '2026-12-04', 'the day that was charged is the day refunded');
});

test('client-side outcomes never refund quota', async () => {
  const provider = new StubProvider('alpha', async () => ({ text: 'never' }));

  // Teacher quota rejection: the slot was never taken, so nothing is given back.
  const exhausted = harness([provider], {
    reserve: async () => {
      throw aiErrors.teacherQuotaExhausted({ period: '2026-12-05', limit: 1, used: 1, remaining: 0 });
    }
  });
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => exhausted.gateway.generate(teacher, { feature: 'test.refund', prompt: 'hi' }),
      (error: any) => error.code === 'AI_TEACHER_QUOTA_EXHAUSTED'
    );
  });
  assert.equal(exhausted.refunds.length, 0);
  assert.equal(exhausted.recorded[0].status, 'rejected');

  // Authorization failure: no reservation is made at all.
  const student: Principal = {
    kind: 'student',
    studentId: '33333333-3333-3333-3333-333333333333',
    workspaceId: '44444444-4444-4444-4444-444444444444',
    sessionId: '55555555-5555-5555-5555-555555555555'
  };
  const forbidden = harness([provider]);
  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => forbidden.gateway.generate(student, { feature: 'test.refund', prompt: 'hi' }),
      (error: any) => error.code === 'FORBIDDEN'
    );
  });
  assert.equal(forbidden.refunds.length, 0);
  assert.equal(forbidden.recorded.length, 0);
});

test('a refund needs a stored ledger row, so it can never be granted twice', async () => {
  const provider = new StubProvider('alpha', async () => {
    throw new AiProviderError('AI_TIMEOUT');
  });
  const { gateway, refunds } = harness([provider], { recordFails: true });

  await withEnv({ AI_PROVIDER: 'alpha', AI_MODEL: 'model-a', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.refund', prompt: 'hi' }),
      (error: any) => error.code === 'AI_TIMEOUT'
    );
  });

  assert.equal(refunds.length, 0, 'without an event id there is no refund token');
});
