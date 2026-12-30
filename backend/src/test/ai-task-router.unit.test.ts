import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultAiTaskRoutePolicy,
  isRetryableAiProviderFailure,
  normalizeAiTaskRoutePolicy
} from '../modules/ai/ai-task-router.service';
import { getAiTaskDefinition, listAiTaskDefinitions } from '../modules/ai/ai-task.registry';
import { AiTaskRouterService } from '../modules/ai/ai-task-router.service';
import { AiProviderRegistry } from '../modules/ai/providers/registry';
import { classifyProvider } from '../modules/content-studio/content-studio-provider-policy';


test('provider cost opt-in is isolated and the legacy global flag grants no access', () => {
  const variables = [
    'AI_CONTENT_ALLOW_PAID_PROVIDER',
    'AI_PROVIDER_ALLOW_GROQ',
    'AI_PROVIDER_ALLOW_GEMINI',
    'AI_PROVIDER_ALLOW_OPENAI',
    'AI_PROVIDER_ALLOW_OPENROUTER',
    'AI_PROVIDER_ALLOW_DEEPSEEK'
  ];
  const previous = new Map(variables.map((name) => [name, process.env[name]]));
  try {
    for (const name of variables) delete process.env[name];
    process.env.AI_CONTENT_ALLOW_PAID_PROVIDER = 'yes';
    assert.equal(classifyProvider('groq').allowed, false);
    assert.equal(classifyProvider('gemini').allowed, false);
    assert.equal(classifyProvider('openai').allowed, false);

    process.env.AI_PROVIDER_ALLOW_GROQ = 'yes';
    assert.equal(classifyProvider('groq').allowed, true);
    assert.equal(classifyProvider('groq').optInEnabled, true);
    assert.equal(classifyProvider('gemini').allowed, false);
    assert.equal(classifyProvider('openai').allowed, false);
    assert.equal(classifyProvider('openrouter').allowed, false);
    assert.equal(classifyProvider('deepseek').allowed, false);
    assert.equal(classifyProvider('unknown-provider').allowed, false);
    assert.equal(classifyProvider('mock').allowed, true);
  } finally {
    for (const name of variables) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('the task catalog is server-owned and marks sensitive educational outputs for human approval', () => {
  const keys = listAiTaskDefinitions().map((item) => item.key);
  assert.ok(keys.includes('exam.grading'));
  assert.ok(keys.includes('learning.analysis'));
  assert.ok(keys.includes('teaching.recommendation'));
  assert.equal(getAiTaskDefinition('exam.grading')?.requiresHumanApproval, true);
  assert.equal(getAiTaskDefinition('learning.analysis')?.requiresDataMinimization, true);
  assert.equal(getAiTaskDefinition('teaching.recommendation')?.requiresJson, true);
  assert.equal(getAiTaskDefinition('not.registered'), null);
});

test('default routing policy is automatic, bounded and task-specific', () => {
  const grading = defaultAiTaskRoutePolicy('exam.grading');
  assert.equal(grading.mode, 'automatic');
  assert.equal(grading.timeoutMs, 45_000);
  assert.equal(grading.maxOutputTokens, 3_000);
  assert.equal(grading.allowFallback, true);
  assert.equal(grading.maxAttempts, 3);

  const assistant = defaultAiTaskRoutePolicy('teacher.assistant');
  assert.equal(assistant.timeoutMs, 30_000);
  assert.equal(assistant.maxOutputTokens, 2_000);
});

test('routing policy normalization enforces safe bounds and keeps manager order', () => {
  const normalized = normalizeAiTaskRoutePolicy('exam.grading', {
    mode: 'manual',
    targets: [
      { provider: 'groq', model: 'qwen/qwen3-27b' },
      { provider: 'gemini', model: 'gemini-2.5-flash' }
    ],
    timeoutMs: 999_999,
    maxOutputTokens: 99_999,
    maxAttempts: 99,
    allowFallback: false
  });
  assert.equal(normalized.mode, 'manual');
  assert.deepEqual(normalized.targets.map((item) => item.provider), ['groq', 'gemini']);
  assert.equal(normalized.timeoutMs, 45_000);
  assert.equal(normalized.maxOutputTokens, 3_000);
  assert.equal(normalized.maxAttempts, 3);
  assert.equal(normalized.allowFallback, false);
});


test('preflight route resolution defers circuit-breaker probe acquisition', async () => {
  const mock: any = { id: 'mock', requiresApiKey: false };
  const registry = new AiProviderRegistry([mock]);
  let breakerCalls = 0;
  const breaker = {
    filterAvailable: async (_taskKey: string, candidates: any[]) => {
      breakerCalls += 1;
      return candidates;
    }
  };
  const router = new AiTaskRouterService(
    { query: async () => [] } as any,
    registry,
    { active: async () => null, isProviderAllowed: async () => true, isModelAllowed: async () => true } as any,
    { record: async () => undefined } as any,
    breaker as any
  );
  const legacy: any = {
    provider: 'mock',
    model: 'mock-model',
    apiKey: '',
    timeoutMs: 20_000,
    providerSettings: {}
  };
  const route = await router.resolve('teacher.assistant', legacy, { deferCircuitBreaker: true });
  assert.equal(route?.circuitBreakerDeferred, true);
  assert.deepEqual(route?.candidates.map((candidate) => candidate.provider.id), ['mock']);
  assert.equal(breakerCalls, 0, 'preflight must not acquire a half-open lease');
});

test('legacy task routing requires explicit database cost consent for paid or unknown-cost providers', async () => {
  const openai: any = { id: 'openai', requiresApiKey: true };
  const registry = new AiProviderRegistry([openai]);
  const dataSource: any = { query: async () => [] };
  let consent = false;
  const credentials: any = { active: async () => null, isProviderAllowed: async () => consent };
  const router = new AiTaskRouterService(dataSource, registry, credentials, { record: async () => undefined } as any);
  const legacy: any = {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'legacy-secret',
    timeoutMs: 20_000,
    providerSettings: {}
  };
  const denied = await router.resolve('teacher.assistant', legacy);
  assert.deepEqual(denied?.candidates, []);

  consent = true;
  const allowed = await router.resolve('teacher.assistant', legacy);
  assert.deepEqual(allowed?.candidates.map((item) => item.provider.id), ['openai']);
});

test('automatic routing never borrows globally active credentials outside the task allowlist', async () => {
  const calls: string[] = [];
  const alpha: any = { id: 'gemini', requiresApiKey: true };
  const beta: any = { id: 'groq', requiresApiKey: true };
  const registry = new AiProviderRegistry([alpha, beta]);
  const dataSource: any = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('SELECT policy FROM ai_task_routes')) {
        return [{
          policy: {
            mode: 'automatic',
            targets: [],
            timeoutMs: 45_000,
            maxOutputTokens: 3_000,
            maxAttempts: 3,
            allowFallback: true
          }
        }];
      }
      return [];
    }
  };
  let credentialReads = 0;
  const credentials: any = {
    list: async () => ({ credentials: [
      { provider: 'gemini', isActive: true, defaultModel: 'alpha-model' },
      { provider: 'groq', isActive: true, defaultModel: 'beta-model' }
    ] }),
    active: async () => {
      credentialReads += 1;
      return { id: 'credential', provider: 'gemini', model: 'alpha-model', apiKey: 'secret' };
    }
  };
  const router = new AiTaskRouterService(dataSource, registry, credentials, { record: async () => undefined } as any);
  const legacy: any = { provider: '', model: '', apiKey: '', timeoutMs: 20_000, providerSettings: {} };
  const route = await router.resolve('exam.grading', legacy);

  assert.deepEqual(route?.candidates, []);
  assert.equal(credentialReads, 0, 'no global provider credential may be loaded for an empty task allowlist');
  assert.equal(calls.length, 1, 'no performance query is needed when no task-approved provider exists');
});

