import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { getAiConfig } from '../ai/ai.config';
import { AiProviderError } from '../ai/providers/ai-provider';
import { AiProviderRegistry } from '../ai/providers/registry';
import { cleanText, studioErrors } from './content-studio.constants';
import { classifyProvider, ProviderClassification } from './content-studio-provider-policy';
import { decryptCredentialSecret } from './content-studio-credential-crypto';
import { credentialStatusForErrorCode, CREDENTIAL_SCOPE } from './content-studio-credentials.service';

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

/**
 * Immutable provider + credential snapshot pinned for one generation run.
 * Once resolved at claim time, a mid-flight activation or key replacement can
 * never switch the in-flight run to another credential or secret.
 */
export interface PinnedCredential {
  readonly credentialId: string | null;
  readonly credentialName: string | null;
  readonly provider: string;
  readonly model: string;
  readonly apiKey: string;
  readonly source: 'credential' | 'env';
  readonly providerKind: string;
  readonly isPaid: boolean;
  readonly costStatus: string;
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
  /** Server-side classification, never trusted from the request body. */
  providerKind: string;
  known: boolean;
  allowed: boolean;
  paidAllowed: boolean;
  costStatus: string;
  costLabel: string;
  requiresOptIn: boolean;
  optInEnabled: boolean;
}

/**
 * Provider-agnostic gateway for the Content Studio.
 *
 * It shares the adapter registry (Gemini first, others plug in later) but has
 * its own enable switch and quota ledger, completely separate from the teacher
 * AI gateway. The active credential is read from the encrypted credential
 * store; when no credential is active it falls back to the legacy server
 * environment (`AI_PROVIDER` / `AI_API_KEY`) so existing deployments keep
 * working. The API key is only handed to the adapter — it never reaches a
 * response, an audit row or a log line.
 *
 * Provider classification (paid/free, internal/external) is always derived on
 * the server from the trusted provider catalog plus `AI_CONTENT_ALLOW_PAID_PROVIDER`;
 * a client-supplied `isPaid` or a database row can never change it.
 */
@Injectable()
export class ContentStudioGatewayService {
  private readonly logger = new Logger('ContentStudioGateway');

