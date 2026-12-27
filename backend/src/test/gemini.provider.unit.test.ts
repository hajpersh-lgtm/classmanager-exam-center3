import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../common/errors';
import { Principal } from '../common/principal';
import { AiGatewayService } from '../modules/ai/ai-gateway.service';
import { aiErrors } from '../modules/ai/ai.errors';
import { AiProvider, AiProviderError, AiProviderRequest } from '../modules/ai/providers/ai-provider';
import { GeminiFetch, GeminiFetchResponse, GeminiProvider } from '../modules/ai/providers/gemini.provider';
import { AiProviderRegistry, createDefaultProviderRegistry } from '../modules/ai/providers/registry';
import { MockAiProvider } from '../modules/ai/providers/mock.provider';

const teacher: Principal = {
  kind: 'user',
  userId: '11111111-1111-1111-1111-111111111111',
  sessionId: '22222222-2222-2222-2222-222222222222'
};

const student: Principal = {
  kind: 'student',
  studentId: '33333333-3333-3333-3333-333333333333',
  workspaceId: '44444444-4444-4444-4444-444444444444',
  sessionId: '55555555-5555-5555-5555-555555555555'
};

const SECRET = 'sk-gemini-credential-sentinel-9f3a';
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

const ENV_KEYS = [
  'AI_PROVIDER',
  'AI_MODEL',
  'AI_API_KEY',
  'AI_TIMEOUT_MS',
  'AI_PROVIDER_SETTINGS',
  'AI_DAILY_REQUEST_LIMIT',
  'NODE_ENV'
] as const;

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

function request(overrides: Partial<AiProviderRequest> = {}): AiProviderRequest {
  return {
    model: 'gemini-2.5-flash',
    apiKey: SECRET,
    prompt: 'سلام',
    json: false,
    timeoutMs: 1_000,
    settings: {},
    signal: new AbortController().signal,
    ...overrides
  };
}

function reply(status: number, body: unknown): GeminiFetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function geminiSuccess(text: string, usage?: Record<string, number>): GeminiFetchResponse {
  return reply(200, {
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: usage || { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 }
  });
}

function capture(result: GeminiFetchResponse) {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchImpl: GeminiFetch = async (url, init) => {
    calls.push({ url, init });
    return result;
  };
  return { fetchImpl, calls };
}

function harness(
  providers: AiProvider[],
  options: { recordFails?: boolean; reserve?: () => Promise<any> } = {}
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
  const flags = { isEnabled: async () => true };
  const settings = { get: async () => true };
  const gateway = new AiGatewayService(
    new AiProviderRegistry(providers),
    quota as any,
    usage as any,
    flags as any,
    settings as any,
    { resolve: async () => null } as any
  );
  return { gateway, recorded, refunds };
}

const configured = { AI_PROVIDER: 'gemini', AI_MODEL: 'gemini-2.5-flash', AI_API_KEY: SECRET };

// ------------------------------------------------------------ registration

test('gemini is registered as an independent provider in every environment', async () => {
  await withEnv({ NODE_ENV: 'production' }, async () => {
    const registry = createDefaultProviderRegistry();
    assert.ok(registry.resolve('gemini') instanceof GeminiProvider, 'gemini is available in production');
    assert.equal(registry.resolve('mock'), null, 'the mock adapter is never a production fallback');
  });

  await withEnv({ NODE_ENV: 'test' }, async () => {
    const registry = createDefaultProviderRegistry();
    assert.ok(registry.resolve('gemini') instanceof GeminiProvider, 'gemini stays registered in tests');
    assert.ok(registry.resolve('mock') instanceof MockAiProvider, 'the test adapter still exists');
  });
});

test('provider selection is server-side and previous providers keep working', async () => {
  const { fetchImpl } = capture(geminiSuccess('پاسخ'));
  const gemini = new GeminiProvider(fetchImpl);
  const mock = new MockAiProvider();
  const { gateway } = harness([gemini, mock]);

  await withEnv(configured, async () => {
    const result = await gateway.generate(teacher, { feature: 'test.select', prompt: 'سلام' });
    assert.equal(result.provider, 'gemini');
    assert.equal(result.model, 'gemini-2.5-flash');
  });

  await withEnv({ ...configured, AI_PROVIDER: 'mock', AI_MODEL: 'mock-model-1' }, async () => {
    const result = await gateway.generate(teacher, { feature: 'test.select', prompt: 'سلام' });
    assert.equal(result.provider, 'mock', 'the previous adapter is still selectable');
    assert.match(result.text, /^\[mock-ai\]/);
  });
});

