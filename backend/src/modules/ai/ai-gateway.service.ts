import { Injectable, Logger } from '@nestjs/common';
import { ApiError, errors } from '../../common/errors';
import { Principal } from '../../common/principal';
import { AiConfig, getAiConfig } from './ai.config';
import { aiErrorForProviderCode, aiErrors, isRefundableAiError } from './ai.errors';
import { AiQuotaService, AiQuotaSummary } from './ai-quota.service';
import { AiUsageService } from './ai-usage.service';
import { FeatureFlagsService } from '../features/feature-flags.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { AiProvider, AiProviderError, AiProviderResponse, AiProviderUsage } from './providers/ai-provider';
import { AiProviderRegistry } from './providers/registry';
import { AiTaskRouteResolution, AiTaskRouterService, isRetryableAiProviderFailure } from './ai-task-router.service';
import { getAiTaskDefinition, isAiTaskKey } from './ai-task.registry';
import { AiProviderCircuitBreakerService } from './ai-provider-circuit-breaker.service';
import { AiTaskSpendBudgetService, AiSpendReservation } from './ai-task-spend-budget.service';
import { AiProviderCredentialsService } from './ai-provider-credentials.service';

export interface AiGenerateInput {
  feature: string;
  prompt: string;
  system?: string;
  json?: boolean;
  maxTokens?: number;
  /** Set only by a trusted server module after identifiers have been removed. */
  dataMinimized?: boolean;
}

export interface AiGenerateResult {
  text: string;
  json?: unknown;
  provider: string;
  model: string;
  usage?: AiProviderUsage;
  latencyMs: number;
  quota: AiQuotaSummary;
  routing?: {
    taskKey: string;
    mode: 'legacy' | 'manual' | 'automatic';
    attemptCount: number;
    fallbackUsed: boolean;
    humanApprovalRequired: boolean;
  };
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

interface AttemptResult {
  provider: string;
  model: string;
  errorCode?: string;
}

/**
 * The single entry point for every AI feature.
 *
 * Public generic generation remains on the legacy route for compatibility.
 * Trusted backend feature modules call generateTask() with a server-owned task
 * key to opt into admin-managed manual/automatic routing and bounded fallback.
 */
@Injectable()
export class AiGatewayService {
  private readonly logger = new Logger('AiGateway');

