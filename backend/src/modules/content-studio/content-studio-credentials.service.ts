import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { getAiConfig } from '../ai/ai.config';
import { AiProvider, AiProviderError } from '../ai/providers/ai-provider';
import { AiProviderRegistry } from '../ai/providers/registry';
import {
  cleanText,
  studioError,
  studioErrors
} from './content-studio.constants';
import { classifyProvider, ProviderClassification } from './content-studio-provider-policy';
import {
  credentialKeyStatus,
  decryptCredentialSecret,
  encryptCredentialSecret,
  secretHint
} from './content-studio-credential-crypto';

export const CREDENTIAL_SCOPE = 'content_studio';
export const CREDENTIAL_AUDIT_ENTITY = 'ai_content_provider_credential';
const ACTIVATION_ADVISORY_LOCK = 0x43535443;
const DEFAULT_TEST_RATE_PER_MINUTE = 10;
const MAX_SECRET_LENGTH = 4096;

export interface CredentialMeta {
  ip?: string;
}

/** Status/quota transitions caused by a provider error code. */
export function credentialStatusForErrorCode(code: string): {
  status: string | null;
  quotaStatus: string | null;
} {
  if (code === 'AI_PROVIDER_QUOTA_EXHAUSTED') {
    return { status: 'quota_exhausted', quotaStatus: 'exhausted' };
  }
  if (code === 'AI_RATE_LIMITED') {
    return { status: 'rate_limited', quotaStatus: 'rate_limited' };
  }
  if (code === 'AI_INVALID_CREDENTIALS') {
    return { status: 'needs_review', quotaStatus: null };
  }
  // AI_UNAVAILABLE / AI_TIMEOUT / AI_INVALID_RESPONSE: transient. Only the
  // error code is recorded; quota status is never marked exhausted/limited.
  return { status: null, quotaStatus: null };
}

function rowsOf(result: any): any[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0];
  if (result.length && Array.isArray(result[0])) return result[0];
  return result;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(value as any);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function deniedReason(policy: ProviderClassification): string {
  if (!policy.known) return 'unknown_provider';
  if (policy.costStatus === 'paid') return 'paid_not_allowed';
  if (policy.costStatus === 'unknown') return 'cost_not_confirmed';
  return 'unsupported_provider';
}

/**
 * Super-admin management of multiple Content Studio provider API keys.
 *
 * Secrets are encrypted before they touch the database and are never returned
 * by any method — only a masked hint leaves this service. The provider catalog
 * is derived on the server from the adapter registry intersected with the
 * trusted cost policy catalog; a client-supplied URL or unknown provider can
 * never be stored or activated.
 */
