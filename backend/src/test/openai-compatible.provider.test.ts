import test from 'node:test';
import assert from 'node:assert/strict';
import { AiProviderError, AiProviderRequest } from '../modules/ai/providers/ai-provider';
import {
  DeepSeekProvider,
  GroqProvider,
  OpenAiCompatibleFetch,
  OpenAiCompatibleFetchResponse,
  OpenAiProvider,
  OpenRouterProvider,
  OpenAiCompatibleProvider,
  CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL,
  cloudflareWorkersAiEndpoint
} from '../modules/ai/providers/openai-compatible.provider';

const SECRET = 'groq-secret-never-return-this-7f2a';

function request(overrides: Partial<AiProviderRequest> = {}): AiProviderRequest {
  return {
    model: 'qwen/qwen3.8-27b',
    apiKey: SECRET,
    system: 'فقط JSON معتبر تولید کن.',
    prompt: 'یک شیء JSON ساده بساز.',
    json: true,
    timeoutMs: 1_000,
    settings: { temperature: 0.2, topP: 0.9, stopSequences: ['END'] },
    signal: new AbortController().signal,
    ...overrides
  };
}

function reply(status: number, body: unknown): OpenAiCompatibleFetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function capture(result: OpenAiCompatibleFetchResponse) {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchImpl: OpenAiCompatibleFetch = async (url, init) => {
    calls.push({ url, init });
    return result;
  };
  return { fetchImpl, calls };
}

test('Groq uses its fixed OpenAI-compatible endpoint, header auth and JSON mode', async () => {
  const captured = capture(reply(200, {
    choices: [{ message: { role: 'assistant', content: '{"answer":"۲۳/۲۰"}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 86, completion_tokens: 236, total_tokens: 322 }
  }));
  const provider = new GroqProvider(captured.fetchImpl);
  const result = await provider.generate(request());

  assert.equal(provider.id, 'groq');
  assert.equal(captured.calls.length, 1);
  const { url, init } = captured.calls[0];
  assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer ' + SECRET);
  assert.equal(url.includes(SECRET), false);
  assert.equal(init.body.includes(SECRET), false);

  const body = JSON.parse(init.body);
  assert.equal(body.model, 'qwen/qwen3.8-27b');
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].role, 'user');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.temperature, 0.2);
  assert.equal(body.top_p, 0.9);
  assert.deepEqual(body.stop, ['END']);

  assert.deepEqual(result.json, { answer: '۲۳/۲۰' });
  assert.equal(result.usage?.promptTokens, 86);
  assert.equal(result.usage?.completionTokens, 236);
  assert.equal(result.usage?.totalTokens, 322);
});