test('an active but unusable credential never falls back to a legacy environment secret', async () => {
  const mock: any = { id: 'mock', requiresApiKey: true };
  const registry = new AiProviderRegistry([mock]);
  const dataSource: any = {
    query: async (sql: string) => sql.includes('SELECT policy FROM ai_task_routes')
      ? [{
          policy: {
            mode: 'manual',
            targets: [{ provider: 'mock', model: 'approved-model' }],
            timeoutMs: 30_000,
            maxOutputTokens: 2_000,
            maxAttempts: 2,
            allowFallback: true
          }
        }]
      : []
  };
  const credentials: any = {
    isProviderAllowed: async () => true,
    isModelAllowed: async () => true,
    active: async () => { throw new Error('active credential is not decryptable'); }
  };
  const router = new AiTaskRouterService(dataSource, registry, credentials, { record: async () => undefined } as any);
  const legacy: any = {
    provider: 'mock',
    model: 'legacy-model',
    apiKey: 'legacy-secret',
    timeoutMs: 20_000,
    providerSettings: {}
  };

  await assert.rejects(() => router.resolve('teacher.assistant', legacy), /not decryptable/);
});

test('automatic routing uses only the providers explicitly allowlisted for that task', async () => {
  const alpha: any = { id: 'gemini', requiresApiKey: true };
  const beta: any = { id: 'groq', requiresApiKey: true };
  const registry = new AiProviderRegistry([alpha, beta]);
  let routeRead = false;
  const dataSource: any = {
    query: async (sql: string) => {
      if (sql.includes('SELECT policy FROM ai_task_routes')) {
        routeRead = true;
        return [{
          policy: {
            mode: 'automatic',
            targets: [{ provider: 'groq', model: 'beta-approved' }],
            timeoutMs: 45_000,
            maxOutputTokens: 3_000,
            maxAttempts: 3,
            allowFallback: true
          }
        }];
      }
      return [];
    }
  };
  const credentials: any = {
    list: async () => ({ credentials: [
      { provider: 'gemini', isActive: true, defaultModel: 'alpha-model' },
      { provider: 'groq', isActive: true, defaultModel: 'beta-model' }
    ] }),
    isProviderAllowed: async (provider: string) => provider === 'groq',
    isModelAllowed: async () => true,
    active: async (provider: string) => provider === 'groq'
      ? { id: 'beta-key', provider: 'groq', model: 'beta-model', apiKey: 'beta-secret' }
      : { id: 'alpha-key', provider: 'gemini', model: 'alpha-model', apiKey: 'alpha-secret' }
  };
  const router = new AiTaskRouterService(dataSource, registry, credentials, { record: async () => undefined } as any);
  const legacy: any = { provider: '', model: '', apiKey: '', timeoutMs: 20_000, providerSettings: {} };
  const previousOptIn = process.env.AI_PROVIDER_ALLOW_GROQ;
  process.env.AI_PROVIDER_ALLOW_GROQ = 'yes';
  let route: any;
  try {
    route = await router.resolve('exam.grading', legacy);
  } finally {
    if (previousOptIn === undefined) delete process.env.AI_PROVIDER_ALLOW_GROQ;
    else process.env.AI_PROVIDER_ALLOW_GROQ = previousOptIn;
  }

  assert.equal(routeRead, true);
  assert.deepEqual(route?.candidates.map((item) => item.provider.id), ['groq']);
  assert.deepEqual(route?.candidates.map((item) => item.config.model), ['beta-approved']);
});