  constructor(
    private readonly registry: AiProviderRegistry,
    private readonly quota: AiQuotaService,
    private readonly usage: AiUsageService,
    private readonly flags: FeatureFlagsService,
    private readonly settings: PlatformSettingsService,
    private readonly taskRouter: AiTaskRouterService,
    private readonly circuitBreaker?: AiProviderCircuitBreakerService,
    private readonly spendBudget?: AiTaskSpendBudgetService,
    private readonly providerCredentials?: AiProviderCredentialsService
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

  /** Effective provider policy for trusted feature modules, including DB consent and custom providers. */
  async providerPolicy(providerId: string) {
    if (!this.providerCredentials) throw errors.conflict('سیاست ارائه‌دهندگان هوش مصنوعی آماده نیست.');
    return this.providerCredentials.providerPolicy(providerId);
  }

  generate(principal: Principal, input: AiGenerateInput): Promise<AiGenerateResult> {
    return this.execute(principal, input, undefined);
  }

  /**
   * Resolve a task route before a feature reads or prepares protected content.
   * The returned provider credentials remain server-side and are only passed
   * back to this gateway by trusted feature services for the same operation.
   */
  async resolveTaskRoute(taskKey: string): Promise<AiTaskRouteResolution> {
    const definition = getAiTaskDefinition(taskKey);
    if (!definition || !isAiTaskKey(taskKey)) throw errors.validation('وظیفهٔ هوش مصنوعی معتبر نیست.');
    const route = await this.taskRouter.resolve(taskKey, getAiConfig(), { deferCircuitBreaker: true });
    if (!route || !route.candidates.length) throw aiErrors.unavailable();
    return route;
  }

  /**
   * Internal entry point for feature modules after their own authorization,
   * data-minimization and consent checks have passed. Task keys are not accepted
   * from the generic teacher-facing HTTP endpoint.
   */
  generateTask(
    principal: Principal,
    taskKey: string,
    input: AiGenerateInput,
    resolvedRoute?: AiTaskRouteResolution
  ): Promise<AiGenerateResult> {
    const definition = getAiTaskDefinition(taskKey);
    if (!definition || !isAiTaskKey(taskKey)) throw errors.validation('وظیفهٔ هوش مصنوعی معتبر نیست.');
    if (resolvedRoute && resolvedRoute.taskKey !== taskKey) {
      throw errors.validation('مسیر مسیریابی با وظیفهٔ هوش مصنوعی سازگار نیست.');
    }
    if (resolvedRoute && !resolvedRoute.candidates.length) throw aiErrors.unavailable();
    if (definition.requiresDataMinimization && input.dataMinimized !== true) {
      throw errors.forbidden('پیش از ارسال داده به هوش مصنوعی، شناسه‌ها و اطلاعات مستقیم دانش‌آموزان باید حذف یا مستعارسازی شوند.');
    }
    return this.execute(principal, input, taskKey, resolvedRoute);
  }

  private async execute(
    principal: Principal,
    input: AiGenerateInput,
    taskKey?: string,
    resolvedRoute?: AiTaskRouteResolution
  ): Promise<AiGenerateResult> {
    const user = this.requireUser(principal);
    if (!(await this.settings.get<boolean>('ai.enabled'))) {
      throw aiErrors.featureDisabled('دسترسی به هوش مصنوعی در حال حاضر غیرفعال است.');
    }
    if (!(await this.flags.isEnabled('ai.generate'))) {
      throw aiErrors.featureDisabled('قابلیت تولید با هوش مصنوعی در حال حاضر غیرفعال است.');
    }

    const baseConfig = getAiConfig();
    let route = taskKey ? (resolvedRoute || await this.taskRouter.resolve(taskKey, baseConfig)) : null;
    if (route?.circuitBreakerDeferred) {
      // Content preparation may take longer than the half-open probe lease.
      // Acquire the single probe only now, immediately before quota/provider dispatch.
      const available = this.circuitBreaker
        ? await this.circuitBreaker.filterAvailable(taskKey!, route.candidates)
        : route.candidates;
      if (!available.length) throw aiErrors.unavailable();
      route = {
        ...route,
        candidates: available,
        maxAttempts: Math.min(route.maxAttempts, available.length),
        allowFallback: route.allowFallback && available.length > 1,
        circuitBreakerDeferred: false
      };
    }
    const legacy = route ? null : this.resolveActiveProvider();
    const candidates = route ? route.candidates : legacy ? [legacy] : [];
    if (!candidates.length) {
      if (route?.mode === 'manual' || route?.mode === 'automatic') throw aiErrors.unavailable();
      throw aiErrors.notConfigured();
    }
    const first = candidates[0];
    const effectiveJson = input.json === true || route?.requiresJson === true;
    const maxAttempts = route ? Math.min(route.maxAttempts, candidates.length) : 1;
    const allowFallback = route?.allowFallback === true && maxAttempts > 1;

    let quota: AiQuotaSummary;
    try {
      quota = await this.quota.reserve(user.userId);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'AI_TEACHER_QUOTA_EXHAUSTED') {
        await this.record({
          userId: user.userId,
          workspaceId: user.workspaceId,
          feature: input.feature,
          provider: first.provider.id,
          model: first.config.model,
          status: 'rejected',
          errorCode: error.code,
          metadata: taskKey ? { taskKey, routeMode: route?.mode || 'legacy' } : undefined
        });
      }
      throw error;
    }

    const overallStarted = Date.now();
    const attempts: AttemptResult[] = [];
    let lastFailure: ApiError | null = null;
    let lastFailureEventId: string | null = null;
    let lastFailurePeriod = quota.period;

    for (let index = 0; index < maxAttempts; index += 1) {
      const current = candidates[index];
      const attemptStarted = Date.now();
      let spendReservation: AiSpendReservation | null = null;
      try {
        if (taskKey && this.spendBudget) {
          const configuredMax = Number(current.config.providerSettings?.maxOutputTokens);
          const maxOutputTokens = Number.isFinite(configuredMax) && configuredMax > 0
            ? configuredMax : Math.max(1, input.maxTokens || 2000);
          spendReservation = await this.spendBudget.reserve(
            taskKey, current.provider.id, current.config.model, input.prompt, input.system, maxOutputTokens
          );
        }
        const response = await this.callProvider(current.provider, current.config, input, effectiveJson);
        if (!response || typeof response.text !== 'string' || (!response.text.trim() && response.json === undefined)) {
          throw new AiProviderError('AI_INVALID_RESPONSE');
        }
        if (effectiveJson && response.json === undefined) {
          try {
            response.json = JSON.parse(response.text);
          } catch {
            throw new AiProviderError('AI_INVALID_RESPONSE');
          }
        }

        if (spendReservation) {
          try { await this.spendBudget?.settle(spendReservation, response.usage, true); }
          catch { this.logger.warn('AI spend reservation settlement deferred to conservative expiry recovery'); }
        }
        if (taskKey) {
          try {
            await this.circuitBreaker?.recordSuccess(taskKey, current.provider.id, current.config.model);
          } catch {
            this.logger.warn('AI circuit success state could not be stored');
          }
        }
        const latencyMs = Date.now() - overallStarted;
        const attemptLog = attempts.concat([{ provider: current.provider.id, model: current.config.model }]);
        const metadata: Record<string, unknown> = {
          json: effectiveJson,
          promptChars: input.prompt.length,
          ...(taskKey ? {
            taskKey,
            routeMode: route?.mode || 'legacy',
            attemptCount: attemptLog.length,
            fallbackUsed: attemptLog.length > 1,
            attempts: attemptLog
          } : {})
        };
        if (response.usage?.cost !== undefined) {
          metadata.cost = response.usage.cost;
          metadata.costCurrency = response.usage.currency || 'USD';
          metadata.costEstimated = response.usage.costEstimated === true;
        }
        await this.record({
          userId: user.userId,
          workspaceId: user.workspaceId,
          feature: input.feature,
          provider: current.provider.id,
          model: current.config.model,
          status: 'succeeded',
          usage: response.usage,
          latencyMs,
          metadata
        });

        return {
          text: response.text,
          ...(effectiveJson ? { json: response.json } : {}),
          provider: current.provider.id,
          model: current.config.model,
          usage: response.usage,
          latencyMs,
          quota,
          ...(taskKey ? {
            routing: {
              taskKey,
              mode: route?.mode || 'legacy',
              attemptCount: attemptLog.length,
              fallbackUsed: attemptLog.length > 1,
              humanApprovalRequired: getAiTaskDefinition(taskKey)?.requiresHumanApproval === true
            }
          } : {})
        };
      } catch (error) {
        if (spendReservation) {
          try { await this.spendBudget?.settle(spendReservation, undefined, false); }
          catch { this.logger.warn('AI spend reservation failure settlement deferred to conservative expiry recovery'); }
        }
        const mapped = this.normalize(error, current.provider.id);
        if (taskKey && isRetryableAiProviderFailure(mapped.code)) {
          try {
            await this.circuitBreaker?.recordRetryableFailure(taskKey, current.provider.id, current.config.model, mapped.code);
          } catch {
            this.logger.warn('AI circuit failure state could not be stored');
          }
        }
        const attemptDuration = Date.now() - attemptStarted;
        attempts.push({ provider: current.provider.id, model: current.config.model, errorCode: mapped.code });
        lastFailure = mapped;
        lastFailureEventId = await this.record({
          userId: user.userId,
          workspaceId: user.workspaceId,
          feature: input.feature,
          provider: current.provider.id,
          model: current.config.model,
          status: 'failed',
          errorCode: mapped.code,
          latencyMs: attemptDuration,
          metadata: taskKey ? {
            taskKey,
            routeMode: route?.mode || 'legacy',
            attemptIndex: index + 1,
            attemptCount: attempts.length,
            fallbackPlanned: allowFallback && index + 1 < maxAttempts
          } : undefined
        });
        if (!allowFallback || index + 1 >= maxAttempts || !isRetryableAiProviderFailure(mapped.code)) {
          if (lastFailureEventId && isRefundableAiError(mapped.code)) {
            await this.refund(lastFailureEventId, user.userId, lastFailurePeriod);
          }
          throw mapped;
        }
        this.logger.warn(`AI task fallback task=${taskKey} failedProvider=${current.provider.id} code=${mapped.code}`);
      }
    }

    const finalError = lastFailure || aiErrors.unavailable();
    if (lastFailureEventId && isRefundableAiError(finalError.code)) {
      await this.refund(lastFailureEventId, user.userId, lastFailurePeriod);
    }
    throw finalError;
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
    input: AiGenerateInput,
    effectiveJson: boolean
  ): Promise<AiProviderResponse> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AiProviderError('AI_TIMEOUT'));
      }, config.timeoutMs);
    });
    const configuredMax = Number(config.providerSettings?.maxOutputTokens);
    const maxTokens = Number.isFinite(configuredMax) && configuredMax > 0
      ? Math.min(input.maxTokens || configuredMax, configuredMax)
      : input.maxTokens;

    try {
      return await Promise.race([
        provider.generate({
          model: config.model,
          apiKey: config.apiKey,
          system: input.system,
          prompt: input.prompt,
          json: effectiveJson,
          maxTokens,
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

  private async record(input: Parameters<AiUsageService['record']>[0]): Promise<string | null> {
    try {
      return await this.usage.record(input);
    } catch {
      this.logger.warn('AI usage record could not be stored');
      return null;
    }
  }

  private async refund(eventId: string, userId: string, period: string): Promise<void> {
    try {
      await this.quota.refund(eventId, userId, period);
    } catch {
      this.logger.warn('AI quota refund could not be applied');
    }
  }
}
