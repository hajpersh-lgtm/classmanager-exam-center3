import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { AiConfig } from './ai.config';
import { AiProvider } from './providers/ai-provider';
import { AiProviderRegistry } from './providers/registry';
import { AiProviderCredentialsService, isValidAiModelIdentifier } from './ai-provider-credentials.service';
import { AiProviderCircuitBreakerService } from './ai-provider-circuit-breaker.service';
import { getAiTaskDefinition, listAiTaskDefinitions } from './ai-task.registry';

export type AiTaskRouteMode = 'manual' | 'automatic';

export interface AiTaskRouteTarget {
  provider: string;
  model?: string;
}

export interface AiTaskRoutePolicy {
  mode: AiTaskRouteMode;
  targets: AiTaskRouteTarget[];
  timeoutMs: number;
  maxOutputTokens: number;
  maxAttempts: number;
  allowFallback: boolean;
}

export interface AiRoutedProvider {
  provider: AiProvider;
  config: AiConfig;
  credentialId?: string;
}

export interface AiTaskRouteResolution {
  taskKey: string;
  mode: AiTaskRouteMode | 'legacy';
  requiresJson: boolean;
  allowFallback: boolean;
  maxAttempts: number;
  candidates: AiRoutedProvider[];
  /** Circuit-breaker probe acquisition is deferred until the provider is dispatched. */
  circuitBreakerDeferred?: boolean;
}

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{1,59}$/;

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

