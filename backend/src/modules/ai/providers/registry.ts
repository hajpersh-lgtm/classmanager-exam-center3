import { AiProvider } from './ai-provider';
import { MockAiProvider } from './mock.provider';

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
 * The production registry intentionally contains no external adapter yet: a
 * provider is only added after it has been verified for the deployment target.
 * The mock adapter is registered exclusively for the automated test suite, so
 * it can never answer a real request or act as a fallback.
 */
export function createDefaultProviderRegistry(): AiProviderRegistry {
  const registry = new AiProviderRegistry();
  if (process.env.NODE_ENV === 'test') registry.register(new MockAiProvider());
  return registry;
}