@Injectable()
export class ContentStudioCredentialsService {
  private readonly logger = new Logger('ContentStudioCredentials');
  private readonly testRate = new Map<string, { limit: number; hits: number[] }>();
  private legacyKeyWarned = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly registry: AiProviderRegistry
  ) {}

  // ------------------------------------------------------------- catalog

  private supportedProviderIds(): string[] {
    return this.registry
      .ids()
      .filter((id) => classifyProvider(id).known)
      .sort();
  }

  catalog() {
    return this.supportedProviderIds().map((provider) => {
      const policy = classifyProvider(provider);
      const adapter = this.registry.resolve(provider);
      return {
        provider,
        kind: policy.kind,
        isPaid: policy.isPaid,
        costStatus: policy.costStatus,
        costLabel: policy.costLabel,
        requiresOptIn: policy.requiresOptIn,
        optInEnabled: policy.optInEnabled,
        paidAllowed: policy.paidAllowed,
        allowed: policy.allowed,
        requiresApiKey: adapter ? adapter.requiresApiKey : true
      };
    });
  }

  private assertProviderSupported(providerKey: string): {
    provider: string;
    adapter: AiProvider;
    policy: ProviderClassification;
  } {
    const provider = cleanText(providerKey, 60).toLowerCase();
    if (!provider || !/^[a-z0-9_-]{2,60}$/.test(provider)) {
      throw errors.validation('شناسهٔ ارائه‌دهنده معتبر نیست.');
    }
    const adapter = this.registry.resolve(provider);
    const policy = classifyProvider(provider);
    if (!adapter || !policy.known) {
      throw studioErrors.providerNotAllowed(provider, policy.known ? 'unsupported_provider' : 'unknown_provider');
    }
    return { provider, adapter, policy };
  }

  private assertPolicyAllowed(policy: ProviderClassification): void {
    if (!policy.allowed) {
      throw studioErrors.providerNotAllowed(policy.provider, deniedReason(policy));
    }
  }

  private async providerRow(provider: string, tx?: any): Promise<any | null> {
    const runner = tx || this.dataSource;
    const rows: any[] = await runner.query(
      `SELECT provider, model, enabled FROM ai_content_providers WHERE provider = $1`,
      [provider]
    );
    return rows.length ? rows[0] : null;
  }

  private async modelFor(provider: string, tx?: any): Promise<string> {
    const row = await this.providerRow(provider, tx);
    const config = getAiConfig();
    return cleanText((row && row.model) || (config.provider === provider ? config.model : ''), 120);
  }

  // -------------------------------------------------------------- views

  private view(row: any) {
    const policy = classifyProvider(String(row.provider_key || ''));
    return {
      id: row.id,
      scope: row.scope,
      displayName: row.display_name,
      providerKey: row.provider_key,
      secretHint: row.secret_hint || '••••',
      status: row.status || 'unverified',
      isActive: row.is_active === true,
      lastTestedAt: iso(row.last_tested_at),
      lastTestStatus: row.last_test_status || null,
      lastTestError: row.last_test_error || null,
      lastUsedAt: iso(row.last_used_at),
      lastErrorCode: row.last_error_code || null,
      quotaStatus: row.quota_status || 'unknown',
      createdBy: row.created_by || null,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      providerKind: policy.kind,
      providerAllowed: policy.allowed,
      providerCostLabel: policy.costLabel
    };
  }

  private async fetchRow(id: string, runner: any = this.dataSource): Promise<any | null> {
    const rows: any[] = await rowsOf(
      await runner.query(
        `SELECT * FROM ai_content_provider_credentials WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      )
    );
    return rows.length ? rows[0] : null;
  }

  // ------------------------------------------------------------ helpers

  private parseDisplayName(body: any): string {
    const name = cleanText(body?.displayName !== undefined ? body.displayName : body?.name, 120);
    if (!name) throw errors.validation('نام نمایشی API الزامی است.');
    return name;
  }

  private parseApiKey(value: unknown): string {
    const secret = String(value == null ? '' : value).trim();
    if (!secret) throw errors.validation('کلید API الزامی است.');
    if (secret.length > MAX_SECRET_LENGTH) throw errors.validation('کلید API بیش از حد طولانی است.');
    return secret;
  }

  private encryptOrThrow(secret: string): { ciphertext: string; keyVersion: string; hint: string } {
    try {
      const encrypted = encryptCredentialSecret(secret);
      this.warnAboutLegacyKey();
      return { ...encrypted, hint: secretHint(secret) };
    } catch (error) {
      this.logger.warn('credential encryption failed: server key unavailable');
      throw studioErrors.credentialEncryptionUnavailable();
    }
  }

  /**
   * A deployment that never configured a dedicated key still encrypts with the
   * legacy national-code-derived key. That remains readable, but it is recorded
   * once so an operator can move new records onto a dedicated, rotatable key.
   */
  private warnAboutLegacyKey(): void {
    if (this.legacyKeyWarned) return;
    try {
      if (credentialKeyStatus().source === 'legacy-fallback') {
        this.legacyKeyWarned = true;
        this.logger.warn(
          'credentials are encrypted with the legacy national-code-derived key; set AI_CONTENT_CREDENTIAL_ENC_KEY (and AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION) to a dedicated key'
        );
      }
    } catch {
      // The warning is advisory; a malformed previous-key configuration is
      // reported by the key-status tooling and never fails a save that worked.
    }
  }

  private assertTestRateLimit(actor: string): void {
    const raw = Number(process.env.CONTENT_STUDIO_CREDENTIAL_TEST_PER_MINUTE);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_TEST_RATE_PER_MINUTE;
    const now = Date.now();
    const entry = this.testRate.get(actor);
    if (!entry || entry.limit !== limit) {
      this.testRate.set(actor, { limit, hits: [now] });
      return;
    }
    entry.hits = entry.hits.filter((time) => now - time < 60_000);
    if (entry.hits.length >= limit) {
      throw errors.rateLimited('تعداد تست اتصال در دقیقه بیش از حد مجاز است؛ کمی بعد دوباره تلاش کنید.');
    }
    entry.hits.push(now);
  }

  private async runConnectionTest(
    adapter: AiProvider,
    model: string,
    apiKey: string
  ): Promise<{ ok: boolean; errorCode: string | null; latencyMs: number }> {
    const config = getAiConfig();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const startedAt = Date.now();
    try {
      await adapter.generate({
        model,
        apiKey,
        system: 'You are a connectivity check for the Content Studio.',
        prompt: 'Reply with OK.',
        json: false,
        maxTokens: 8,
        timeoutMs: config.timeoutMs,
        settings: config.providerSettings,
        signal: controller.signal
      });
      return { ok: true, errorCode: null, latencyMs: Date.now() - startedAt };
    } catch (error) {
      const code =
        error instanceof AiProviderError
          ? error.code
          : controller.signal.aborted
            ? 'AI_TIMEOUT'
            : 'AI_UNAVAILABLE';
      return { ok: false, errorCode: code, latencyMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
    }
  }

  private async recordAudit(input: any, tx?: any): Promise<void> {
    if (tx && typeof tx.getRepository === 'function') {
      await this.audit.record(input, tx);
    } else {
      await this.audit.record(input);
    }
  }

  // --------------------------------------------------------------- list

  async list() {
    const rows: any[] = await this.dataSource.query(
      `SELECT * FROM ai_content_provider_credentials
        WHERE scope = $1 AND deleted_at IS NULL
        ORDER BY is_active DESC, activated_at DESC NULLS LAST, created_at DESC`,
      [CREDENTIAL_SCOPE]
    );
    const activeRows = rows.filter((row) => row.is_active === true);
    const activeCredentialIdsByProvider: Record<string, string> = {};
    for (const row of activeRows) {
      activeCredentialIdsByProvider[String(row.provider_key)] = String(row.id);
    }
    return {
      items: rows.map((row) => this.view(row)),
      providers: this.catalog(),
      // Keep the legacy field for older clients; new clients use the per-provider map.
      activeCredentialId: activeRows[0]?.id || null,
      activeCredentialIdsByProvider
    };
  }

  // --------------------------------------------------------- create/test

  async create(actor: string, body: any, meta: CredentialMeta = {}) {
    const displayName = this.parseDisplayName(body);
    const providerKey = cleanText(body?.providerKey !== undefined ? body.providerKey : body?.provider, 60).toLowerCase();
    if (!providerKey) throw errors.validation('ارائه‌دهنده الزامی است.');
    const apiKey = this.parseApiKey(body?.apiKey);
    const activate = body?.activate === true || body?.isActive === true;
    const { provider, policy } = this.assertProviderSupported(providerKey);
    if (activate) this.assertPolicyAllowed(policy);
    const encrypted = this.encryptOrThrow(apiKey);

    const row = await this.dataSource.transaction(async (tx) => {
      const inserted: any[] = rowsOf(
        await tx.query(
          `INSERT INTO ai_content_provider_credentials
             (scope, display_name, provider_key, encrypted_secret, secret_key_version, secret_hint,
              status, is_active, quota_status, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'unverified', false, 'unknown', $7, now(), now())
           RETURNING *`,
          [
            CREDENTIAL_SCOPE,
            displayName,
            provider,
            encrypted.ciphertext,
            encrypted.keyVersion,
            encrypted.hint,
            actor
          ]
        )
      );
      const created = inserted[0];
      await this.recordAudit(
        {
          actorUserId: actor,
          action: 'content_studio.credential.created',
          entity: CREDENTIAL_AUDIT_ENTITY,
          entityId: String(created.id),
          metadata: {
            displayName,
            providerKey: provider,
            isActive: false,
            activateRequested: activate
          },
          ip: meta.ip
        },
        tx
      );
      if (activate) {
        return this.activateInTx(tx, actor, String(created.id), meta.ip);
      }
      return created;
    });

    return this.view(row);
  }

  async testDraft(actor: string, body: any, meta: CredentialMeta = {}) {
    this.assertTestRateLimit(actor);
    const providerKey = cleanText(body?.providerKey !== undefined ? body.providerKey : body?.provider, 60).toLowerCase();
    if (!providerKey) throw errors.validation('ارائه‌دهنده الزامی است.');
    const apiKey = this.parseApiKey(body?.apiKey);
    const { provider, adapter, policy } = this.assertProviderSupported(providerKey);
    this.assertPolicyAllowed(policy);
    const model = await this.modelFor(provider);
    if (!model || (adapter.requiresApiKey && !apiKey)) throw studioErrors.notConfigured();
    const result = await this.runConnectionTest(adapter, model, apiKey);
    await this.recordAudit({
      actorUserId: actor,
      action: 'content_studio.credential.tested',
      entity: CREDENTIAL_AUDIT_ENTITY,
      entityId: '',
      metadata: {
        mode: 'draft',
        providerKey: provider,
        success: result.ok,
        errorCode: result.errorCode,
        latencyMs: result.latencyMs
      },
      ip: meta.ip
    });
    return {
      ok: result.ok,
      success: result.ok,
      providerKey: provider,
      status: result.ok ? 'success' : 'failed',
      errorCode: result.errorCode,
      latencyMs: result.latencyMs
    };
  }

  async testStored(actor: string, id: string, meta: CredentialMeta = {}) {
    if (!isUuid(id)) throw errors.notFound('API مورد نظر پیدا نشد.');
    this.assertTestRateLimit(actor);
    const row = await this.fetchRow(id);
    if (!row) throw errors.notFound('API مورد نظر پیدا نشد.');
    const { provider, adapter, policy } = this.assertProviderSupported(String(row.provider_key || ''));
    this.assertPolicyAllowed(policy);

    let secret = '';
    let decryptFailed = false;
    try {
      secret = decryptCredentialSecret(row.encrypted_secret);
    } catch {
      decryptFailed = true;
    }

    let result: { ok: boolean; errorCode: string | null; latencyMs: number };
    if (decryptFailed) {
      result = { ok: false, errorCode: 'CREDENTIAL_DECRYPT_FAILED', latencyMs: 0 };
    } else {
      const model = await this.modelFor(provider);
      if (!model || (adapter.requiresApiKey && !secret)) throw studioErrors.notConfigured();
      result = await this.runConnectionTest(adapter, model, secret);
    }

    const updated = await this.applyTestResult(id, result);
    await this.recordAudit({
      actorUserId: actor,
      action: 'content_studio.credential.tested',
      entity: CREDENTIAL_AUDIT_ENTITY,
      entityId: id,
      metadata: {
        mode: 'stored',
        providerKey: provider,
        success: result.ok,
        errorCode: result.errorCode,
        latencyMs: result.latencyMs,
        status: updated ? updated.status : null
      },
      ip: meta.ip
    });

    return {
      ok: result.ok,
      success: result.ok,
      providerKey: provider,
      status: result.ok ? 'success' : 'failed',
      errorCode: result.errorCode,
      latencyMs: result.latencyMs,
      credential: updated ? this.view(updated) : null
    };
  }

  private async applyTestResult(
    id: string,
    result: { ok: boolean; errorCode: string | null; latencyMs: number }
  ): Promise<any | null> {
    if (result.ok) {
      const rows: any[] = rowsOf(
        await this.dataSource.query(
          `UPDATE ai_content_provider_credentials
              SET last_tested_at = now(), last_test_status = 'success', last_test_error = '',
                  last_error_code = NULL, status = 'ready', quota_status = 'unknown', updated_at = now()
            WHERE id = $1 AND deleted_at IS NULL
            RETURNING *`,
          [id]
        )
      );
      return rows.length ? rows[0] : null;
    }
    const code = cleanText(result.errorCode || 'AI_UNAVAILABLE', 60);
    const outcome = credentialStatusForErrorCode(code);
    const params: any[] = [id, code];
    let sql = `UPDATE ai_content_provider_credentials
                  SET last_tested_at = now(), last_test_status = 'failed', last_test_error = $2,
                      last_error_code = $2, updated_at = now()`;
    if (outcome.status) {
      params.push(outcome.status);
      sql += `, status = $${params.length}`;
    }
    if (outcome.quotaStatus) {
      params.push(outcome.quotaStatus);
      sql += `, quota_status = $${params.length}`;
    }
    sql += ` WHERE id = $1 AND deleted_at IS NULL RETURNING *`;
    const rows: any[] = rowsOf(await this.dataSource.query(sql, params));
    return rows.length ? rows[0] : null;
  }

  // -------------------------------------------------------------- update

  async update(actor: string, id: string, body: any, meta: CredentialMeta = {}) {
    if (!isUuid(id)) throw errors.notFound('API مورد نظر پیدا نشد.');
    const hasName = body?.displayName !== undefined || body?.name !== undefined;
    const hasKey = body?.apiKey !== undefined;
    if (!hasName && !hasKey) throw errors.validation('نام نمایشی یا کلید API را برای ویرایش وارد کنید.');
    const nextName = hasName ? this.parseDisplayName(body) : null;
    const nextKey = hasKey ? this.parseApiKey(body?.apiKey) : null;
    const encrypted = nextKey ? this.encryptOrThrow(nextKey) : null;

    const row = await this.dataSource.transaction(async (tx) => {
      const locked: any[] = rowsOf(
        await tx.query(
          `SELECT * FROM ai_content_provider_credentials WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [id]
        )
      );
      if (!locked.length) throw errors.notFound('API مورد نظر پیدا نشد.');
      const current = locked[0];
      let updated = current;
      if (nextName !== null && nextName !== current.display_name) {
        const rows: any[] = rowsOf(
          await tx.query(
            `UPDATE ai_content_provider_credentials
                SET display_name = $2, updated_at = now()
              WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
            [id, nextName]
          )
        );
        updated = rows[0];
        await this.recordAudit(
          {
            actorUserId: actor,
            action: 'content_studio.credential.updated',
            entity: CREDENTIAL_AUDIT_ENTITY,
            entityId: id,
            metadata: {
              displayName: nextName,
              previousDisplayName: current.display_name,
              providerKey: current.provider_key
            },
            ip: meta.ip
          },
          tx
        );
      }
      if (encrypted) {
        const rows: any[] = rowsOf(
          await tx.query(
            `UPDATE ai_content_provider_credentials
                SET encrypted_secret = $2, secret_key_version = $3, secret_hint = $4,
                    status = 'unverified', last_test_status = NULL, last_test_error = '',
                    last_error_code = NULL, quota_status = 'unknown', updated_at = now()
              WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
            [id, encrypted.ciphertext, encrypted.keyVersion, encrypted.hint]
          )
        );
        updated = rows[0];
        await this.recordAudit(
          {
            actorUserId: actor,
            action: 'content_studio.credential.secret_replaced',
            entity: CREDENTIAL_AUDIT_ENTITY,
            entityId: id,
            metadata: {
              displayName: updated.display_name,
              providerKey: updated.provider_key
            },
            ip: meta.ip
          },
          tx
        );
      }
      return updated;
    });

    return this.view(row);
  }

  // ----------------------------------------------------------- activation

  private async activateInTx(tx: any, actor: string, id: string, ip?: string): Promise<any> {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [ACTIVATION_ADVISORY_LOCK]);
    const rows: any[] = rowsOf(
      await tx.query(
        `SELECT * FROM ai_content_provider_credentials WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id]
      )
    );
    if (!rows.length) throw errors.notFound('API مورد نظر پیدا نشد.');
    const row = rows[0];

    try {
      decryptCredentialSecret(row.encrypted_secret);
    } catch {
      throw studioErrors.credentialUnreadable();
    }

    const { provider, policy } = this.assertProviderSupported(String(row.provider_key || ''));
    this.assertPolicyAllowed(policy);

    // Provider row must exist and be enabled; a missing row is created enabled.
    const providerRows: any[] = rowsOf(
      await tx.query(`SELECT provider, enabled FROM ai_content_providers WHERE provider = $1 FOR UPDATE`, [provider])
    );
    if (providerRows.length) {
      if (providerRows[0].enabled !== true) throw studioErrors.providerDisabled();
    } else {
      await tx.query(
        `INSERT INTO ai_content_providers (provider, model, enabled, is_paid, notes, updated_by, updated_at)
         VALUES ($1, '', true, $2, '', $3, now())
         ON CONFLICT (provider) DO UPDATE SET
           enabled = true, is_paid = EXCLUDED.is_paid, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [provider, policy.isPaid, actor]
      );
    }

    const activeRows: any[] = rowsOf(
      await tx.query(
        `SELECT id FROM ai_content_provider_credentials
          WHERE scope = $1 AND provider_key = $2 AND is_active = true AND deleted_at IS NULL
          FOR UPDATE`,
        [row.scope, provider]
      )
    );
    const previousActiveIds = activeRows
      .map((item) => String(item.id))
      .filter((activeId) => activeId !== id);

    await tx.query(
      `UPDATE ai_content_provider_credentials
          SET is_active = false, updated_at = now()
        WHERE scope = $1 AND provider_key = $2 AND is_active = true AND deleted_at IS NULL AND id <> $3`,
      [row.scope, provider, id]
    );
    const updated: any[] = rowsOf(
      await tx.query(
        `UPDATE ai_content_provider_credentials
            SET is_active = true, activated_at = now(), updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
        [id]
      )
    );
    if (!updated.length) throw errors.notFound('API مورد نظر پیدا نشد.');

    await this.recordAudit(
      {
        actorUserId: actor,
        action: 'content_studio.credential.activated',
        entity: CREDENTIAL_AUDIT_ENTITY,
        entityId: id,
        metadata: {
          displayName: row.display_name,
          providerKey: provider,
          previousActiveIds
        },
        ip
      },
      tx
    );
    return updated[0];
  }

  async activate(actor: string, id: string, meta: CredentialMeta = {}) {
    if (!isUuid(id)) throw errors.notFound('API مورد نظر پیدا نشد.');
    const row = await this.dataSource.transaction((tx) => this.activateInTx(tx, actor, id, meta.ip));
    return this.view(row);
  }

  // --------------------------------------------------------------- delete

  async remove(actor: string, id: string, meta: CredentialMeta = {}) {
    if (!isUuid(id)) throw errors.notFound('API مورد نظر پیدا نشد.');
    return this.dataSource.transaction(async (tx) => {
      const rows: any[] = rowsOf(
        await tx.query(
          `SELECT * FROM ai_content_provider_credentials WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [id]
        )
      );
      if (!rows.length) throw errors.notFound('API مورد نظر پیدا نشد.');
      const row = rows[0];
      if (row.is_active === true) {
        throw errors.conflict('کلید فعال این ارائه‌دهنده را نمی‌توان حذف کرد؛ ابتدا کلید جایگزین همین ارائه‌دهنده را فعال کنید.');
      }
      await tx.query(`DELETE FROM ai_content_provider_credentials WHERE id = $1`, [id]);
      await this.recordAudit(
        {
          actorUserId: actor,
          action: 'content_studio.credential.deleted',
          entity: CREDENTIAL_AUDIT_ENTITY,
          entityId: id,
          metadata: {
            displayName: row.display_name,
            providerKey: row.provider_key,
            wasActive: false
          },
          ip: meta.ip
        },
        tx
      );
      return { deleted: true, id };
    });
  }

  // -------------------------------------------------------------- history

  async history(id: string) {
    if (!isUuid(id)) throw errors.notFound('API مورد نظر پیدا نشد.');
    const row = await this.fetchRow(id);
    const events: any[] = await this.dataSource.query(
      `SELECT e.id, e.actor_user_id, e.action, e.entity, e.entity_id, e.metadata, e.created_at,
              u.name AS actor_name, u.email AS actor_email
         FROM audit_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
        WHERE e.entity = $1 AND e.entity_id = $2
        ORDER BY e.created_at DESC
        LIMIT 100`,
      [CREDENTIAL_AUDIT_ENTITY, id]
    );
    if (!row && !events.length) throw errors.notFound('API مورد نظر پیدا نشد.');
    const usage: any[] = await this.dataSource.query(
      `SELECT id, request_id, provider, model, status, question_count, prompt_tokens,
              completion_tokens, total_tokens, estimated_cost, currency, latency_ms,
              error_code, created_at
         FROM ai_content_usage
        WHERE credential_id = $1
        ORDER BY created_at DESC
        LIMIT 100`,
      [id]
    );
    return {
      credential: row ? this.view(row) : null,
      events: events.map((event) => ({
        id: event.id,
        action: event.action,
        actorUserId: event.actor_user_id || null,
        actorName: event.actor_name || '',
        actorEmail: event.actor_email || '',
        metadata: event.metadata || {},
        createdAt: iso(event.created_at)
      })),
      usage: usage.map((item) => ({
        id: item.id,
        requestId: item.request_id || null,
        provider: item.provider,
        model: item.model,
        status: item.status,
        questionCount: Number(item.question_count || 0),
        promptTokens: item.prompt_tokens == null ? null : Number(item.prompt_tokens),
        completionTokens: item.completion_tokens == null ? null : Number(item.completion_tokens),
        totalTokens: item.total_tokens == null ? null : Number(item.total_tokens),
        estimatedCost: item.estimated_cost == null ? null : Number(item.estimated_cost),
        currency: item.currency || '',
        latencyMs: Number(item.latency_ms || 0),
        errorCode: item.error_code || null,
        createdAt: iso(item.created_at)
      }))
    };
  }
}
