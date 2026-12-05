import { AiProvider, AiProviderRequest, AiProviderResponse } from './ai-provider';

/**
 * Test-only adapter. It is registered exclusively when the process runs the
 * test suite (NODE_ENV=test), so it can never act as a production fallback.
 * Its output is deliberately labelled so nobody mistakes it for a real model.
 */
export class MockAiProvider implements AiProvider {
  readonly id = 'mock';
  readonly requiresApiKey = false;

  async generate(request: AiProviderRequest): Promise<AiProviderResponse> {
    if (request.signal.aborted) throw new Error('aborted');
    const payload = {
      mock: true,
      model: request.model,
      promptLength: request.prompt.length
    };
    const text = request.json ? JSON.stringify(payload) : `[mock-ai] ${request.prompt.slice(0, 200)}`;
    const promptTokens = Math.ceil(request.prompt.length / 4);
    const completionTokens = Math.ceil(text.length / 4);
    return {
      text,
      json: request.json ? payload : undefined,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
    };
  }
}
