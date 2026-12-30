import test from 'node:test';
import assert from 'node:assert/strict';
import { AiProviderError, AiProviderRequest } from '../modules/ai/providers/ai-provider';
import { GroqProvider, OpenAiCompatibleFetchResponse } from '../modules/ai/providers/openai-compatible.provider';

const SECRET = 'groq-secret-never-return-this-7f2a';

function request(): AiProviderRequest {
  return {
    model: 'openai/gpt-oss-120b',
    apiKey: SECRET,
    prompt: 'Reply with OK.',
    json: false,
    timeoutMs: 1_000,
    settings: {},
    signal: new AbortController().signal
  };
}

function reply(
  status: number,
  message: string,
  metadata: { type?: string; code?: string } = {}
): OpenAiCompatibleFetchResponse {
  return {
    ok: false,
    status,
    json: async () => ({ error: { message, ...metadata } })
  };
}

async function expectProviderCode(
  status: number,
  message: string,
  expected: string,
  metadata: { type?: string; code?: string } = {}
): Promise<void> {
  const provider = new GroqProvider(async () => reply(status, message, metadata));
  await assert.rejects(
    () => provider.generate(request()),
    (error: unknown) => {
      assert.ok(error instanceof AiProviderError);
      assert.equal(error.code, expected);
      assert.equal(error.message.includes(SECRET), false, 'provider secrets and raw messages must not leak');
      assert.equal(error.message.includes(message), false, 'raw provider messages must not leak');
      return true;
    }
  );
}

test('Groq HTTP 401 is classified as invalid credentials', async () => {
  await expectProviderCode(401, `invalid api key ${SECRET}`, 'AI_INVALID_CREDENTIALS');
});

test('Groq HTTP 403 with an explicit geographic restriction is not misclassified as an invalid key', async () => {
  await expectProviderCode(
    403,
    `Requests from this country are not allowed for IP 203.0.113.10; diagnostic ${SECRET}`,
    'AI_PROVIDER_REGION_RESTRICTED'
  );
});

test('Groq HTTP 403 without a geographic restriction is classified as access denied', async () => {
  await expectProviderCode(403, 'Forbidden by account access policy', 'AI_PROVIDER_ACCESS_DENIED');
});

test('Groq HTTP 400 model rejection stays distinct from 403 access restrictions', async () => {
  await expectProviderCode(400, 'model not found: openai/unknown-model', 'AI_PROVIDER_REJECTED');
});

test('Groq HTTP 403 can classify a geographic restriction from structured provider codes', async () => {
  await expectProviderCode(
    403,
    'Request is forbidden by provider policy',
    'AI_PROVIDER_REGION_RESTRICTED',
    { type: 'access_denied', code: 'country_restricted' }
  );
});

test('Groq HTTP 403 with an unrelated location field is not mistaken for a geographic restriction', async () => {
  await expectProviderCode(403, 'The resource location field is missing', 'AI_PROVIDER_ACCESS_DENIED');
});

test('Groq HTTP 403 for a generic IP allowlist denial remains access denied', async () => {
  await expectProviderCode(403, 'The IP address 203.0.113.10 is not on the allowlist', 'AI_PROVIDER_ACCESS_DENIED');
});

test('Groq HTTP 403 for a model permission remains access denied without geographic evidence', async () => {
  await expectProviderCode(
    403,
    'Model openai/gpt-oss-120b is not available in this project due to permission settings',
    'AI_PROVIDER_ACCESS_DENIED'
  );
});
