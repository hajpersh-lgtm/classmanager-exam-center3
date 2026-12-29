import test from 'node:test';
import assert from 'node:assert/strict';
import { AiProviderCredentialsService } from '../modules/ai/ai-provider-credentials.service';
import { createDefaultProviderRegistry } from '../modules/ai/providers/registry';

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
