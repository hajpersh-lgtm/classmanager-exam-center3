import { Injectable, Logger } from '@nestjs/common';
import { ApiError, errors } from '../../common/errors';
import { Principal } from '../../common/principal';
import { AiConfig, getAiConfig } from './ai.config';
import { aiErrorForProviderCode, aiErrors } from './ai.errors';
import { AiQuotaService, AiQuotaSummary } from './ai-quota.service';
import { AiUsageService } from './ai-usage.service';
import { AiProvider, AiProviderError, AiProviderResponse, AiProviderUsage } from './providers/ai-provider';
import { AiProviderRegistry } from './providers/registry';

export interface AiGenerateInput {
  feature: string;
  prompt: string;
  system?: string;
  json?: boolean;
  maxTokens?: number;
}

export interface AiGenerateResult {
  text: string;
  json?: unknown;
  provider: string;
  model: string;
  usage?: AiProviderUsage;
  latencyMs: number;
  quota: AiQuotaSummary;
}

export interface AiGatewayStatus {
  configured: boolean;
  provider: string | null;
  model: string | null;
}

interface ActiveProvider {
  provider: AiProvider;
  config: AiConfig;
}

/**
 * The single entry point for every AI feature.
 *
 * Responsibilities, in order: verify the caller, resolve the configured
 * adapter, reserve quota atomically, call the provider under a timeout,
 * normalize failures into user-safe errors and record usage. Feature code never
 * touches a provider SDK or a credential directly.
 */
@Injectable()
export class AiGatewayService {
  private readonly logger = new Logger('AiGateway');

  constructor(
    private readonly registry: AiProviderRegistry,
    private readonly quota: AiQuotaService,
    private readonly usage: AiUsageService
  ) {}

  /** Safe public description: no credential, no provider settings. */
  describe(): AiGatewayStatus {
    const config = getAiConfig();
    const provider = this.registry.resolve(config.provider);
    const configured = !!provider && !!config.model && (!provider.requiresApiKey || !!config.apiKey);
    return {
      configured,
      provider: provider ? provider.id : config.provider || null,
      model: config.model || null
    };
  }

  async generate(principal: Principal, input: AiGenerateInput): Promise<AiGenerateResult> {
    const user = this.requireUser(principal);
    const active = this.resolveActiveProvider();
    if (!active) throw aiErrors.notConfigured();

    const { provider, config } = active;
    let quota: AiQuotaSummary;
    try {
      quota = await this.quota.reserve(user.userId);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'AI_TEACHER_QUOTA_EXHAUSTED') {
        await this.record({
          userId: user.userId,
          workspaceId: user.workspaceId,
          feature: input.feature,
          provider: provider.id,
          model: config.model,
          status: 'rejected',
          errorCode: error.code
        });
      }
      throw error;
    }

    const startedAt = Date.now();
    let response: AiProviderResponse;
    try {
      response = await this.callProvider(provider, config, input);
      if (!response || typeof response.text !== 'string' || (!response.text.trim() && response.json === undefined)) {
        throw new AiProviderError('AI_INVALID_RESPONSE');
      }
      if (input.json && response.json === undefined) {
        try {
          response.json = JSON.parse(response.text);
        } catch {
          throw new AiProviderError('AI_INVALID_RESPONSE');
        }
      }
    } catch (error) {
      const mapped = this.normalize(error, provider.id);
      await this.record({
        userId: user.userId,
        workspaceId: user.workspaceId,
        feature: input.feature,
        provider: provider.id,
        model: config.model,
        status: 'failed',
        errorCode: mapped.code,
        latencyMs: Date.now() - startedAt
      });
      throw mapped;
    }

    const latencyMs = Date.now() - startedAt;
    await this.record({
      userId: user.userId,
      workspaceId: user.workspaceId,
      feature: input.feature,
      provider: provider.id,
      model: config.model,
      status: 'succeeded',
      usage: response.usage,
      latencyMs,
      metadata: { json: input.json === true, promptChars: input.prompt.length }
    });

    return {
      text: response.text,
      ...(input.json ? { json: response.json } : {}),
      provider: provider.id,
      model: config.model,
      usage: response.usage,
      latencyMs,
      quota
    };
  }

  private requireUser(principal: Principal): { userId: string; workspaceId: string | null } {
    if (!principal || principal.kind !== 'user' || !principal.userId) {
      throw errors.forbidden('این بخش فقط برای معلمان در دسترس است.');
    }
    return { userId: principal.userId, workspaceId: principal.workspaceId ?? null };
  }

  private resolveActiveProvider(): ActiveProvider | null {
    const config = getAiConfig();
    const provider = this.registry.resolve(config.provider);
    if (!provider || !config.model) return null;
    if (provider.requiresApiKey && !config.apiKey) return null;
    return { provider, config };
  }

  private async callProvider(
    provider: AiProvider,
    config: AiConfig,
    input: AiGenerateInput
  ): Promise<AiProviderResponse> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AiProviderError('AI_TIMEOUT'));
      }, config.timeoutMs);
    });

    try {
      return await Promise.race([
        provider.generate({
          model: config.model,
          apiKey: config.apiKey,
          system: input.system,
          prompt: input.prompt,
          json: input.json === true,
          maxTokens: input.maxTokens,
          timeoutMs: config.timeoutMs,
          settings: config.providerSettings,
          signal: controller.signal
        }),
        timeout
      ]);
    } finally {
      clearTimeout(timer!);
    }
  }

  /** Never surface an adapter message: only its category reaches the caller. */
  private normalize(error: unknown, providerId: string): ApiError {
    if (error instanceof ApiError) return error;
    const code = error instanceof AiProviderError ? error.code : 'AI_UNAVAILABLE';
    this.logger.warn(`AI provider failure provider=${providerId} code=${code}`);
    return aiErrorForProviderCode(code);
  }

  private async record(input: Parameters<AiUsageService['record']>[0]): Promise<void> {
    try {
      await this.usage.record(input);
    } catch {
      // Usage accounting must never turn a provider answer into a failure.
      this.logger.warn('AI usage record could not be stored');
    }
  }
}
