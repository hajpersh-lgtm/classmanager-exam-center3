import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIpAddress, validateSafeProviderEndpoint } from '../modules/ai/providers/safe-openai-compatible-fetch';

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


test('provider endpoint IP policy accepts only public unicast addresses', () => {
  for (const address of [
    '0.0.0.0',
    '10.0.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.168.1.1',
    '::',
    '::1',
    '::ffff:8.8.8.8',
    '::a00:1',
    'fc00::1',
    'fd00::1',
    'fe80::1',
    'ff02::1',
    '2001::1',
    '2001:20::1',
    '2001:db8::1',
    '2002::1',
    '3fff::1'
  ]) {
    assert.equal(isPublicIpAddress(address), false, address);
  }

  for (const address of [
    '1.1.1.1',
    '8.8.8.8',
    '2000::1',
    '2001:4860:4860::8888',
    '2606:4700:4700::1111'
  ]) {
    assert.equal(isPublicIpAddress(address), true, address);
  }
});