test('OpenAI is registered through the same transport but keeps its own endpoint and ID', async () => {
  const captured = capture(reply(200, {
    choices: [{ message: { content: 'OK' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  }));
  const provider = new OpenAiProvider(captured.fetchImpl);
  const result = await provider.generate(request({ json: false }));
  assert.equal(provider.id, 'openai');
  assert.equal(captured.calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(result.text, 'OK');
  assert.equal(result.json, undefined);
});

test('OpenRouter and DeepSeek use their own fixed compatible endpoints', async () => {
  const openRouterCapture = capture(reply(200, {
    choices: [{ message: { content: 'from model catalog' } }]
  }));
  const openRouter = new OpenRouterProvider(openRouterCapture.fetchImpl);
  const openRouterResult = await openRouter.generate(request({ model: 'qwen/qwen3.8-27b', json: false }));
  assert.equal(openRouter.id, 'openrouter');
  assert.equal(openRouterCapture.calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(openRouterResult.text, 'from model catalog');

  const deepSeekCapture = capture(reply(200, {
    choices: [{ message: { content: 'deepseek response' } }]
  }));
  const deepSeek = new DeepSeekProvider(deepSeekCapture.fetchImpl);
  const deepSeekResult = await deepSeek.generate(request({ model: 'deepseek-flash', json: false }));
  assert.equal(deepSeek.id, 'deepseek');
  assert.equal(deepSeekCapture.calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(deepSeekResult.text, 'deepseek response');
});

test('fenced JSON is parsed and malformed JSON is rejected', async () => {
  const valid = new GroqProvider(async () => reply(200, {
    choices: [{ message: { content: '```json\n{"valid":true}\n```' } }]
  }));
  const result = await valid.generate(request());
  assert.deepEqual(result.json, { valid: true });

  const invalid = new GroqProvider(async () => reply(200, {
    choices: [{ message: { content: 'این JSON نیست' } }]
  }));
  await assert.rejects(
    () => invalid.generate(request()),
    (error: any) => error instanceof AiProviderError && error.code === 'AI_INVALID_RESPONSE'
  );
});

test('provider safety refusals are distinct from malformed model output', async () => {
  const refusal = new GroqProvider(async () => reply(200, {
    choices: [{ message: { refusal: 'I cannot help with that request.', content: null }, finish_reason: 'stop' }]
  }));
  await assert.rejects(
    () => refusal.generate(request()),
    (error: any) => error.code === 'AI_CONTENT_BLOCKED'
  );

  const filtered = new GroqProvider(async () => reply(200, {
    choices: [{ message: { content: '' }, finish_reason: 'content_filter' }]
  }));
  await assert.rejects(
    () => filtered.generate(request({ json: false })),
    (error: any) => error.code === 'AI_CONTENT_BLOCKED'
  );
});

test('provider HTTP errors map to safe shared gateway codes', async () => {
  const invalidKey = new GroqProvider(async () => reply(401, {
    error: { message: 'invalid api key ' + SECRET }
  }));
  await assert.rejects(
    () => invalidKey.generate(request()),
    (error: any) => {
      assert.equal(error.code, 'AI_INVALID_CREDENTIALS');
      assert.equal(error.message.includes(SECRET), false);
      return true;
    }
  );

  const rate = new GroqProvider(async () => reply(429, {
    error: { message: 'Rate limit exceeded' }
  }));
  await assert.rejects(
    () => rate.generate(request()),
    (error: any) => error.code === 'AI_RATE_LIMITED'
  );

  const quota = new GroqProvider(async () => reply(429, {
    error: { message: 'Daily quota exceeded for this model' }
  }));
  await assert.rejects(
    () => quota.generate(request()),
    (error: any) => error.code === 'AI_PROVIDER_QUOTA_EXHAUSTED'
  );

  const unavailable = new GroqProvider(async () => reply(503, {
    error: { message: 'temporarily unavailable' }
  }));
  await assert.rejects(
    () => unavailable.generate(request()),
    (error: any) => error.code === 'AI_UNAVAILABLE'
  );

  const rejected = new GroqProvider(async () => reply(400, {
    error: { message: 'model not found: qwen/unknown-model' }
  }));
  await assert.rejects(
    () => rejected.generate(request()),
    (error: any) => error.code === 'AI_PROVIDER_REJECTED'
  );
});

test('request timeout aborts the provider call', async () => {
  let aborted = false;
  const provider = new GroqProvider((_url, init) =>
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


test('Cloudflare Workers AI uses the official account endpoint and namespaced default model', async () => {
  const accountId = '0123456789abcdef0123456789abcdef';
  const endpoint = cloudflareWorkersAiEndpoint(accountId);
  const captured = capture(reply(200, {
    choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
  }));
  const provider = new OpenAiCompatibleProvider('cloudflare_workers_ai', endpoint, captured.fetchImpl);
  const result = await provider.generate(request({
    model: CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL,
    json: false
  }));

  assert.equal(endpoint, 'https://api.cloudflare.com/client/v4/accounts/' + accountId + '/ai/v1/chat/completions');
  assert.equal(captured.calls[0].url, endpoint);
  assert.equal(captured.calls[0].init.headers.authorization, 'Bearer ' + SECRET);
  const body = JSON.parse(captured.calls[0].init.body);
  assert.equal(body.model, '@cf/zai-org/glm-4.7-flash');
  assert.equal(body.reasoning_effort, null);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(result.text, 'OK');
  assert.equal(result.usage?.totalTokens, 4);
  assert.throws(() => cloudflareWorkersAiEndpoint('not-an-account-id'));
});

test('Cloudflare Workers AI numeric error codes map to actionable non-leaking provider failures', async () => {
  const cases: Array<[number, number, string]> = [
    [429, 3036, 'AI_PROVIDER_QUOTA_EXHAUSTED'],
    [429, 3040, 'AI_PROVIDER_CAPACITY_EXCEEDED'],
    [403, 5035, 'AI_PROVIDER_PAID_MODEL'],
    [404, 5007, 'AI_PROVIDER_MODEL_NOT_FOUND'],
    [404, 3042, 'AI_PROVIDER_MODEL_NOT_FOUND'],
    [403, 5018, 'AI_PROVIDER_ACCESS_DENIED']
  ];

  for (const [status, upstreamCode, expectedCode] of cases) {
    const provider = new OpenAiCompatibleProvider(
      'cloudflare_workers_ai',
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1/chat/completions',
      async () => reply(status, {
        success: false,
        errors: [{ code: upstreamCode, message: 'upstream detail with possible secret ' + SECRET }]
      })
    );
    await assert.rejects(
      () => provider.generate(request({ json: false })),
      (error: any) => {
        assert.equal(error.code, expectedCode, 'Cloudflare code ' + upstreamCode);
        assert.equal(String(error.message).includes(SECRET), false);
        return true;
      }
    );
  }
});
