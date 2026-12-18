import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { getAiConfig } from '../ai/ai.config';
import { AiProviderError } from '../ai/providers/ai-provider';
import { AiProviderRegistry } from '../ai/providers/registry';
import { cleanText, studioErrors } from './content-studio.constants';

export interface StudioGenerationInput {
  system: string;
  prompt: string;
  maxTokens?: number;
}

export interface StudioGenerationResult {
  json: unknown;
  text: string;
  provider: string;
  model: string;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number; currency?: string };
  latencyMs: number;
}

export interface ProviderView {
  provider: string;
  model: string;
  enabled: boolean;
  isPaid: boolean;
  notes: string;
  available: boolean;
  configured: boolean;
  active: boolean;
  requiresApiKey: boolean;
  updatedAt: string | null;
}

/**
 * Provider-agnostic gateway for the Content Studio.
 *
 * It shares the adapter registry (Gemini first, others plug in later) but has
 * its own enable switch and quota ledger, completely separate from the teacher
 * AI gateway. The API key is read from the server environment on each call and
 * is only handed to the adapter — it never reaches a response, an audit row or
 * a log line.
 */
@Injectable()
export class ContentStudioGatewayService {
  private readonly logger = new Logger('ContentStudioGateway');

  constructor(
    private readonly registry: AiProviderRegistry,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  private activeProviderId(): string {
    return getAiConfig().provider || 'gemini';
  }

  private async providerRow(provider: string): Promise<any | null> {
    const rows: any[] = await this.dataSource.query(
      `SELECT provider, model, enabled, is_paid, notes, updated_at FROM ai_content_providers WHERE provider = $1`,
      [provider]
    );
    return rows.length ? rows[0] : null;
  }

  private isEnabled(provider: string, row: any | null): boolean {
    if (row) return row.enabled === true;
    // Only the default free Gemini provider is enabled out of the box; a test
    // adapter registered by the suite is allowed in the test environment.
    if (provider === 'gemini') return true;
    return process.env.NODE_ENV === 'test' && (provider === 'mock' || provider === 'studio-test');
  }

  async describe(): Promise<{ provider: string; model: string; configured: boolean; enabled: boolean; available: boolean }> {
    const config = getAiConfig();
    const providerId = this.activeProviderId();
    const adapter = this.registry.resolve(providerId);
    const row = await this.providerRow(providerId);
    const model = cleanText((row && row.model) || config.model, 120);
    const configured = !!adapter && !!model && (!adapter.requiresApiKey || !!config.apiKey);
    return {
      provider: providerId,
      model,
      configured,
      enabled: this.isEnabled(providerId, row),
      available: !!adapter
    };
  }

  async providers(): Promise<ProviderView[]> {
    const config = getAiConfig();
    const activeId = this.activeProviderId();
    const rows: any[] = await this.dataSource.query(
      `SELECT provider, model, enabled, is_paid, notes, updated_at FROM ai_content_providers ORDER BY provider`
    );
    const byId = new Map<string, any>(rows.map((row) => [row.provider, row]));
    const ids = new Set<string>([...this.registry.ids(), ...rows.map((row) => String(row.provider))]);
    const out: ProviderView[] = [];
    for (const id of Array.from(ids).sort()) {
      const adapter = this.registry.resolve(id);
      const row = byId.get(id);
      const model = cleanText((row && row.model) || (id === activeId ? config.model : ''), 120);
      const requiresApiKey = adapter ? adapter.requiresApiKey : true;
      const configured = !!adapter && !!model && (!requiresApiKey || !!config.apiKey);
      out.push({
        provider: id,
        model,
        enabled: this.isEnabled(id, row),
        isPaid: row ? row.is_paid === true : false,
        notes: row ? String(row.notes || '') : '',
        available: !!adapter,
        configured,
        active: id === activeId,
        requiresApiKey,
        updatedAt: row && row.updated_at ? new Date(row.updated_at).toISOString() : null
      });
    }
    return out;
  }

  async updateProvider(actor: string, providerId: string, input: Record<string, unknown>, ip = ''): Promise<ProviderView[]> {
    const provider = cleanText(providerId, 60);
    if (!provider || !/^[a-z0-9_-]{2,60}$/i.test(provider)) throw errors.validation('شناسهٔ ارائه‌دهنده معتبر نیست.');
    const current = await this.providerRow(provider);
    const isPaid = input.isPaid === undefined ? current?.is_paid === true : input.isPaid === true;
    const enabled = input.enabled === undefined ? current?.enabled === true : input.enabled === true;
    // A paid provider can never be switched on from the panel alone: the
    // product owner must explicitly allow paid providers on the server.
    if (enabled && isPaid && process.env.AI_CONTENT_ALLOW_PAID_PROVIDER !== 'yes') {
      throw errors.forbidden('فعال‌سازی ارائه‌دهندهٔ پولی بدون تأیید صریح مالک محصول روی سرور مجاز نیست.');
    }
    const model = input.model === undefined ? cleanText(current?.model || '', 120) : cleanText(input.model, 120);
    const notes = input.notes === undefined ? cleanText(current?.notes || '', 500) : cleanText(input.notes, 500);
    await this.dataSource.query(
      `INSERT INTO ai_content_providers (provider, model, enabled, is_paid, notes, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (provider) DO UPDATE SET
         model = EXCLUDED.model, enabled = EXCLUDED.enabled, is_paid = EXCLUDED.is_paid,
         notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [provider, model, enabled, isPaid, notes, actor]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.provider.updated',
      entity: 'ai_content_providers',
      entityId: provider,
      metadata: { provider, model, enabled, isPaid },
      ip
    });
    return this.providers();
  }

  async generate(input: StudioGenerationInput): Promise<StudioGenerationResult> {
    const config = getAiConfig();
    const providerId = this.activeProviderId();
    const adapter = this.registry.resolve(providerId);
    const row = await this.providerRow(providerId);
    const model = cleanText((row && row.model) || config.model, 120);
    if (!adapter || !model || (adapter.requiresApiKey && !config.apiKey)) throw studioErrors.notConfigured();
    if (!this.isEnabled(providerId, row)) throw studioErrors.providerDisabled();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const startedAt = Date.now();
    try {
      const response = await adapter.generate({
        model,
        apiKey: config.apiKey,
        system: input.system,
        prompt: input.prompt,
        json: true,
        maxTokens: input.maxTokens,
        timeoutMs: config.timeoutMs,
        settings: config.providerSettings,
        signal: controller.signal
      });
      let json = response.json;
      if (json === undefined) {
        try {
          json = JSON.parse(response.text);
        } catch {
          throw new AiProviderError('AI_INVALID_RESPONSE');
        }
      }
      return {
        json,
        text: typeof response.text === 'string' ? response.text : '',
        provider: providerId,
        model,
        usage: response.usage,
        latencyMs: Date.now() - startedAt
      };
    } catch (error) {
      const code = error instanceof AiProviderError ? error.code : controller.signal.aborted ? 'AI_TIMEOUT' : 'AI_UNAVAILABLE';
      this.logger.warn(`Content Studio provider ${providerId} failed: ${code}`);
      throw studioErrors.providerFailed(code);
    } finally {
      clearTimeout(timer);
    }
  }
}
