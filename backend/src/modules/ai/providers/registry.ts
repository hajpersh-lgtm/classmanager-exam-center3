import { AiProvider } from './ai-provider';
import { GeminiProvider } from './gemini.provider';
import { DeepSeekProvider, GroqProvider, OpenAiProvider, OpenRouterProvider } from './openai-compatible.provider';
import { MockAiProvider } from './mock.provider';
import { ContentStudioTestProvider } from './studio-test.provider';

/**
 * Provider registry. Feature code depends only on AiProvider; providers are
 * selected centrally and can be routed per task without rewriting features.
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

  unregister(id: string): void {
    this.providers.delete(id);
  }

  ids(): string[] {
    return Array.from(this.providers.keys());
  }
}

/**
 * Production adapters are provider-agnostic at the feature layer. OpenAI and
 * Groq share a tested OpenAI-compatible transport but keep separate provider
 * IDs, endpoints, credentials, models and usage records.
 */
export function createDefaultProviderRegistry(): AiProviderRegistry {
  const registry = new AiProviderRegistry([
    new GeminiProvider(),
    new GroqProvider(),
    new OpenAiProvider(),
    new OpenRouterProvider(),
    new DeepSeekProvider()
  ]);
  if (process.env.NODE_ENV === 'test') {
    registry.register(new MockAiProvider());
    registry.register(new ContentStudioTestProvider());
  }
  return registry;
}
