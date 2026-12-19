import { AiProvider } from './ai-provider';
import { GeminiProvider } from './gemini.provider';
import { MockAiProvider } from './mock.provider';
import { ContentStudioTestProvider } from './studio-test.provider';

/**
 * Provider registry. The active adapter is chosen by `AI_PROVIDER`, so adding a
 * real provider later means registering one adapter here and changing server
 * configuration — no feature code changes.
 */
export class AiProviderRegistry {
  private readonly providers = new Map<string, AiProvider>();

  constructor(providers: AiProvider[] = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: AiProvider): void {
    this.providers.set(provider.id, provider);
  }

  resolve(id: string): AiProvider | null {
    if (!id) return null;
    return this.providers.get(id) || null;
  }

  ids(): string[] {
    return Array.from(this.providers.keys());
  }
}

/**
 * Production adapters are registered here; which one answers a request is
 * decided solely by the server-side `AI_PROVIDER` setting. The mock adapter is
 * registered exclusively for the automated test suite, so it can never answer
 * a real request or act as a fallback.
 */
export function createDefaultProviderRegistry(): AiProviderRegistry {
  const registry = new AiProviderRegistry([new GeminiProvider()]);
  if (process.env.NODE_ENV === 'test') {
    registry.register(new MockAiProvider());
    registry.register(new ContentStudioTestProvider());
  }
  return registry;
}
