import test from 'node:test';
import assert from 'node:assert/strict';
import { AiProviderCredentialsService, isValidAiModelIdentifier } from '../modules/ai/ai-provider-credentials.service';
import { createDefaultProviderRegistry } from '../modules/ai/providers/registry';


test('namespaced Cloudflare Workers AI model IDs pass strict model validation', () => {
  assert.equal(isValidAiModelIdentifier('@cf/zai-org/glm-4.7-flash'), true);
  assert.equal(isValidAiModelIdentifier('@cf/google/gemma-4-26b-a4b-it'), true);
  assert.equal(isValidAiModelIdentifier('gpt-4o-mini'), true);
  assert.equal(isValidAiModelIdentifier('@'), false);
  assert.equal(isValidAiModelIdentifier('@@cf/zai-org/glm-4.7-flash'), false);
  assert.equal(isValidAiModelIdentifier('@cf/zai-org/glm 4.7 flash'), false);
});

test('provider cost consent is database-backed, audited, and revocable', async () => {
  let consented = false;
  const auditEvents: any[] = [];
  const dataSource: any = {
    query: async (sql: string) => sql.includes('SELECT consented')
      ? [{ consented }]
      : [],
    transaction: async (work: any) => work({
      query: async (_sql: string, params: any[]) => {
        consented = params[1] === true;
        return [];
      }
    })
  };
  const audit: any = {
    record: async (event: any) => { auditEvents.push(event); }
  };
  const service = new AiProviderCredentialsService(dataSource, createDefaultProviderRegistry(), audit);

  assert.equal(await service.isProviderAllowed('groq'), false);
  assert.equal(await service.isProviderAllowed('mock'), true);
  assert.equal(await service.isProviderAllowed('not-registered'), false);

  await service.setCostConsent('00000000-0000-4000-8000-000000000001', 'groq', true, 'مالک هزینه و سهمیه را بررسی کرد');
  assert.equal(await service.isProviderAllowed('groq'), true);
  assert.equal(auditEvents[0]?.action, 'ai.provider_cost.consent_granted');

  await service.setCostConsent('00000000-0000-4000-8000-000000000001', 'groq', false, 'لغو مجوز استفاده از ارائه‌دهنده');
  assert.equal(await service.isProviderAllowed('groq'), false);
  assert.equal(auditEvents[1]?.action, 'ai.provider_cost.consent_revoked');
});

test('custom provider model routing is restricted to the registered model catalog', async () => {
  const dataSource: any = {
    query: async (sql: string, params: any[]) => sql.includes('SELECT models')
      ? (params[0] === 'custom-edge' ? [{ models: ['model-a', 'model-b'] }] : [])
      : []
  };
  const service = new AiProviderCredentialsService(dataSource, createDefaultProviderRegistry(), { record: async () => undefined } as any);
  assert.equal(await service.isModelAllowed('custom-edge', 'model-a'), true);
  assert.equal(await service.isModelAllowed('custom-edge', 'model-not-registered'), false);
  assert.equal(await service.isModelAllowed('groq', 'new-groq-model-id'), true);
});


test('effective provider policy uses database consent and classifies custom providers as external', async () => {
  const previousGroqOptIn = process.env.AI_PROVIDER_ALLOW_GROQ;
  delete process.env.AI_PROVIDER_ALLOW_GROQ;
  let consented = true;
  const dataSource: any = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('SELECT provider_key, endpoint_url')) return [];
      if (sql.includes('SELECT cost_status, enabled')) {
        return params[0] === 'custom-edge' ? [{ cost_status: 'paid', enabled: true }] : [];
      }
      if (sql.includes('SELECT enabled, cost_status')) {
        return params[0] === 'custom-edge' ? [{ enabled: true, cost_status: 'paid' }] : [];
      }
      if (sql.includes('SELECT consented')) return [{ consented }];
      return [];
    }
  };
  const registry = createDefaultProviderRegistry();
  registry.register({ id: 'custom-edge', requiresApiKey: true } as any);
  const service = new AiProviderCredentialsService(
    dataSource,
    registry,
    { record: async () => undefined } as any
  );

  try {
    const groq = await service.providerPolicy('groq');
    assert.equal(groq.allowed, true, 'database consent must supersede the legacy environment flag');
    assert.equal(groq.optInEnabled, true);

    const custom = await service.providerPolicy('custom-edge');
    assert.equal(custom.known, true);
    assert.equal(custom.kind, 'external');
    assert.equal(custom.isPaid, true);
    assert.equal(custom.allowed, true);

    consented = false;
    const revoked = await service.providerPolicy('custom-edge');
    assert.equal(revoked.allowed, false);
  } finally {
    if (previousGroqOptIn === undefined) delete process.env.AI_PROVIDER_ALLOW_GROQ;
    else process.env.AI_PROVIDER_ALLOW_GROQ = previousGroqOptIn;
  }
});