function clean(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function asTargets(value: unknown): AiTaskRouteTarget[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map((item) => ({
    provider: clean(item?.provider, 60).toLowerCase(),
    ...(clean(item?.model, 120) ? { model: clean(item?.model, 120) } : {})
  }));
}

export function defaultAiTaskRoutePolicy(taskKey: string): AiTaskRoutePolicy {
  const definition = getAiTaskDefinition(taskKey);
  return {
    mode: 'automatic',
    targets: [],
    timeoutMs: definition?.defaultTimeoutMs || 20_000,
    maxOutputTokens: definition?.defaultMaxOutputTokens || 2_000,
    maxAttempts: 3,
    allowFallback: definition?.allowFallback !== false
  };
}

export function normalizeAiTaskRoutePolicy(taskKey: string, value: unknown): AiTaskRoutePolicy {
  const fallback = defaultAiTaskRoutePolicy(taskKey);
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as any : {};
  const mode: AiTaskRouteMode = input.mode === 'manual' ? 'manual' : 'automatic';
  return {
    mode,
    targets: asTargets(input.targets),
    timeoutMs: boundedInteger(input.timeoutMs, fallback.timeoutMs, 1_000, 120_000),
    maxOutputTokens: boundedInteger(input.maxOutputTokens, fallback.maxOutputTokens, 1, 8_192),
    maxAttempts: boundedInteger(input.maxAttempts, fallback.maxAttempts, 1, 5),
    allowFallback: input.allowFallback !== false && fallback.allowFallback
  };
}

export function isRetryableAiProviderFailure(code: string): boolean {
  // Exhausted provider quota is a hard stop: do not fallback and risk
  // unexpected billing. Capacity pressure is transient and can be retried.
  return ['AI_TIMEOUT', 'AI_UNAVAILABLE', 'AI_RATE_LIMITED', 'AI_PROVIDER_CAPACITY_EXCEEDED', 'AI_INVALID_RESPONSE'].includes(code);
}

@Injectable()
export class AiTaskRouterService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly registry: AiProviderRegistry,
    private readonly credentials: AiProviderCredentialsService,
    private readonly audit: AuditService,
    private readonly circuitBreaker?: AiProviderCircuitBreakerService
  ) {}

  async adminView() {
    const rows = await this.dataSource.query('SELECT task_key, policy, updated_at FROM ai_task_routes');
    const stored = new Map(rows.map((row: any) => [String(row.task_key), row]));
    const [credentialView] = await Promise.all([this.credentials.list()]);
    return {
      tasks: listAiTaskDefinitions().map((definition) => {
        const row: any = stored.get(definition.key);
        const policy = normalizeAiTaskRoutePolicy(definition.key, row?.policy);
        return {
          ...definition,
          policy,
          configured: !!row,
          updatedAt: row?.updated_at || null
        };
      }),
      providers: credentialView.providers,
      credentials: credentialView.credentials
    };
  }

  async save(actor: string, taskKeyValue: string, body: any, ip = '') {
    const taskKey = clean(taskKeyValue, 80).toLowerCase();
    const definition = getAiTaskDefinition(taskKey);
    if (!definition) throw errors.notFound('وظیفهٔ هوش مصنوعی در فهرست مجاز وجود ندارد.');

    const mode: AiTaskRouteMode = body?.mode === 'manual' ? 'manual' : body?.mode === 'automatic' ? 'automatic' : '' as any;
    if (!mode) throw errors.validation('حالت مسیریابی معتبر نیست.');
    const rawTargets = Array.isArray(body?.targets) ? body.targets : [];
    if (rawTargets.length > 10 || (mode === 'manual' && rawTargets.length === 0)) {
      throw errors.validation('حالت دستی حداقل به یک مقصد اصلی نیاز دارد و حداکثر ۱۰ مقصد مجاز است.');
    }
    const seen = new Set<string>();
    const targets: AiTaskRouteTarget[] = [];
    for (const item of rawTargets) {
      const provider = clean(item?.provider, 60).toLowerCase();
      const model = clean(item?.model, 120);
      if (!PROVIDER_PATTERN.test(provider)) {
        throw errors.validation('یکی از شناسه‌های ارائه‌دهنده معتبر نیست.');
      }
      if (model && !isValidAiModelIdentifier(model)) throw errors.validation('شناسهٔ یکی از مدل‌ها معتبر نیست.');
      if (!(await this.credentials.isProviderAllowed(provider)) || !this.registry.resolve(provider)) {
        throw errors.forbidden('ارائه‌دهنده پشتیبانی نمی‌شود، غیرفعال است یا تأیید هزینه ندارد.');
      }
      if (model && !(await this.credentials.isModelAllowed(provider, model))) {
        throw errors.validation('مدل انتخاب‌شده در فهرست مدل‌های ثبت‌شدهٔ این سرویس‌دهنده نیست.');
      }
      const key = provider + ':' + model;
      if (seen.has(key)) throw errors.validation('یک مقصد تکراری در فهرست مدل‌ها وجود دارد.');
      seen.add(key);
      targets.push({ provider, ...(model ? { model } : {}) });
    }
    const reason = clean(body?.reason, 500) || 'تغییر تنظیمات مسیریابی از مرکز هوش مصنوعی';
    const policy: AiTaskRoutePolicy = {
      mode,
      targets,
      timeoutMs: boundedInteger(body?.timeoutMs, definition.defaultTimeoutMs, 1_000, 120_000),
      maxOutputTokens: boundedInteger(body?.maxOutputTokens, definition.defaultMaxOutputTokens, 1, 8_192),
      maxAttempts: boundedInteger(body?.maxAttempts, 3, 1, 5),
      allowFallback: body?.allowFallback !== false && definition.allowFallback
    };

    await this.dataSource.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ai_task_routes (task_key, policy, updated_by)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (task_key) DO UPDATE
           SET policy = EXCLUDED.policy, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [taskKey, JSON.stringify(policy), actor]
      );
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.task_route.updated',
        entity: 'ai_task_route',
        entityId: taskKey,
        metadata: {
          taskKey,
          mode,
          targets,
          timeoutMs: policy.timeoutMs,
          maxOutputTokens: policy.maxOutputTokens,
          maxAttempts: policy.maxAttempts,
          allowFallback: policy.allowFallback,
          reason
        },
        ip
      }, tx);
    });
    return { taskKey, policy };
  }

  async resolve(
    taskKeyValue: string | undefined,
    legacyConfig: AiConfig,
    options: { deferCircuitBreaker?: boolean } = {}
  ): Promise<AiTaskRouteResolution | null> {
    const taskKey = clean(taskKeyValue, 80).toLowerCase();
    const definition = getAiTaskDefinition(taskKey);
    if (!definition) return null;

    const rows = await this.dataSource.query(
      'SELECT policy FROM ai_task_routes WHERE task_key = $1 LIMIT 1',
      [taskKey]
    );
    // Until an administrator configures a task, keep existing features on their
    // current server-configured provider. A new task never silently sends data
    // to every key that happens to be stored in the credential vault.
    if (!rows.length) {
      const legacyAllowed = legacyConfig.provider
        ? await this.credentials.isProviderAllowed(legacyConfig.provider)
        : false;
      const legacy = legacyAllowed ? this.registry.resolve(legacyConfig.provider) : null;
      const candidates = legacy && legacyConfig.model && (!legacy.requiresApiKey || !!legacyConfig.apiKey)
        ? [{ provider: legacy, config: { ...legacyConfig } }]
        : [];
      return {
        taskKey,
        mode: 'legacy',
        requiresJson: definition.requiresJson,
        allowFallback: false,
        maxAttempts: 1,
        candidates,
        ...(options.deferCircuitBreaker ? { circuitBreakerDeferred: true } : {})
      };
    }

    const policy = normalizeAiTaskRoutePolicy(taskKey, rows[0].policy);
    // In automatic mode, the manager's task-specific target list is an
    // allowlist, not merely a preference list. A saved key for an unrelated
    // task must never become eligible just because it is active globally.
    // An empty list retains only the legacy server-configured provider.
    const targets = policy.mode === 'automatic' && policy.targets.length === 0
      ? (legacyConfig.provider
        ? [{ provider: legacyConfig.provider, ...(legacyConfig.model ? { model: legacyConfig.model } : {}) }]
        : [])
      : policy.targets;
    let candidates = await this.resolveTargets(targets, legacyConfig, policy.timeoutMs, policy.maxOutputTokens);

    if (policy.mode === 'automatic') {
      candidates = await this.rankAutomatically(taskKey, candidates, targets);
    }
    if (this.circuitBreaker && !options.deferCircuitBreaker) {
      candidates = await this.circuitBreaker.filterAvailable(taskKey, candidates);
    }
    const limit = policy.allowFallback ? policy.maxAttempts : 1;
    return {
      taskKey,
      mode: policy.mode,
      requiresJson: definition.requiresJson,
      allowFallback: policy.allowFallback,
      maxAttempts: Math.min(limit, candidates.length),
      candidates: candidates.slice(0, limit),
      ...(options.deferCircuitBreaker ? { circuitBreakerDeferred: true } : {})
    };
  }

  private async resolveTargets(
    targets: AiTaskRouteTarget[],
    legacyConfig: AiConfig,
    timeoutMs: number,
    maxOutputTokens: number
  ): Promise<AiRoutedProvider[]> {
    const candidates: AiRoutedProvider[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
      const providerId = target.provider;
      const targetKey = providerId + ':' + (target.model || '');
      if (seen.has(targetKey)) continue;
      seen.add(targetKey);
      if (!(await this.credentials.isProviderAllowed(providerId))) continue;
      const adapter = this.registry.resolve(providerId);
      if (!adapter) continue;

      const stored = await this.credentials.active(providerId);
      const usesLegacy = legacyConfig.provider === providerId;
      const apiKey = stored?.apiKey || (usesLegacy ? legacyConfig.apiKey : '');
      const model = target.model || stored?.model || (usesLegacy ? legacyConfig.model : '');
      if (!model || (adapter.requiresApiKey && !apiKey)) continue;
      if (!(await this.credentials.isModelAllowed(providerId, model))) continue;
      candidates.push({
        provider: adapter,
        credentialId: stored?.id,
        config: {
          ...legacyConfig,
          provider: providerId,
          model,
          apiKey,
          timeoutMs,
          providerSettings: { ...legacyConfig.providerSettings, maxOutputTokens }
        }
      });
    }
    return candidates;
  }

  private async rankAutomatically(
    taskKey: string,
    candidates: AiRoutedProvider[],
    preferred: AiTaskRouteTarget[]
  ): Promise<AiRoutedProvider[]> {
    if (candidates.length < 2) return candidates;
    let metrics: any[] = [];
    try {
      metrics = await this.dataSource.query(
        `SELECT provider,
                count(*)::int AS attempts,
                count(*) FILTER (WHERE status = 'succeeded')::int AS successes,
                coalesce(avg(latency_ms), 0)::float AS "avgLatency"
           FROM ai_usage_events
          WHERE created_at >= now() - interval '7 days'
            AND (feature = $1 OR metadata->>'taskKey' = $1)
          GROUP BY provider`,
        [taskKey]
      );
    } catch {
      return candidates;
    }
    const stats = new Map(metrics.map((row: any) => [String(row.provider), row]));
    const priority = new Map(preferred.map((item, index) => [item.provider, index]));
    return [...candidates].sort((a, b) => {
      const left: any = stats.get(a.provider.id);
      const right: any = stats.get(b.provider.id);
      const leftMature = Number(left?.attempts || 0) >= 3;
      const rightMature = Number(right?.attempts || 0) >= 3;
      if (leftMature && rightMature) {
        const leftRate = Number(left.successes || 0) / Number(left.attempts);
        const rightRate = Number(right.successes || 0) / Number(right.attempts);
        if (leftRate !== rightRate) return rightRate - leftRate;
        const latencyDiff = Number(left.avgLatency || 0) - Number(right.avgLatency || 0);
        if (Math.abs(latencyDiff) >= 50) return latencyDiff;
      }
      return (priority.get(a.provider.id) ?? 10_000) - (priority.get(b.provider.id) ?? 10_000);
    });
  }
}