// --------------------------------------------------------------- requests

test('a Persian prompt, system instruction and generation settings reach Gemini', async () => {
  const { fetchImpl, calls } = capture(geminiSuccess('{"questions":[]}'));
  const { gateway, recorded } = harness([new GeminiProvider(fetchImpl)]);

  await withEnv(
    {
      ...configured,
      AI_PROVIDER_SETTINGS: JSON.stringify({ temperature: 0.4, topP: 0.9, maxOutputTokens: 512 })
    },
    async () => {
      const result = await gateway.generate(teacher, {
        feature: 'test.gemini.request',
        prompt: 'یک سؤال ریاضی درباره کسرها بساز.',
        system: 'فقط به زبان فارسی پاسخ بده.',
        json: true,
        maxTokens: 256
      });
      assert.deepEqual(result.json, { questions: [] });
      assert.equal(result.usage?.promptTokens, 12);
      assert.equal(result.usage?.completionTokens, 8);
      assert.equal(result.usage?.totalTokens, 20);
    }
  );

  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, GEMINI_ENDPOINT);
  assert.equal(url.includes(SECRET), false, 'the key is never part of the URL');
  assert.equal(url.includes('key='), false, 'the key is never a query parameter');
  assert.equal(init.headers['x-goog-api-key'], SECRET, 'the key travels in the official header');
  assert.equal(init.method, 'POST');

  const body = JSON.parse(init.body);
  assert.equal(body.contents[0].role, 'user');
  assert.equal(body.contents[0].parts[0].text, 'یک سؤال ریاضی درباره کسرها بساز.');
  assert.equal(body.systemInstruction.parts[0].text, 'فقط به زبان فارسی پاسخ بده.');
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(body.generationConfig.maxOutputTokens, 256, 'the per-request limit wins over settings');
  assert.equal(body.generationConfig.temperature, 0.4);
  assert.equal(body.generationConfig.topP, 0.9);
  assert.equal(JSON.stringify(body).includes(SECRET), false, 'the key is not in the request body');

  assert.equal(recorded[0].provider, 'gemini');
  assert.equal(recorded[0].usage.promptTokens, 12);
  assert.equal(recorded[0].usage.completionTokens, 8);
  assert.equal(recorded[0].usage.totalTokens, 20);
});

test('estimated cost is labelled when pricing is configured and omitted otherwise', async () => {
  const { fetchImpl } = capture(
    geminiSuccess('پاسخ', { promptTokenCount: 1_000_000, candidatesTokenCount: 500_000, totalTokenCount: 1_500_000 })
  );
  const { gateway, recorded } = harness([new GeminiProvider(fetchImpl)]);

  await withEnv(
    {
      ...configured,
      AI_PROVIDER_SETTINGS: JSON.stringify({
        pricing: { inputPerMillion: 0.3, outputPerMillion: 2.5, currency: 'usd' }
      })
    },
    async () => {
      const result = await gateway.generate(teacher, { feature: 'test.gemini.cost', prompt: 'سلام' });
      assert.equal(result.usage?.cost, 1.55);
      assert.equal(result.usage?.costEstimated, true);
      assert.equal(result.usage?.currency, 'USD');
    }
  );

  assert.equal(recorded[0].metadata.cost, 1.55);
  assert.equal(recorded[0].metadata.costEstimated, true);
  assert.equal(recorded[0].metadata.costCurrency, 'USD');

  // Without configured prices no monetary value is invented.
  const unpriced = capture(geminiSuccess('پاسخ'));
  const second = harness([new GeminiProvider(unpriced.fetchImpl)]);
  await withEnv(configured, async () => {
    const result = await second.gateway.generate(teacher, { feature: 'test.gemini.cost', prompt: 'سلام' });
    assert.equal(result.usage?.cost, undefined);
  });
  assert.equal(second.recorded[0].metadata.cost, undefined);
});