  constructor(
    private readonly registry: AiProviderRegistry,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  private envProviderId(): string {
    return getAiConfig().provider || 'gemini';
  }

  /** Authoritative classification for a provider id (unknown is denied). */
  policyFor(providerId: string): ProviderClassification {
    return classifyProvider(providerId);
  }

  private async activeCredentialRow(provider?: string, tx?: any): Promise<any | null> {
    const runner = tx || this.dataSource;
    const providerFilter = provider ? 'AND provider_key = $2' : '';
    const params = provider ? [CREDENTIAL_SCOPE, cleanText(provider, 60).toLowerCase()] : [CREDENTIAL_SCOPE];
    const rows: any[] = await runner.query(
      `SELECT * FROM ai_content_provider_credentials
        WHERE scope = $1 AND is_active = true AND deleted_at IS NULL
          ${providerFilter}
        ORDER BY activated_at DESC NULLS LAST, updated_at DESC LIMIT 1`,
      params
    );
    return rows.length ? rows[0] : null;
  }

  /**
   * An explicit AI_PROVIDER remains the global default for backwards
   * compatibility. When it is unset, the most recently activated provider is
   * the default; credentials for all other providers remain active and ready.
   */
  private async activeIdentity(tx?: any): Promise<{ credential: any | null; provider: string }> {
    const configuredProvider = getAiConfig().provider;
    if (configuredProvider) {
      const credential = await this.activeCredentialRow(configuredProvider, tx);
      return { credential, provider: configuredProvider };
    }
    const credential = await this.activeCredentialRow(undefined, tx);
    const provider = credential
      ? cleanText(credential.provider_key, 60).toLowerCase()
      : this.envProviderId();
    return { credential, provider };
  }

  private async providerRow(provider: string, tx?: any): Promise<any | null> {
    const runner = tx || this.dataSource;
    const rows: any[] = await runner.query(
      `SELECT provider, model, enabled, is_paid, notes, updated_at FROM ai_content_providers WHERE provider = $1`,
      [provider]
    );
    return rows.length ? rows[0] : null;
  }

  private isEnabled(provider: string, row: any | null): boolean {
    const policy = this.policyFor(provider);
    if (!policy.allowed) return false;
    if (row) return row.enabled === true;
    // Gemini retains its historical default; other production providers are
    // enabled only after an administrator creates/enables their provider row.
    if (provider === 'gemini') return true;
    return process.env.NODE_ENV === 'test' && (provider === 'mock' || provider === 'studio-test');
  }

  private deniedReason(policy: ProviderClassification): string {
    if (!policy.known) return 'unknown_provider';
    if (policy.costStatus === 'paid') return 'paid_not_allowed';
    if (policy.costStatus === 'unknown') return 'cost_not_confirmed';
    return 'unknown_provider';
  }

  private assertPolicyAllows(provider: string): ProviderClassification {
    const policy = this.policyFor(provider);
    if (!policy.allowed) {
      throw studioErrors.providerNotAllowed(provider, this.deniedReason(policy));
    }
    return policy;
  }

  /**
   * Resolves the provider/model/apiKey to use for one run and pins them.
   *
   * The selected provider's active credential wins; if it has none, the legacy
   * environment key is considered. A credential that cannot be decrypted fails closed (it
   * never silently falls back to another key or the environment). Passing the
   * claim transaction pins the credential at claim time.
   */
  async resolveForRun(tx?: any): Promise<PinnedCredential> {
    const config = getAiConfig();
    const identity = await this.activeIdentity(tx);
    const credential = identity.credential;
    let providerId: string;
    let apiKey: string;
    let credentialId: string | null = null;
    let credentialName: string | null = null;
    let source: 'credential' | 'env' = 'env';

    if (credential) {
      providerId = cleanText(credential.provider_key, 60).toLowerCase();
      credentialId = String(credential.id);
      credentialName = String(credential.display_name || '');
      source = 'credential';
      try {
        apiKey = decryptCredentialSecret(String(credential.encrypted_secret || ''));
      } catch {
        throw studioErrors.credentialUnavailable();
      }
    } else {
      providerId = identity.provider;
      apiKey = config.provider === providerId ? config.apiKey : '';
    }

    const adapter = this.registry.resolve(providerId);
    if (!adapter) throw studioErrors.notConfigured();
    const policy = this.assertPolicyAllows(providerId);
    const row = await this.providerRow(providerId, tx);
    const model = cleanText((row && row.model) || (config.provider === providerId ? config.model : ''), 120);
    if (!model || (adapter.requiresApiKey && !apiKey)) throw studioErrors.notConfigured();
    if (!this.isEnabled(providerId, row)) throw studioErrors.providerDisabled();

    return Object.freeze({
      credentialId,
      credentialName,
      provider: providerId,
      model,
      apiKey,
      source,
      providerKind: policy.kind,
      isPaid: policy.isPaid,
      costStatus: policy.costStatus
    });
  }

  async describe(): Promise<{
    provider: string;
    model: string;
    configured: boolean;
    enabled: boolean;
    available: boolean;
    providerKind: string;
    known: boolean;
    isPaid: boolean;
    paidAllowed: boolean;
    allowed: boolean;
    costStatus: string;
    costLabel: string;
    requiresOptIn: boolean;
    optInEnabled: boolean;
    credentialId: string | null;
    credentialName: string | null;
    credentialHint: string | null;
    credentialSource: 'credential' | 'env';
  }> {
    const config = getAiConfig();
    const { credential, provider: providerId } = await this.activeIdentity();
    const adapter = this.registry.resolve(providerId);
    const row = await this.providerRow(providerId);
    const policy = this.policyFor(providerId);
    const model = cleanText((row && row.model) || (config.provider === providerId ? config.model : ''), 120);
    let apiKey = config.provider === providerId ? config.apiKey : '';
    let credentialReadable = true;
    if (credential) {
      try {
        apiKey = decryptCredentialSecret(String(credential.encrypted_secret || ''));
      } catch {
        apiKey = '';
        credentialReadable = false;
      }
    }
    const configured =
      !!adapter &&
      !!model &&
      (!adapter.requiresApiKey || (credential ? credentialReadable && !!apiKey : !!apiKey));
    return {
      provider: providerId,
      model,
      configured,
      enabled: this.isEnabled(providerId, row),
      available: !!adapter,
      providerKind: policy.kind,
      known: policy.known,
      isPaid: policy.isPaid,
      paidAllowed: policy.paidAllowed,
      allowed: policy.allowed,
      costStatus: policy.costStatus,
      costLabel: policy.costLabel,
      requiresOptIn: policy.requiresOptIn,
      optInEnabled: policy.optInEnabled,
      credentialId: credential ? String(credential.id) : null,
      credentialName: credential ? String(credential.display_name || '') : null,
      credentialHint: credential ? String(credential.secret_hint || '') : null,
      credentialSource: credential ? 'credential' : 'env'
    };
  }

  async providers(): Promise<ProviderView[]> {
    const config = getAiConfig();
    const { provider: activeId } = await this.activeIdentity();
    const credentialRows: any[] = await this.dataSource.query(
      `SELECT * FROM ai_content_provider_credentials
        WHERE scope = $1 AND is_active = true AND deleted_at IS NULL`,
      [CREDENTIAL_SCOPE]
    );
    const activeCredentials = new Map<string, { readable: boolean }>();
    for (const credential of credentialRows) {
      let readable = false;
      try {
        decryptCredentialSecret(String(credential.encrypted_secret || ''));
        readable = true;
      } catch {
        readable = false;
      }
      activeCredentials.set(String(credential.provider_key).toLowerCase(), { readable });
    }

    const rows: any[] = await this.dataSource.query(
      `SELECT provider, model, enabled, is_paid, notes, updated_at FROM ai_content_providers ORDER BY provider`
    );
    const byId = new Map<string, any>(rows.map((row) => [row.provider, row]));
    const ids = new Set<string>([...this.registry.ids(), ...rows.map((row) => String(row.provider))]);
    const out: ProviderView[] = [];
    for (const id of Array.from(ids).sort()) {
      const adapter = this.registry.resolve(id);
      const row = byId.get(id);
      const policy = this.policyFor(id);
      const model = cleanText((row && row.model) || (id === config.provider ? config.model : ''), 120);
      const requiresApiKey = adapter ? adapter.requiresApiKey : true;
      const activeCredential = activeCredentials.get(id);
      const apiKeyAvailable = activeCredential
        ? activeCredential.readable
        : config.provider === id && !!config.apiKey;
      const configured = !!adapter && !!model && (!requiresApiKey || apiKeyAvailable);
      out.push({
        provider: id,
        model,
        enabled: this.isEnabled(id, row),
        // Classification comes from the server catalog, never the stored flag.
        isPaid: policy.isPaid,
        notes: row ? String(row.notes || '') : '',
        available: !!adapter,
        configured,
        active: id === activeId,
        requiresApiKey,
        updatedAt: row && row.updated_at ? new Date(row.updated_at).toISOString() : null,
        providerKind: policy.kind,
        known: policy.known,
        allowed: policy.allowed,
        paidAllowed: policy.paidAllowed,
        costStatus: policy.costStatus,
        costLabel: policy.costLabel,
        requiresOptIn: policy.requiresOptIn,
        optInEnabled: policy.optInEnabled
      });
    }
    return out;
  }

  async updateProvider(actor: string, providerId: string, input: Record<string, unknown>, ip = ''): Promise<ProviderView[]> {
    const provider = cleanText(providerId, 60);
    if (!provider || !/^[a-z0-9_-]{2,60}$/i.test(provider)) throw errors.validation('شناسهٔ ارائه‌دهنده معتبر نیست.');
    const policy = this.policyFor(provider);
    if (!policy.known) throw studioErrors.providerNotAllowed(provider, 'unknown_provider');
    const current = await this.providerRow(provider);
    // The request body can never reclassify a provider as free or paid.
    const isPaid = policy.isPaid;
    const explicitEnabled = input.enabled === undefined ? null : input.enabled === true;
    if (explicitEnabled === true && !policy.paidAllowed) {
      throw studioErrors.providerNotAllowed(provider, this.deniedReason(policy));
    }
    const requestedEnabled = explicitEnabled === null ? current?.enabled === true : explicitEnabled;
    // A paid provider left enabled in the row is forced off when the server
    // opt-in is gone; the database flag can never override server policy.
    const enabled = requestedEnabled && policy.allowed;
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
      metadata: { provider, model, enabled, isPaid, providerKind: policy.kind },
      ip
    });
    return this.providers();
  }

  private async recordCredentialSuccess(credentialId: string | null): Promise<void> {
    if (!credentialId) return;
    try {
      await this.dataSource.query(
        `UPDATE ai_content_provider_credentials
            SET last_used_at = now(), status = 'ready', quota_status = 'unknown',
                last_error_code = NULL, updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL`,
        [credentialId]
      );
    } catch {
      this.logger.warn('credential outcome update failed: success');
    }
  }

  private async recordCredentialFailure(credentialId: string | null, code: string): Promise<void> {
    if (!credentialId) return;
    const outcome = credentialStatusForErrorCode(code);
    const params: any[] = [credentialId, code];
    let sql = `UPDATE ai_content_provider_credentials
                  SET last_error_code = $2, updated_at = now()`;
    if (outcome.status) {
      params.push(outcome.status);
      sql += `, status = $${params.length}`;
    }
    if (outcome.quotaStatus) {
      params.push(outcome.quotaStatus);
      sql += `, quota_status = $${params.length}`;
    }
    sql += ` WHERE id = $1 AND deleted_at IS NULL`;
    try {
      await this.dataSource.query(sql, params);
    } catch {
      this.logger.warn(`credential outcome update failed: ${code}`);
    }
  }

  async generate(input: StudioGenerationInput, pinned?: PinnedCredential): Promise<StudioGenerationResult> {
    const config = getAiConfig();
    const active = pinned || (await this.resolveForRun());
    const providerId = active.provider;
    const adapter = this.registry.resolve(providerId);
    if (!adapter) throw studioErrors.notConfigured();
    this.assertPolicyAllows(providerId);
    const row = await this.providerRow(providerId);
    const model = cleanText(active.model || (row && row.model) || config.model, 120);
    const apiKey = active.apiKey;
    if (!model || (adapter.requiresApiKey && !apiKey)) throw studioErrors.notConfigured();
    if (!this.isEnabled(providerId, row)) throw studioErrors.providerDisabled();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const startedAt = Date.now();
    try {
      const response = await adapter.generate({
        model,
        apiKey,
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
      await this.recordCredentialSuccess(active.credentialId);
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
      await this.recordCredentialFailure(active.credentialId, code);
      throw studioErrors.providerFailed(code);
    } finally {
      clearTimeout(timer);
    }
  }
}
