import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSafeProviderEndpoint } from '../modules/ai/providers/safe-openai-compatible-fetch';

test('custom provider endpoints reject insecure and private network targets', async () => {
  for (const endpoint of [
    'http://api.example.com/v1/chat/completions',
    'https://localhost/v1/chat/completions',
    'https://127.0.0.1/v1/chat/completions',
    'https://10.0.0.4/v1/chat/completions',
    'https://192.168.1.5/v1/chat/completions',
    'https://user:pass@api.example.com/v1/chat/completions',
    'https://api.example.com:8443/v1/chat/completions',
    'https://api.example.com/v1/chat/completions?redirect=http://127.0.0.1'
  ]) {
    await assert.rejects(() => validateSafeProviderEndpoint(endpoint), undefined, endpoint);
  }
});