test('structured output is requested and parsed, and malformed JSON is rejected', async () => {
  const valid = capture(geminiSuccess('```json\n{"score": 2}\n```'));
  const validResult = await new GeminiProvider(valid.fetchImpl).generate(request({ json: true }));
  assert.deepEqual(validResult.json, { score: 2 }, 'a fenced answer is still valid structured output');

  const invalid = capture(geminiSuccess('این JSON نیست'));
  await assert.rejects(
    () => new GeminiProvider(invalid.fetchImpl).generate(request({ json: true })),
    (error: any) => error instanceof AiProviderError && error.code === 'AI_INVALID_RESPONSE'
  );
});

// ------------------------------------------------------------------ errors

test('missing API key yields AI_NOT_CONFIGURED before any provider call', async () => {
  const { fetchImpl, calls } = capture(geminiSuccess('never'));
  const { gateway, recorded, refunds } = harness([new GeminiProvider(fetchImpl)]);

  await withEnv({ AI_PROVIDER: 'gemini', AI_MODEL: 'gemini-2.5-flash', AI_API_KEY: '' }, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.gemini.nokey', prompt: 'سلام' }),
      (error: any) => error instanceof ApiError && error.code === 'AI_NOT_CONFIGURED'
    );
  });

  assert.equal(calls.length, 0, 'no request is sent without a key');
  assert.equal(recorded.length, 0, 'nothing is charged');
  assert.equal(refunds.length, 0);
});

test('invalid credentials are mapped without exposing the key', async () => {
  const cases = [
    { status: 401, body: { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' } } },
    { status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Permission denied.' } } },
    { status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } } }
  ];

  for (const item of cases) {
    const provider = new GeminiProvider(async () => reply(item.status, item.body));
    await assert.rejects(
      () => provider.generate(request()),
      (error: any) => {
        assert.equal(error.code, 'AI_INVALID_CREDENTIALS');
        assert.equal(error.message.includes(SECRET), false);
        return true;
      }
    );
  }

  const invalidModel = new GeminiProvider(async () =>
    reply(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown model identifier.' } })
  );
  await assert.rejects(
    () => invalidModel.generate(request()),
    (error: any) => error.code === 'AI_PROVIDER_REJECTED'
  );
});

test('429, 5xx and network failures map to the standard gateway codes', async () => {
  const rateLimited = new GeminiProvider(async () =>
    reply(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate limit exceeded.' } })
  );
  await assert.rejects(
    () => rateLimited.generate(request()),
    (error: any) => error.code === 'AI_RATE_LIMITED'
  );

  const quota = new GeminiProvider(async () =>
    reply(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for this project.' } })
  );
  await assert.rejects(
    () => quota.generate(request()),
    (error: any) => error.code === 'AI_PROVIDER_QUOTA_EXHAUSTED'
  );

  const serverError = new GeminiProvider(async () => reply(503, { error: { code: 503, message: 'The model is overloaded.' } }));
  await assert.rejects(
    () => serverError.generate(request()),
    (error: any) => error.code === 'AI_UNAVAILABLE'
  );

  const network = new GeminiProvider(async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    () => network.generate(request()),
    (error: any) => error.code === 'AI_UNAVAILABLE'
  );

  const brokenBody = new GeminiProvider(async () => ({
    ok: false,
    status: 502,
    json: async () => {
      throw new Error('upstream returned HTML');
    }
  }));
  await assert.rejects(
    () => brokenBody.generate(request()),
    (error: any) => error.code === 'AI_UNAVAILABLE'
  );
});

test('a provider timeout is reported as AI_TIMEOUT and the request is aborted', async () => {
  let aborted = false;
  const provider = new GeminiProvider(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      })
  );

  await assert.rejects(
    () => provider.generate(request({ timeoutMs: 20 })),
    (error: any) => error instanceof AiProviderError && error.code === 'AI_TIMEOUT'
  );
  assert.equal(aborted, true);
});

test('a blocked or empty answer is an invalid response, never empty text', async () => {
  const blocked = new GeminiProvider(async () =>
    reply(200, { promptFeedback: { blockReason: 'SAFETY' } })
  );
  await assert.rejects(
    () => blocked.generate(request()),
    (error: any) => error.code === 'AI_CONTENT_BLOCKED'
  );

  const safetyFinished = new GeminiProvider(async () =>
    reply(200, { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] })
  );
  await assert.rejects(
    () => safetyFinished.generate(request()),
    (error: any) => error.code === 'AI_CONTENT_BLOCKED'
  );

  const empty = new GeminiProvider(async () => reply(200, { candidates: [{ content: { parts: [] } }] }));
  await assert.rejects(
    () => empty.generate(request()),
    (error: any) => error.code === 'AI_INVALID_RESPONSE'
  );
});

// ------------------------------------------------------- quota and ledger

test('a Gemini failure keeps the ledger row, refunds once, and no secret leaks', async () => {
  const provider = new GeminiProvider(async () =>
    reply(500, { error: { code: 500, message: `upstream failure for key ${SECRET}` } })
  );
  const { gateway, recorded, refunds } = harness([provider]);

  await withEnv(configured, async () => {
    await assert.rejects(
      () => gateway.generate(teacher, { feature: 'test.gemini.refund', prompt: 'سلام' }),
      (error: any) => {
        assert.equal(error.code, 'AI_UNAVAILABLE');
        assert.equal(JSON.stringify(error).includes(SECRET), false);
        return true;
      }
    );
  });

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 'failed');
  assert.equal(recorded[0].provider, 'gemini');
  assert.equal(refunds.length, 1, 'the reserved slot is refunded exactly once');
  assert.equal(refunds[0].eventId, 'event-1');
});

