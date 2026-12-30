import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { classifyProvider, ProviderClassification, PROVIDER_COST_LABELS } from '../content-studio/content-studio-provider-policy';
import {
  decryptCredentialSecret,
  encryptCredentialSecret,
  secretHint
} from '../content-studio/content-studio-credential-crypto';
import { AiProviderError } from './providers/ai-provider';
import { AiProviderRegistry } from './providers/registry';
import { CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL, CLOUDFLARE_WORKERS_AI_PROVIDER_ID, cloudflareWorkersAiEndpoint, OpenAiCompatibleProvider, OpenAiCompatibleFetch } from './providers/openai-compatible.provider';
import { safeOpenAiCompatibleFetch, validateSafeProviderEndpoint } from './providers/safe-openai-compatible-fetch';

export const AI_GATEWAY_CREDENTIAL_SCOPE = 'ai_gateway';
const MAX_SECRET_LENGTH = 4096;
export function isValidAiModelIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^@?[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value);
}

function rowsOf(result: any): any[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0];
  return result;
}

function clean(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function cloudflareAccountIdFromEndpoint(value: unknown): string {
  const match = String(value || '').match(/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([a-f0-9]{32})\/ai\/v1\/chat\/completions\/?$/i);
  return match ? match[1].toLowerCase() : '';
}

function providerTestErrorMessage(code: string): string {
  const messages: Record<string, string> = {
    AI_INVALID_CREDENTIALS: 'توکن Cloudflare معتبر نیست؛ توکن Workers AI و مجوز اجرای مدل را بررسی کنید.',
    AI_PROVIDER_ACCESS_DENIED: 'توکن شناسایی شد اما به حساب یا مدل دسترسی ندارد؛ شناسهٔ حساب و مجوز Workers AI را بررسی کنید.',
    AI_PROVIDER_REGION_RESTRICTED: 'دسترسی از IP یا موقعیت سرور محدود شده است؛ این خطا از توکن یا شناسهٔ مدل نیست.',
    AI_PROVIDER_MODEL_NOT_FOUND: 'مدل پیش‌فرض در Cloudflare پیدا نشد یا شناسهٔ مدل معتبر نیست.',
    AI_PROVIDER_PAID_MODEL: 'این مدل به پلن پولی Cloudflare نیاز دارد؛ مدل رایگان دیگری انتخاب کنید.',
    AI_PROVIDER_QUOTA_EXHAUSTED: 'سهمیهٔ رایگان روزانهٔ Cloudflare تمام شده است؛ اتصال ذخیره نشد.',
    AI_PROVIDER_CAPACITY_EXCEEDED: 'ظرفیت موقت Cloudflare کافی نیست؛ چند لحظه بعد دوباره تلاش کنید.',
    AI_PROVIDER_REJECTED: 'Cloudflare درخواست را رد کرد؛ مدل یا محدودیت‌های حساب را بررسی کنید.',
    AI_RATE_LIMITED: 'Cloudflare موقتاً تعداد درخواست‌ها را محدود کرده است؛ کمی بعد دوباره تلاش کنید.',
    AI_TIMEOUT: 'Cloudflare در مهلت مقرر پاسخ نداد؛ اتصال شبکهٔ سرور را بررسی کنید.',
    AI_UNAVAILABLE: 'Cloudflare از سرور Xdars در دسترس نبود؛ وضعیت شبکه یا سرویس را بررسی کنید.',
    AI_INVALID_RESPONSE: 'پاسخ Cloudflare خالی یا نامعتبر بود؛ اتصال ذخیره نشد.'
  };
  return messages[code] || 'آزمایش Cloudflare ناموفق بود؛ اتصال ذخیره نشد. کد خطا: ' + code;
}

export interface ActiveAiCredential {
  id: string;
  provider: string;
  model: string;
  apiKey: string;
}

@Injectable()
export class AiProviderCredentialsService {
  private readonly logger = new Logger('AiProviderCredentials');
  private readonly customProviderEndpoints = new Map<string, string>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly registry: AiProviderRegistry,
    private readonly audit: AuditService
  ) {}

  async refreshProviderRegistry(): Promise<void> {
    const rows = rowsOf(await this.dataSource.query(
      'SELECT provider_key, endpoint_url FROM ai_provider_catalog WHERE enabled = true'
    ));
    for (const row of rows) {
      const provider = String(row.provider_key || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{1,59}$/.test(provider)) continue;
      if (classifyProvider(provider).known) continue;
      const storedEndpoint = String(row.endpoint_url || '');
      if (this.customProviderEndpoints.get(provider) === storedEndpoint && this.registry.resolve(provider)) continue;
      try {
        const endpoint = await validateSafeProviderEndpoint(storedEndpoint);
        this.registry.register(new OpenAiCompatibleProvider(
          provider,
          endpoint,
          safeOpenAiCompatibleFetch as OpenAiCompatibleFetch
        ));
        this.customProviderEndpoints.set(provider, storedEndpoint);
      } catch {
        this.registry.unregister(provider);
        this.customProviderEndpoints.delete(provider);
        this.logger.warn(`Custom AI provider endpoint rejected or unavailable provider=${provider}`);
      }
    }
  }

  private async assertProvider(providerValue: unknown) {
    await this.refreshProviderRegistry();
    const provider = clean(providerValue, 60).toLowerCase();
    const adapter = this.registry.resolve(provider);
    const builtIn = classifyProvider(provider);
    const customRows = rowsOf(await this.dataSource.query(
      'SELECT cost_status, models FROM ai_provider_catalog WHERE provider_key = $1 AND enabled = true LIMIT 1',
      [provider]
    ));
    const custom = customRows[0];
    if (!/^[a-z0-9_-]{2,60}$/.test(provider) || !adapter || (!builtIn.known && !custom)) {
      throw errors.validation('ارائه‌دهندهٔ انتخاب‌شده پشتیبانی نمی‌شود.');
    }
    const policy = builtIn.known ? builtIn : {
      provider,
      known: true,
      kind: 'external' as const,
      isPaid: custom.cost_status === 'paid',
      costStatus: custom.cost_status as 'paid' | 'unknown',
      costLabel: custom.cost_status === 'paid' ? 'هزینه‌دار' : 'هزینه نامشخص / مشروط',
      requiresOptIn: true,
      optInEnabled: false,
      paidAllowed: false,
      allowed: false,
      models: Array.isArray(custom.models) ? custom.models : []
    };
    return { provider, adapter, policy };
  }

  /**
   * Effective policy for routed features. Built-in and custom providers use
   * the same database-backed consent decision; unknown custom IDs remain
   * denied unless an enabled catalog row exists.
   */
  async providerPolicy(providerValue: string): Promise<ProviderClassification> {
    const provider = clean(providerValue, 60).toLowerCase();
    const builtIn = classifyProvider(provider);
    if (builtIn.known) {
      const allowed = await this.isProviderAllowed(provider);
      return {
        ...builtIn,
        optInEnabled: builtIn.requiresOptIn ? allowed : true,
        paidAllowed: allowed,
        allowed
      };
    }

    const rows = rowsOf(await this.dataSource.query(
      'SELECT cost_status, enabled FROM ai_provider_catalog WHERE provider_key = $1 LIMIT 1',
      [provider]
    ));
    const row = rows[0];
    if (!row) return builtIn;

    const costStatus = row.cost_status === 'paid' ? 'paid' : 'unknown';
    const allowed = row.enabled === true && await this.isProviderAllowed(provider);
    return {
      provider,
      known: true,
      kind: 'external',
      isPaid: costStatus === 'paid',
      costStatus,
      costLabel: PROVIDER_COST_LABELS[costStatus],
      requiresOptIn: true,
      optInEnabled: allowed,
      paidAllowed: allowed,
      allowed
    };
  }

  async isProviderAllowed(providerValue: string): Promise<boolean> {
    const provider = clean(providerValue, 60).toLowerCase();
    await this.refreshProviderRegistry();
    const customRows = rowsOf(await this.dataSource.query(
      'SELECT enabled, cost_status FROM ai_provider_catalog WHERE provider_key = $1 LIMIT 1',
      [provider]
    ));
    if (customRows[0]) {
      if (customRows[0].enabled !== true || !this.registry.resolve(provider)) return false;
      const consent = rowsOf(await this.dataSource.query(
        'SELECT consented FROM ai_provider_cost_consents WHERE provider_key = $1 LIMIT 1',
        [provider]
      ));
      return consent[0]?.consented === true;
    }
    const policy = classifyProvider(provider);
    if (!policy.known) return false;
    if (!policy.requiresOptIn) return true;
    const rows = rowsOf(await this.dataSource.query(
      'SELECT consented FROM ai_provider_cost_consents WHERE provider_key = $1 LIMIT 1',
      [provider]
    ));
    return rows[0]?.consented === true;
  }

  async isModelAllowed(providerValue: string, modelValue: string): Promise<boolean> {
    const provider = clean(providerValue, 60).toLowerCase();
    const model = clean(modelValue, 120);
    const rows = rowsOf(await this.dataSource.query(
      'SELECT models FROM ai_provider_catalog WHERE provider_key = $1 AND enabled = true LIMIT 1',
      [provider]
    ));
    if (!rows[0]) return true;
    const models = Array.isArray(rows[0].models) ? rows[0].models : [];
    return models.includes(model);
  }

  private async assertProviderAllowed(provider: string): Promise<void> {
    if (!(await this.isProviderAllowed(provider))) {
      throw errors.forbidden(
        'هزینه یا سهمیهٔ این ارائه‌دهنده هنوز در پنل مدیر کل تأیید نشده است؛ ابتدا تأیید هزینه را ثبت کنید.'
      );
    }
  }

  async setCostConsent(actor: string, providerValue: unknown, consentedValue: unknown, reasonValue: unknown, ip = '') {
    await this.refreshProviderRegistry();
    const provider = clean(providerValue, 60).toLowerCase();
    const policy = classifyProvider(provider);
    const customRows = rowsOf(await this.dataSource.query(
      'SELECT cost_status, enabled FROM ai_provider_catalog WHERE provider_key = $1 LIMIT 1',
      [provider]
    ));
    const custom = customRows[0];
    const consented = consentedValue === true;
    const reason = clean(reasonValue, 500) || (consented ? 'تأیید شرایط مصرف از مرکز هوش مصنوعی' : 'لغو تأیید مصرف از مرکز هوش مصنوعی');
    if ((!policy.known && !custom) || !this.registry.resolve(provider) || custom?.enabled === false) throw errors.validation('ارائه‌دهنده پشتیبانی نمی‌شود یا غیرفعال است.');
    if (!policy.requiresOptIn && !custom && !consented) throw errors.conflict('ارائه‌دهندهٔ داخلی رایگان نیازی به این تأیید ندارد.');
    await this.dataSource.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ai_provider_cost_consents
           (provider_key, consented, consented_by, consented_at, reason, updated_at)
         VALUES ($1, $2, $3, CASE WHEN $2 THEN now() ELSE NULL END, $4, now())
         ON CONFLICT (provider_key) DO UPDATE SET
           consented = EXCLUDED.consented,
           consented_by = EXCLUDED.consented_by,
           consented_at = CASE WHEN EXCLUDED.consented THEN now() ELSE NULL END,
           reason = EXCLUDED.reason,
           updated_at = now()`,
        [provider, consented, actor, reason]
      );
      await this.audit.record({
        actorUserId: actor,
        action: consented ? 'ai.provider_cost.consent_granted' : 'ai.provider_cost.consent_revoked',
        entity: 'ai_provider_cost_consent',
        entityId: provider,
        metadata: { provider, consented, costStatus: custom?.cost_status || policy.costStatus, reason },
        ip
      }, tx);
    });
    return { provider, consented };
  }

  async list() {
    await this.refreshProviderRegistry();
    const rows = await this.dataSource.query(
      `SELECT id, display_name AS "displayName", provider_key AS provider,
              default_model AS "defaultModel", secret_hint AS "secretHint",
              status, is_active AS "isActive", last_tested_at AS "lastTestedAt",
              last_test_status AS "lastTestStatus", last_test_error AS "lastTestError",
              last_used_at AS "lastUsedAt", created_at AS "createdAt"
         FROM ai_content_provider_credentials
        WHERE scope = $1 AND deleted_at IS NULL
        ORDER BY provider_key ASC, is_active DESC, created_at DESC`,
      [AI_GATEWAY_CREDENTIAL_SCOPE]
    );
    const active = new Set(rows.filter((row: any) => row.isActive === true).map((row: any) => row.provider));
    const consentRows = rowsOf(await this.dataSource.query(
      'SELECT provider_key, consented, consented_by, consented_at, reason FROM ai_provider_cost_consents'
    ));
    const consents = new Map(consentRows.map((row: any) => [String(row.provider_key), row]));
    const builtIns = this.registry.ids().filter((id) => classifyProvider(id).known).sort().map((provider) => {
      const policy = classifyProvider(provider);
      const consent: any = consents.get(provider);
      const costConsent = !policy.requiresOptIn || consent?.consented === true;
      return {
        provider,
        displayName: provider,
        custom: false,
        kind: policy.kind,
        costStatus: policy.costStatus,
        costLabel: policy.costLabel,
        requiresOptIn: policy.requiresOptIn,
        optInEnabled: costConsent,
        allowed: costConsent,
        consentedAt: consent?.consented_at || null,
        consentReason: consent?.reason || null,
        configured: active.has(provider)
      };
    });
    const customRows = rowsOf(await this.dataSource.query(
      'SELECT provider_key, display_name, cost_status, enabled, models, endpoint_url FROM ai_provider_catalog ORDER BY display_name ASC'
    ));
    const customProviders = customRows.map((item: any) => {
      const consent: any = consents.get(String(item.provider_key));
      const allowed = item.enabled === true && consent?.consented === true && !!this.registry.resolve(String(item.provider_key));
      return {
        provider: String(item.provider_key),
        displayName: String(item.provider_key) === CLOUDFLARE_WORKERS_AI_PROVIDER_ID ? 'Cloudflare Workers AI' : String(item.display_name),
        custom: String(item.provider_key) !== CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
        preset: String(item.provider_key) === CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
        accountId: String(item.provider_key) === CLOUDFLARE_WORKERS_AI_PROVIDER_ID ? cloudflareAccountIdFromEndpoint(item.endpoint_url) || null : null,
        kind: 'external',
        costStatus: item.cost_status,
        costLabel: item.cost_status === 'paid' ? 'هزینه‌دار' : 'هزینه نامشخص / مشروط',
        requiresOptIn: true,
        optInEnabled: consent?.consented === true,
        allowed,
        enabled: item.enabled === true,
        endpointHost: (() => { try { return new URL(String(item.endpoint_url)).hostname; } catch { return ''; } })(),
        models: Array.isArray(item.models) ? item.models : [],
        consentedAt: consent?.consented_at || null,
        consentReason: consent?.reason || null,
        configured: active.has(String(item.provider_key))
      };
    });
    return { providers: [...builtIns, ...customProviders], credentials: rows };
  }


  /**
   * One-step Cloudflare setup. Test the actual default model before persisting
   * anything; a failed credential never replaces a working connection.
   */
  async setupCloudflareWorkersAi(actor: string, body: any, ip = '') {
    const apiKey = String(body?.apiKey || '').trim();
    const suppliedAccountId = clean(body?.accountId, 64).toLowerCase();
    if (!apiKey || apiKey.length > MAX_SECRET_LENGTH) throw errors.validation('توکن Cloudflare معتبر نیست.');

    let accountId = suppliedAccountId;
    if (!accountId) {
      const existing = rowsOf(await this.dataSource.query(
        'SELECT endpoint_url FROM ai_provider_catalog WHERE provider_key = $1 LIMIT 1',
        [CLOUDFLARE_WORKERS_AI_PROVIDER_ID]
      ));
      accountId = cloudflareAccountIdFromEndpoint(existing[0]?.endpoint_url);
    }
    if (!/^[a-f0-9]{32}$/.test(accountId)) {
      throw errors.validation('شناسهٔ حساب Cloudflare را وارد کنید؛ این شناسه فقط بار اول لازم است.');
    }

    let endpoint: string;
    try {
      endpoint = await validateSafeProviderEndpoint(cloudflareWorkersAiEndpoint(accountId));
    } catch {
      throw errors.validation('نشانی رسمی Cloudflare قابل اعتبارسنجی نیست؛ اتصال DNS و HTTPS سرور را بررسی کنید.');
    }

    const adapter = new OpenAiCompatibleProvider(
      CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
      endpoint,
      safeOpenAiCompatibleFetch as OpenAiCompatibleFetch
    );
    const controller = new AbortController();
    const timeoutMs = 20_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    let errorCode: string | null = null;
    try {
      const probe = await adapter.generate({
        model: CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL,
        apiKey,
        system: 'You are a connectivity check for the Xdars AI gateway.',
        prompt: 'Reply with exactly OK.',
        json: false,
        // This is a reasoning-capable model; its adapter disables thinking
        // for this simple connectivity probe and reserves enough output for OK.
        maxTokens: 16,
        timeoutMs,
        settings: {},
        signal: controller.signal
      });
      if (!probe.text.trim()) errorCode = 'AI_INVALID_RESPONSE';
    } catch (error) {
      errorCode = error instanceof AiProviderError ? error.code : controller.signal.aborted ? 'AI_TIMEOUT' : 'AI_UNAVAILABLE';
    } finally {
      clearTimeout(timer);
    }

    if (errorCode) {
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.cloudflare_workers_ai.setup_failed',
        entity: 'ai_provider_catalog',
        entityId: CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
        metadata: {
          provider: CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
          model: CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL,
          success: false,
          errorCode,
          latencyMs: Date.now() - started
        },
        ip
      });
      return {
        success: false,
        provider: CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
        errorCode,
        errorMessage: providerTestErrorMessage(errorCode)
      };
    }

    let encrypted: { ciphertext: string; keyVersion: string };
    try {
      encrypted = encryptCredentialSecret(apiKey);
    } catch {
      throw errors.conflict('کلید رمزنگاری اعتبارنامه‌های هوش مصنوعی روی سرور آماده نیست؛ چیزی ذخیره نشد.');
    }
    const hint = secretHint(apiKey);
    const result = await this.dataSource.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ai_provider_catalog
           (provider_key, display_name, adapter_type, endpoint_url, cost_status, enabled, models, created_by)
         VALUES ($1, 'Cloudflare Workers AI', 'openai_compatible', $2, 'unknown', true, $3::jsonb, $4)
         ON CONFLICT (provider_key) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           adapter_type = EXCLUDED.adapter_type,
           endpoint_url = EXCLUDED.endpoint_url,
           cost_status = 'unknown', enabled = true, models = EXCLUDED.models, updated_at = now()`,
        [CLOUDFLARE_WORKERS_AI_PROVIDER_ID, endpoint, JSON.stringify([CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL]), actor]
      );
      await tx.query(
        `UPDATE ai_content_provider_credentials
            SET is_active = false, updated_at = now()
          WHERE scope = $1 AND provider_key = $2 AND is_active = true AND deleted_at IS NULL`,
        [AI_GATEWAY_CREDENTIAL_SCOPE, CLOUDFLARE_WORKERS_AI_PROVIDER_ID]
      );
      const rows = rowsOf(await tx.query(
        `INSERT INTO ai_content_provider_credentials
           (scope, display_name, provider_key, default_model, encrypted_secret,
            secret_key_version, secret_hint, status, is_active, last_tested_at,
            last_test_status, last_test_error, activated_at, created_by)
         VALUES ($1, 'Cloudflare Workers AI', $2, $3, $4, $5, $6, 'verified', true,
                 now(), 'success', NULL, now(), $7)
         RETURNING id`,
        [AI_GATEWAY_CREDENTIAL_SCOPE, CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
          CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL, encrypted.ciphertext, encrypted.keyVersion, hint, actor]
      ));
      const credentialId = String(rows?.[0]?.id || '');
      if (!credentialId) throw errors.conflict('آزمایش موفق بود اما ذخیرهٔ کلید انجام نشد؛ دوباره تلاش کنید.');

      await tx.query(
        `INSERT INTO ai_provider_cost_consents
           (provider_key, consented, consented_by, consented_at, reason, updated_at)
         VALUES ($1, true, $2, now(), $3, now())
         ON CONFLICT (provider_key) DO UPDATE SET
           consented = true, consented_by = EXCLUDED.consented_by,
           consented_at = now(), reason = EXCLUDED.reason, updated_at = now()`,
        [CLOUDFLARE_WORKERS_AI_PROVIDER_ID, actor,
          'تأیید شرایط سهمیه و صورتحساب هنگام راه‌اندازی یکپارچه Cloudflare Workers AI']
      );
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.cloudflare_workers_ai.setup_completed',
        entity: 'ai_provider_credential',
        entityId: credentialId,
        metadata: {
          provider: CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
          model: CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL,
          accountId,
          secretHint: hint,
          success: true,
          latencyMs: Date.now() - started,
          costStatus: 'unknown',
          consented: true
        },
        ip
      }, tx);
      return { credentialId };
    });

    this.registry.register(new OpenAiCompatibleProvider(
      CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
      endpoint,
      safeOpenAiCompatibleFetch as OpenAiCompatibleFetch
    ));
    this.customProviderEndpoints.set(CLOUDFLARE_WORKERS_AI_PROVIDER_ID, endpoint);
    return {
      success: true,
      provider: CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
      displayName: 'Cloudflare Workers AI',
      accountId,
      model: CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL,
      credentialId: result.credentialId,
      secretHint: hint,
      isActive: true,
      latencyMs: Date.now() - started
    };
  }

  async createCustomProvider(actor: string, body: any, ip = '') {
    const provider = clean(body?.provider, 60).toLowerCase();
    const displayName = clean(body?.displayName, 120);
    const rawEndpoint = clean(body?.endpointUrl, 500);
    const reason = clean(body?.reason, 500) || 'ثبت سرویس‌دهنده از مرکز هوش مصنوعی';
    if (provider === CLOUDFLARE_WORKERS_AI_PROVIDER_ID) {
      throw errors.validation('برای Cloudflare از راه‌اندازی سریع استفاده کنید؛ مدل و نشانی API خودکار تنظیم می‌شوند.');
    }
    const costStatus = body?.costStatus === 'paid' ? 'paid' : 'unknown';
    const rawModels = Array.isArray(body?.models)
      ? body.models
      : String(body?.models || '').split(/\r?\n/);
    const models = [...new Set(rawModels.map((value: unknown) => clean(value, 120)).filter((value: string) => isValidAiModelIdentifier(value)))].slice(0, 100);
    if (!/^[a-z0-9][a-z0-9_-]{1,59}$/.test(provider) || classifyProvider(provider).known) {
      throw errors.validation('شناسهٔ ارائه‌دهنده نامعتبر است یا قبلاً ثبت شده است.');
    }
    if (!displayName || !models.length || rawModels.length > 100) {
      throw errors.validation('نام نمایشی و دست‌کم یک شناسهٔ مدل معتبر لازم است؛ حداکثر ۱۰۰ مدل مجاز است.');
    }
    let endpoint: string;
    try {
      endpoint = await validateSafeProviderEndpoint(rawEndpoint);
    } catch {
      throw errors.validation('نشانی باید HTTPS عمومی، بدون پورت غیرمعمول و خارج از شبکه‌های داخلی باشد.');
    }
    const existingRows = rowsOf(await this.dataSource.query(
      'SELECT provider_key FROM ai_provider_catalog WHERE provider_key = $1 LIMIT 1',
      [provider]
    ));
    if (this.registry.resolve(provider) && !existingRows.length) {
      throw errors.conflict('این شناسه متعلق به یک آداپتور داخلی است.');
    }
    await this.dataSource.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ai_provider_catalog
           (provider_key, display_name, adapter_type, endpoint_url, cost_status, enabled, models, created_by)
         VALUES ($1, $2, 'openai_compatible', $3, $4, true, $5::jsonb, $6)
         ON CONFLICT (provider_key) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           endpoint_url = EXCLUDED.endpoint_url,
           cost_status = EXCLUDED.cost_status,
           enabled = true,
           models = EXCLUDED.models,
           updated_at = now()`,
        [provider, displayName, endpoint, costStatus, JSON.stringify(models), actor]
      );
      if (existingRows.length) {
        await tx.query(
          `UPDATE ai_provider_cost_consents
              SET consented = false, consented_by = NULL, consented_at = NULL, reason = $2, updated_at = now()
            WHERE provider_key = $1`,
          [provider, 'پیکربندی ارائه‌دهنده تغییر کرد؛ تأیید هزینه باید دوباره انجام شود.']
        );
        await tx.query(
          `UPDATE ai_content_provider_credentials
              SET is_active = false, status = 'unverified', last_test_status = 'failed',
                  last_test_error = 'PROVIDER_CONFIG_CHANGED', updated_at = now()
            WHERE scope = $1 AND provider_key = $2 AND deleted_at IS NULL`,
          [AI_GATEWAY_CREDENTIAL_SCOPE, provider]
        );
      }
      await this.audit.record({
        actorUserId: actor,
        action: existingRows.length ? 'ai.provider_catalog.updated' : 'ai.provider_catalog.created',
        entity: 'ai_provider_catalog',
        entityId: provider,
        metadata: { provider, displayName, adapterType: 'openai_compatible', endpointHost: new URL(endpoint).hostname, costStatus, models, reason },
        ip
      }, tx);
    });
    this.registry.register(new OpenAiCompatibleProvider(provider, endpoint, safeOpenAiCompatibleFetch as OpenAiCompatibleFetch));
    this.customProviderEndpoints.set(provider, endpoint);
    return { provider, displayName, endpointHost: new URL(endpoint).hostname, costStatus, models, enabled: true };
  }

  async create(actor: string, body: any, ip = '') {
    const { provider, policy } = await this.assertProvider(body?.provider);
    const displayName = clean(body?.displayName || body?.name, 120);
    const model = clean(body?.defaultModel || body?.model, 120);
    const apiKey = String(body?.apiKey || '').trim();
    const reason = clean(body?.reason, 500) || 'ثبت کلید از مرکز هوش مصنوعی';
    if (!displayName) throw errors.validation('نام نمایشی کلید الزامی است.');
    if (!isValidAiModelIdentifier(model)) throw errors.validation('شناسهٔ مدل معتبر نیست.');
    if (Array.isArray((policy as any).models) && !(policy as any).models.includes(model)) {
      throw errors.validation('مدل انتخاب‌شده در فهرست مدل‌های ثبت‌شدهٔ این سرویس‌دهنده نیست.');
    }
    if (!apiKey || apiKey.length > MAX_SECRET_LENGTH) throw errors.validation('کلید API معتبر نیست.');
    // Storing a key does not enable it. Activation is a separate, audited action.
    if (!policy.known) throw errors.forbidden();
    let encrypted: { ciphertext: string; keyVersion: string };
    try {
      encrypted = encryptCredentialSecret(apiKey);
    } catch {
      throw errors.conflict('کلید رمزنگاری اعتبارنامه‌های هوش مصنوعی روی سرور آماده نیست.');
    }
    return this.dataSource.transaction(async (tx) => {
      const rows = rowsOf(await tx.query(
        `INSERT INTO ai_content_provider_credentials
           (scope, display_name, provider_key, default_model, encrypted_secret,
            secret_key_version, secret_hint, status, is_active, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'unverified', false, $8)
         RETURNING id`,
        [AI_GATEWAY_CREDENTIAL_SCOPE, displayName, provider, model, encrypted.ciphertext, encrypted.keyVersion, secretHint(apiKey), actor]
      ));
      const id = String(rows?.[0]?.id || '');
      if (!id) throw errors.conflict('ذخیرهٔ کلید ارائه‌دهنده انجام نشد.');
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.provider_credential.created',
        entity: 'ai_provider_credential',
        entityId: id,
        metadata: { scope: AI_GATEWAY_CREDENTIAL_SCOPE, provider, displayName, secretHint: secretHint(apiKey), reason },
        ip
      }, tx);
      return { id, provider, displayName, defaultModel: model, secretHint: secretHint(apiKey), status: 'unverified', isActive: false };
    });
  }

  async test(actor: string, credentialId: string, ip = '', reasonValue: unknown = '') {
    const reason = clean(reasonValue, 500) || 'آزمایش اتصال از مرکز هوش مصنوعی';
    const rows = rowsOf(await this.dataSource.query(
      `SELECT * FROM ai_content_provider_credentials
        WHERE id = $1 AND scope = $2 AND deleted_at IS NULL LIMIT 1`,
      [credentialId, AI_GATEWAY_CREDENTIAL_SCOPE]
    ));
    const row = rows[0];
    if (!row) throw errors.notFound('کلید ارائه‌دهنده پیدا نشد.');
    const provider = String(row.provider_key);
    const model = String(row.default_model || '');
    await this.assertProviderAllowed(provider);
    const adapter = this.registry.resolve(provider);
    if (!adapter || !model) throw errors.validation('ارائه‌دهنده یا مدل ذخیره‌شده معتبر نیست.');
    let apiKey: string;
    try {
      apiKey = decryptCredentialSecret(row.encrypted_secret);
    } catch {
      this.logger.error(`AI credential decryption failed provider=${provider}`);
      throw errors.conflict('کلید ذخیره‌شده قابل رمزگشایی نیست؛ تنظیم کلید رمزنگاری سرور را بررسی کنید.');
    }

    const controller = new AbortController();
    const timeoutMs = 20_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    let errorCode: string | null = null;
    try {
      await adapter.generate({
        model,
        apiKey,
        system: 'You are a connectivity check for the Xdars AI gateway.',
        prompt: 'Reply with OK.',
        json: false,
        maxTokens: 8,
        timeoutMs,
        settings: {},
        signal: controller.signal
      });
    } catch (error) {
      errorCode = error instanceof AiProviderError ? error.code : controller.signal.aborted ? 'AI_TIMEOUT' : 'AI_UNAVAILABLE';
    } finally {
      clearTimeout(timer);
    }
    const ok = errorCode === null;
    await this.dataSource.transaction(async (tx) => {
      const updated = rowsOf(await tx.query(
        `UPDATE ai_content_provider_credentials
            SET status = $3, last_tested_at = now(), last_test_status = $4,
                last_test_error = $5, updated_at = now()
          WHERE id = $1 AND scope = $2 AND deleted_at IS NULL
          RETURNING id`,
        [credentialId, AI_GATEWAY_CREDENTIAL_SCOPE, ok ? 'verified' : 'needs_review', ok ? 'success' : 'failed', errorCode]
      ));
      if (!updated.length) throw errors.notFound('کلید ارائه‌دهنده پیدا نشد.');
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.provider_credential.tested',
        entity: 'ai_provider_credential',
        entityId: credentialId,
        metadata: { provider, model, success: ok, errorCode, latencyMs: Date.now() - started, reason },
        ip
      }, tx);
    });
    return { id: credentialId, provider, model, success: ok, errorCode, latencyMs: Date.now() - started };
  }

  async activate(actor: string, credentialId: string, ip = '', reasonValue: unknown = '') {
    const reason = clean(reasonValue, 500) || 'فعال‌سازی کلید پس از آزمایش موفق از مرکز هوش مصنوعی';
    return this.dataSource.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [0x41494757]);
      const rows = rowsOf(await tx.query(
        `SELECT id, provider_key, status, last_test_status
           FROM ai_content_provider_credentials
          WHERE id = $1 AND scope = $2 AND deleted_at IS NULL
          FOR UPDATE`,
        [credentialId, AI_GATEWAY_CREDENTIAL_SCOPE]
      ));
      const row = rows[0];
      if (!row) throw errors.notFound('کلید ارائه‌دهنده پیدا نشد.');
      const provider = String(row.provider_key);
      await this.assertProviderAllowed(provider);
      if (row.status !== 'verified' || row.last_test_status !== 'success') {
        throw errors.conflict('پیش از فعال‌سازی، اتصال این کلید را با موفقیت آزمایش کنید.');
      }
      await tx.query(
        `UPDATE ai_content_provider_credentials
            SET is_active = false, updated_at = now()
          WHERE scope = $1 AND provider_key = $2 AND deleted_at IS NULL`,
        [AI_GATEWAY_CREDENTIAL_SCOPE, provider]
      );
      const activated = rowsOf(await tx.query(
        `UPDATE ai_content_provider_credentials
            SET is_active = true, status = 'verified', activated_at = now(), updated_at = now()
          WHERE id = $1 AND scope = $2 AND deleted_at IS NULL
          RETURNING id`,
        [credentialId, AI_GATEWAY_CREDENTIAL_SCOPE]
      ));
      if (!activated.length) throw errors.notFound('کلید ارائه‌دهنده پیدا نشد.');
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.provider_credential.activated',
        entity: 'ai_provider_credential',
        entityId: credentialId,
        metadata: { scope: AI_GATEWAY_CREDENTIAL_SCOPE, provider, reason },
        ip
      }, tx);
      return { id: credentialId, provider, isActive: true };
    });
  }

  async remove(actor: string, credentialId: string, ip = '', reasonValue: unknown = '') {
    const reason = clean(reasonValue, 500) || 'حذف کلید از مرکز هوش مصنوعی';
    return this.dataSource.transaction(async (tx) => {
      const rows = rowsOf(await tx.query(
        `SELECT provider_key, is_active FROM ai_content_provider_credentials
          WHERE id = $1 AND scope = $2 AND deleted_at IS NULL
          FOR UPDATE`,
        [credentialId, AI_GATEWAY_CREDENTIAL_SCOPE]
      ));
      const row = rows[0];
      if (!row) throw errors.notFound('کلید ارائه‌دهنده پیدا نشد.');
      if (row.is_active === true) throw errors.conflict('ابتدا یک کلید جایگزین را فعال کنید؛ سپس این کلید را حذف کنید.');
      const updated = rowsOf(await tx.query(
        `UPDATE ai_content_provider_credentials
            SET deleted_at = now(), status = 'deleted', updated_at = now()
          WHERE id = $1 AND scope = $2 AND deleted_at IS NULL
          RETURNING id`,
        [credentialId, AI_GATEWAY_CREDENTIAL_SCOPE]
      ));
      if (!updated.length) throw errors.notFound('کلید ارائه‌دهنده پیدا نشد.');
      await this.audit.record({
        actorUserId: actor,
        action: 'ai.provider_credential.deleted',
        entity: 'ai_provider_credential',
        entityId: credentialId,
        metadata: { scope: AI_GATEWAY_CREDENTIAL_SCOPE, provider: String(row.provider_key), reason },
        ip
      }, tx);
      return { id: credentialId, deleted: true };
    });
  }

  async active(providerValue: string): Promise<ActiveAiCredential | null> {
    const provider = clean(providerValue, 60).toLowerCase();
    const rows = rowsOf(await this.dataSource.query(
      `SELECT id, provider_key, default_model, encrypted_secret, status
         FROM ai_content_provider_credentials
        WHERE scope = $1 AND provider_key = $2 AND is_active = true AND deleted_at IS NULL
        ORDER BY activated_at DESC NULLS LAST, updated_at DESC LIMIT 1`,
      [AI_GATEWAY_CREDENTIAL_SCOPE, provider]
    ));
    const row = rows[0];
    if (!row) return null;
    // An explicitly active database credential takes precedence over legacy
    // environment credentials. If it is not usable, fail closed instead of
    // silently switching to a different secret for the same provider.
    if (row.status !== 'verified') {
      throw errors.conflict('کلید فعال این ارائه‌دهنده تأییدشده نیست؛ اتصال آن را دوباره آزمایش کنید.');
    }
    try {
      const apiKey = decryptCredentialSecret(row.encrypted_secret);
      return { id: String(row.id), provider, model: String(row.default_model || ''), apiKey };
    } catch {
      this.logger.error(`AI credential decryption failed provider=${provider}`);
      throw errors.conflict('کلید فعال این ارائه‌دهنده قابل رمزگشایی نیست؛ تنظیم کلید رمزنگاری سرور را بررسی کنید.');
    }
  }
}