test('fallback retries transient capacity failures but never retries an exhausted provider quota', () => {
  for (const code of ['AI_TIMEOUT', 'AI_UNAVAILABLE', 'AI_RATE_LIMITED', 'AI_PROVIDER_CAPACITY_EXCEEDED', 'AI_INVALID_RESPONSE']) {
    assert.equal(isRetryableAiProviderFailure(code), true, code);
  }
  for (const code of ['AI_PROVIDER_QUOTA_EXHAUSTED', 'AI_PROVIDER_MODEL_NOT_FOUND', 'AI_PROVIDER_PAID_MODEL', 'AI_INVALID_CREDENTIALS', 'AI_PROVIDER_ACCESS_DENIED', 'AI_PROVIDER_REGION_RESTRICTED', 'AI_PROVIDER_REJECTED', 'AI_CONTENT_BLOCKED', 'FORBIDDEN', 'AI_TEACHER_QUOTA_EXHAUSTED', 'VALIDATION_FAILED']) {
    assert.equal(isRetryableAiProviderFailure(code), false, code);
  }
});


test('task routing accepts Cloudflare namespaced model IDs after provider consent', async () => {
  const cloudflare: any = { id: 'cloudflare_workers_ai', requiresApiKey: true };
  const registry = new AiProviderRegistry([cloudflare]);
  let savedPolicy: any = null;
  const dataSource: any = {
    transaction: async (work: any) => work({
      query: async (_sql: string, params: any[]) => { savedPolicy = JSON.parse(params[1]); return []; }
    })
  };
  const credentials: any = {
    isProviderAllowed: async (provider: string) => provider === 'cloudflare_workers_ai',
    isModelAllowed: async (provider: string, model: string) =>
      provider === 'cloudflare_workers_ai' && model === '@cf/zai-org/glm-4.7-flash'
  };
  const router = new AiTaskRouterService(
    dataSource, registry, credentials, { record: async () => undefined } as any
  );
  const result = await router.save('admin-id', 'teacher.assistant', {
    mode: 'manual',
    targets: [{ provider: 'cloudflare_workers_ai', model: '@cf/zai-org/glm-4.7-flash' }]
  });
  assert.equal(result.policy.targets[0].model, '@cf/zai-org/glm-4.7-flash');
  assert.equal(savedPolicy.targets[0].model, '@cf/zai-org/glm-4.7-flash');
});