test('a successful Gemini answer is recorded and never refunded', async () => {
  const { gateway, recorded, refunds } = harness([new GeminiProvider(async () => geminiSuccess('پاسخ درست'))]);

  await withEnv(configured, async () => {
    const result = await gateway.generate(teacher, { feature: 'test.gemini.ok', prompt: 'سلام' });
    assert.equal(result.text, 'پاسخ درست');
  });

  assert.equal(recorded[0].status, 'succeeded');
  assert.equal(recorded[0].usage.totalTokens, 20);
  assert.equal(refunds.length, 0);
});

test('students cannot reach the Gemini provider through the gateway', async () => {
  const { fetchImpl, calls } = capture(geminiSuccess('never'));
  const { gateway, recorded } = harness([new GeminiProvider(fetchImpl)]);

  await withEnv(configured, async () => {
    await assert.rejects(
      () => gateway.generate(student, { feature: 'test.gemini.student', prompt: 'سلام' }),
      (error: any) => error.code === 'FORBIDDEN'
    );
  });

  assert.equal(calls.length, 0, 'no provider request is made for a student');
  assert.equal(recorded.length, 0, 'no usage row is written for a student');
});

test('an unconfigured gateway and a quota rejection never refund or charge', async () => {
  const provider = new GeminiProvider(async () => geminiSuccess('never'));

  const unconfigured = harness([provider]);
  await withEnv({ AI_PROVIDER: 'gemini', AI_MODEL: '', AI_API_KEY: SECRET }, async () => {
    await assert.rejects(
      () => unconfigured.gateway.generate(teacher, { feature: 'test.gemini.off', prompt: 'سلام' }),
      (error: any) => error.code === 'AI_NOT_CONFIGURED'
    );
  });
  assert.equal(unconfigured.refunds.length, 0);

  const exhausted = harness([provider], {
    reserve: async () => {
      throw aiErrors.teacherQuotaExhausted({ period: '2026-12-05', limit: 1, used: 1, remaining: 0 });
    }
  });
  await withEnv(configured, async () => {
    await assert.rejects(
      () => exhausted.gateway.generate(teacher, { feature: 'test.gemini.quota', prompt: 'سلام' }),
      (error: any) => error.code === 'AI_TEACHER_QUOTA_EXHAUSTED'
    );
  });
  assert.equal(exhausted.refunds.length, 0);
  assert.equal(exhausted.recorded[0].status, 'rejected');
});
