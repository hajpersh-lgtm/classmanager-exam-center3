import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { FeatureFlagsService } from '../features/feature-flags.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { getAiConfig } from './ai.config';
import { AiGatewayService } from './ai-gateway.service';

/**
 * A success or failure older than this describes history, not the provider's
 * current state. Without recent evidence the panel says "configured, not
 * verified" instead of claiming the provider is healthy.
 */
const RECENT_WINDOW_HOURS = 24;
const RECENT_WINDOW_MS = RECENT_WINDOW_HOURS * 60 * 60 * 1000;

/** Only these internal categories are ever returned; anything else is unknown. */
const ERROR_LABELS: Record<string, string> = {
  AI_INVALID_CREDENTIALS: 'اعتبارنامهٔ ارائه‌دهنده پذیرفته نشد.',
  AI_UNAVAILABLE: 'سرویس ارائه‌دهنده در دسترس نبود.',
  AI_TIMEOUT: 'زمان پاسخ ارائه‌دهنده به پایان رسید.',
  AI_RATE_LIMITED: 'محدودیت نرخ درخواست ارائه‌دهنده فعال شد.',
  AI_PROVIDER_QUOTA_EXHAUSTED: 'سهمیهٔ ارائه‌دهنده تمام شده است.',
  AI_INVALID_RESPONSE: 'پاسخ ارائه‌دهنده قابل استفاده نبود.',
  AI_DISABLED: 'دسترسی به هوش مصنوعی غیرفعال بود.',
  AI_NOT_CONFIGURED: 'ارائه‌دهندهٔ هوش مصنوعی پیکربندی نشده بود.',
  AI_TEACHER_QUOTA_EXHAUSTED: 'سهمیهٔ روزانهٔ معلم تمام شده بود.'
};

export type AiProviderState = 'not_configured' | 'disabled' | 'unverified' | 'healthy' | 'failing' | 'unknown';

const STATE_LABELS: Record<AiProviderState, string> = {
  not_configured: 'پیکربندی نشده',
  disabled: 'پیکربندی‌شده اما غیرفعال',
  unverified: 'پیکربندی‌شده؛ اتصال تأیید نشده',
  healthy: 'سالم بر پایهٔ آخرین درخواست موفق',
  failing: 'خطای موقت در آخرین درخواست',
  unknown: 'نامشخص'
};

const STATE_DETAILS: Record<AiProviderState, string> = {
  not_configured: 'ارائه‌دهنده یا مدل هوش مصنوعی روی سرور تنظیم نشده است؛ درخواست‌های تولید پاسخ داده نمی‌شوند.',
  disabled: 'پیکربندی ارائه‌دهنده کامل است، اما دسترسی به هوش مصنوعی یا قابلیت تولید با پرچم سرور خاموش شده است.',
  unverified: 'پیکربندی کامل است، اما در ۲۴ ساعت گذشته درخواست موفق یا ناموفقی ثبت نشده که وضعیت اتصال را نشان دهد.',
  healthy: 'آخرین درخواست ثبت‌شده در ۲۴ ساعت گذشته موفق بوده است. این وضعیت فقط از شواهد واقعی دفتر مصرف می‌آید، نه از وجود کلید.',
  failing: 'آخرین درخواست ناموفق در ۲۴ ساعت گذشته جدیدتر از آخرین موفقیت است؛ احتمال اختلال موقت ارائه‌دهنده وجود دارد.',
  unknown: 'وضعیت عملیاتی از دفتر مصرف قابل خواندن نبود؛ فقط پیکربندی گزارش می‌شود.'
};

interface Telemetry {
  available: boolean;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  errorCode: string | null;
}

/**
 * Read-only, privacy-safe status of the central AI gateway for the super admin
 * panel. It never calls a provider and never returns a credential, an
 * authorization header, a raw provider payload or a teacher/student identity:
 * only the configured provider, model and timeout, the two server-side gates,
 * and aggregate timestamps from the usage ledger.
 */
@Injectable()
export class AiStatusService {
  constructor(
    private readonly gateway: AiGatewayService,
    private readonly settings: PlatformSettingsService,
    private readonly flags: FeatureFlagsService,
    private readonly dataSource: DataSource
  ) {}

  async status() {
    const described = this.gateway.describe();
    const config = getAiConfig();
    const platformEnabled = await this.settings.get<boolean>('ai.enabled');
    const generateEnabled = await this.flags.isEnabled('ai.generate');
    const telemetry = await this.telemetry();

    const configured = described.configured === true;
    let state: AiProviderState;
    if (!configured) {
      state = 'not_configured';
    } else if (platformEnabled !== true || generateEnabled !== true) {
      state = 'disabled';
    } else if (!telemetry.available) {
      state = 'unknown';
    } else {
      state = this.operationalState(telemetry);
    }

    const errorCode = telemetry.errorCode && ERROR_LABELS[telemetry.errorCode] ? telemetry.errorCode : null;
    return {
      provider: described.provider || null,
      model: described.model || null,
      timeoutMs: config.timeoutMs,
      configured: configured,
      enabled: {
        platform: platformEnabled === true,
        feature: generateEnabled === true,
        effective: configured && platformEnabled === true && generateEnabled === true
      },
      state: state,
      stateLabel: STATE_LABELS[state],
      stateDetail: STATE_DETAILS[state],
      lastSuccessAt: telemetry.lastSuccessAt,
      lastFailureAt: telemetry.lastFailureAt,
      lastError: errorCode ? { code: errorCode, label: ERROR_LABELS[errorCode] } : null,
      telemetry: { available: telemetry.available, recentWindowHours: RECENT_WINDOW_HOURS },
      checkedAt: new Date().toISOString()
    };
  }

  /**
   * "Healthy" needs a recent success and no newer failure; a recent failure is
   * "failing"; anything older is "unverified". A missing key or a configured
   * provider is never enough on its own.
   */
  private operationalState(telemetry: Telemetry): AiProviderState {
    const now = Date.now();
    const at = (value: string | null) => (value ? new Date(value).getTime() : 0);
    const recentSuccess = at(telemetry.lastSuccessAt) > 0 && now - at(telemetry.lastSuccessAt) <= RECENT_WINDOW_MS;
    const recentFailure = at(telemetry.lastFailureAt) > 0 && now - at(telemetry.lastFailureAt) <= RECENT_WINDOW_MS;
    if (recentFailure && (!recentSuccess || at(telemetry.lastFailureAt) > at(telemetry.lastSuccessAt))) return 'failing';
    if (recentSuccess) return 'healthy';
    return 'unverified';
  }

  /**
   * Aggregate only: the newest successful and newest failed request. No user,
   * workspace, prompt or provider payload is selected. A ledger that cannot be
   * read yields `available:false` instead of a fabricated state.
   */
  private async telemetry(): Promise<Telemetry> {
    try {
      const success = await this.dataSource.query(
        `SELECT max(created_at) AS at FROM ai_usage_events WHERE status = 'succeeded'`
      );
      const failure = await this.dataSource.query(
        `SELECT created_at, error_code FROM ai_usage_events WHERE status = 'failed' ORDER BY created_at DESC LIMIT 1`
      );
      return {
        available: true,
        lastSuccessAt: isoOrNull(success && success[0] && success[0].at),
        lastFailureAt: isoOrNull(failure && failure[0] && failure[0].created_at),
        errorCode: failure && failure[0] && failure[0].error_code ? String(failure[0].error_code) : null
      };
    } catch {
      return { available: false, lastSuccessAt: null, lastFailureAt: null, errorCode: null };
    }
  }
}

function isoOrNull(value: unknown): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
