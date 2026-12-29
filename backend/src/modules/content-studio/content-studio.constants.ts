import { ApiError, errors } from '../../common/errors';
import { providerOptInEnvironmentName } from './content-studio-provider-policy';

/** License statuses for an educational source (section 3 of the spec). */
export const LICENSE_STATUSES = [
  'internal_only',
  'derivative_allowed',
  'public_allowed',
  'public_distribution_allowed',
  'needs_review',
  'prohibited'
] as const;
export type LicenseStatus = (typeof LICENSE_STATUSES)[number];

export const LICENSE_LABELS: Record<string, string> = {
  internal_only: 'فقط استفاده داخلی',
  derivative_allowed: 'تولید محتوای مشتق‌شده',
  public_allowed: 'انتشار عمومی (نیازمند تعیین مجوزهای مستقل)',
  public_distribution_allowed: 'توزیع عمومی (نیازمند تعیین مجوزهای مستقل)',
  needs_review: 'نیازمند بررسی حقوقی',
  prohibited: 'غیرمجاز برای استفاده'
};

export const LICENSE_RIGHTS_LABELS: Record<keyof LicenseRights, string> = {
  allowInternalUse: 'استفادهٔ داخلی',
  allowDerivativeCreation: 'تولید محتوای مشتق‌شده',
  allowExternalAiProcessing: 'ارسال به ارائه‌دهندهٔ هوش مصنوعی خارجی',
  allowPublicDistribution: 'انتشار / توزیع عمومی'
};

/** Statuses a source moves through while its PDF is processed. */
export const SOURCE_STATUSES = [
  'uploaded',
  'processing',
  'ready',
  'needs_ocr',
  'needs_review',
  'failed',
  'archived'
] as const;

/** Studio question lifecycle (section 8). */
export const QUESTION_STATUSES = [
  'generated',
  'pending_validation',
  'needs_revision',
  'pending_approval',
  'approved',
  'rejected',
  'transferred',
  'archived'
] as const;
export type StudioQuestionStatus = (typeof QUESTION_STATUSES)[number];

/** Requested generation types (section 5). */
export const STUDIO_QUESTION_TYPES = [
  'mcq',
  'tf',
  'fill',
  'short',
  'essay',
  'numeric',
  'conceptual',
  'combined'
] as const;

export const STUDIO_DIFFICULTIES = ['آسان', 'متوسط', 'دشوار', 'چالشی'] as const;

/** Compliance modes (section 5). */
export const COMPLIANCE_MODES = [
  'exact',
  'conceptual',
  'combined',
  'challenging',
  'beyond'
] as const;
export type ComplianceMode = (typeof COMPLIANCE_MODES)[number];

export const COMPLIANCE_LABELS: Record<string, string> = {
  exact: 'کاملاً مطابق متن و تمرین‌های کتاب',
  conceptual: 'مفهومی و استنباطی از مطالب کتاب',
  combined: 'ترکیبی از چند مبحث کتاب',
  challenging: 'دشوار و چالشی در محدودهٔ کتاب',
  beyond: 'تکمیلی و فراتر از کتاب'
};

/** Curriculum hierarchy levels (section 4). */
export const CURRICULUM_NODE_TYPES = [
  'grade',
  'subject',
  'book',
  'chapter',
  'lesson',
  'section',
  'topic',
  'subtopic',
  'learning_objective'
] as const;

/** The expected parent type for each level, enforcing a real hierarchy. */
export const CURRICULUM_PARENT_TYPE: Record<string, string | null> = {
  grade: null,
  subject: 'grade',
  book: 'subject',
  chapter: 'book',
  lesson: 'chapter',
  section: 'chapter|lesson',
  topic: 'section|lesson',
  subtopic: 'topic',
  learning_objective: 'subtopic|topic'
};

export const CURRICULUM_LABELS: Record<string, string> = {
  grade: 'پایه تحصیلی',
  subject: 'درس',
  book: 'کتاب',
  chapter: 'فصل',
  lesson: 'درس / بخش',
  section: 'بخش',
  topic: 'مبحث',
  subtopic: 'زیرمبحث',
  learning_objective: 'هدف یادگیری'
};

// One definition, in the shared PDF reader both the Content Studio and CMQ use.
export { MAX_PDF_BYTES } from '../../common/pdf-text';

/** How long a generation run owns a request before it is considered stale. */
export const GENERATION_RUN_LEASE_MS = 10 * 60 * 1000;

/** How long a source send lease blocks license/archive changes during a provider call. */
export const SOURCE_SEND_LEASE_MS = 5 * 60 * 1000;

/** How long a quota reservation is held before recovery inspects its request. */
export const QUOTA_RESERVATION_MS = 10 * 60 * 1000;

/**
 * Four independent rights. None of them ever implies another:
 *   1. allowInternalUse          — read/use the source text internally
 *   2. allowDerivativeCreation   — produce derived (AI-generated) content
 *   3. allowExternalAiProcessing — send source text to an external AI provider
 *   4. allowPublicDistribution   — publish/distribute derived content publicly
 *
 * The rights are stored explicitly per source and are the authoritative grant.
 * No status implies any right: the legacy license status only provides a
 * hard-blocking state and is never used as a substitute for an explicit flag.
 *   - `needs_review` and `prohibited` always block every right.
 *   - `internal_only`, `derivative_allowed`, `public_allowed` and
 *     `public_distribution_allowed` grant nothing by themselves; each right
 *     must be granted explicitly (fail-closed).
 * Unknown statuses grant nothing.
 */
export interface LicenseRights {
  allowInternalUse: boolean;
  allowDerivativeCreation: boolean;
  allowExternalAiProcessing: boolean;
  allowPublicDistribution: boolean;
}

export type LicenseRightsInput = Partial<LicenseRights>;

const NO_RIGHTS: LicenseRights = {
  allowInternalUse: false,
  allowDerivativeCreation: false,
  allowExternalAiProcessing: false,
  allowPublicDistribution: false
};

const BLOCKED_LICENSE_STATUSES = new Set(['needs_review', 'prohibited']);
const AMBIGUOUS_PUBLIC_STATUSES = new Set(['public_allowed', 'public_distribution_allowed']);

/**
 * Conservative defaults for a newly created source: no status grants any
 * right implicitly. The legacy enum only blocks unsafe states; every right
 * must be recorded explicitly by the super admin.
 */
export function defaultLicenseRights(licenseStatus: unknown): LicenseRights {
  void licenseStatus;
  return Object.assign({}, NO_RIGHTS);
}

export function licenseRightsFor(licenseStatus: unknown, explicit?: LicenseRightsInput | null): LicenseRights {
  const license = String(licenseStatus || '');
  if (!isOneOf(LICENSE_STATUSES, license)) return Object.assign({}, NO_RIGHTS);
  if (BLOCKED_LICENSE_STATUSES.has(license)) return Object.assign({}, NO_RIGHTS);
  const source = explicit || {};
  return {
    allowInternalUse: source.allowInternalUse === true,
    allowDerivativeCreation: source.allowDerivativeCreation === true,
    allowExternalAiProcessing: source.allowExternalAiProcessing === true,
    allowPublicDistribution: source.allowPublicDistribution === true
  };
}

/** Whether a source's extracted text may be read/used internally. */
export function licenseAllowsInternalUse(licenseStatus: unknown, rights?: LicenseRightsInput | null): boolean {
  const license = String(licenseStatus || '');
  if (!isOneOf(LICENSE_STATUSES, license) || BLOCKED_LICENSE_STATUSES.has(license)) return false;
  return licenseRightsFor(license, rights).allowInternalUse;
}

export function licenseRightsFromRow(row: any): LicenseRights {
  if (!row) return Object.assign({}, NO_RIGHTS);
  return licenseRightsFor(row.license_status, {
    allowInternalUse: row.allow_internal_use === true,
    allowDerivativeCreation: row.allow_derivative_creation === true,
    allowExternalAiProcessing: row.allow_external_ai_processing === true,
    allowPublicDistribution: row.allow_public_distribution === true
  });
}

export function licenseNeedsHumanReview(licenseStatus: unknown, rights?: LicenseRights): boolean {
  const license = String(licenseStatus || '');
  if (!isOneOf(LICENSE_STATUSES, license)) return true;
  if (BLOCKED_LICENSE_STATUSES.has(license)) return true;
  if (AMBIGUOUS_PUBLIC_STATUSES.has(license)) {
    if (!rights) return true;
    return !rights.allowPublicDistribution && !rights.allowDerivativeCreation && !rights.allowExternalAiProcessing;
  }
  return false;
}

export function licenseAllowsPublicTransfer(licenseStatus: unknown, rights?: LicenseRightsInput | null): boolean {
  const license = String(licenseStatus || '');
  if (!isOneOf(LICENSE_STATUSES, license) || BLOCKED_LICENSE_STATUSES.has(license)) return false;
  return licenseRightsFor(license, rights).allowPublicDistribution;
}

/**
 * Whether a source may generate questions with the given provider kind.
 *
 * Fail-closed and strictly independent:
 *   - needs_review / prohibited / unknown statuses block everything;
 *   - generation always requires `allowInternalUse` AND `allowDerivativeCreation`;
 *   - an external provider additionally requires `allowExternalAiProcessing`;
 *   - `allowPublicDistribution` never authorizes generation or external send,
 *     and `allowExternalAiProcessing` never authorizes public distribution.
 */
export function licenseAllowsGeneration(
  licenseStatus: unknown,
  providerKind: string,
  rightsInput?: LicenseRightsInput | null
): { allowed: boolean; reason: string } {
  const license = String(licenseStatus || '');
  if (license === 'prohibited') return { allowed: false, reason: 'prohibited' };
  if (license === 'needs_review' || !isOneOf(LICENSE_STATUSES, license)) {
    return { allowed: false, reason: 'needs_review' };
  }
  const rights = licenseRightsFor(license, rightsInput);
  if (providerKind !== 'internal' && providerKind !== 'external') {
    return { allowed: false, reason: 'provider_unknown' };
  }
  if (!rights.allowInternalUse) {
    return { allowed: false, reason: 'internal_use_not_allowed' };
  }
  if (!rights.allowDerivativeCreation) {
    return { allowed: false, reason: 'derivative_not_allowed' };
  }
  if (providerKind === 'external' && !rights.allowExternalAiProcessing) {
    return { allowed: false, reason: 'external_send_not_allowed' };
  }
  return { allowed: true, reason: '' };
}

export function studioError(code: string, message: string, status: number, details?: unknown): ApiError {
  return new ApiError(code, message, status, details);
}

export const studioErrors = {
  notConfigured: () =>
    studioError(
      'CONTENT_STUDIO_PROVIDER_NOT_CONFIGURED',
      'ارائه‌دهندهٔ هوش مصنوعی برای استودیوی محتوا پیکربندی نشده است؛ کلید و مدل را روی سرور تنظیم کنید.',
      503
    ),
  providerDisabled: () =>
    studioError(
      'CONTENT_STUDIO_PROVIDER_DISABLED',
      'ارائه‌دهندهٔ هوش مصنوعی در تنظیمات استودیو غیرفعال است.',
      503
    ),
  providerFailed: (code: string) =>
    studioError(
      'CONTENT_STUDIO_PROVIDER_ERROR',
      'ارائه‌دهندهٔ هوش مصنوعی در دسترس نیست یا پاسخ معتبری نداد؛ سایر بخش‌های سامانه بدون اختلال کار می‌کنند.',
      502,
      { providerCode: code }
    ),
  quotaExhausted: (message: string, details?: unknown) =>
    studioError('CONTENT_STUDIO_QUOTA_EXHAUSTED', message, 429, details),
  busy: () =>
    studioError(
      'CONTENT_STUDIO_BUSY',
      'تعداد درخواست‌های هم‌زمان تولید به سقف رسیده است؛ کمی بعد دوباره تلاش کنید.',
      429
    ),
  sourceNotReady: () =>
    errors.validation('منبع انتخاب‌شده آماده نیست؛ ابتدا پردازش متن کتاب را کامل کنید.'),
  licenseBlocked: () =>
    studioError(
      'CONTENT_STUDIO_LICENSE_BLOCKED',
      'وضعیت مجوز این منبع اجازهٔ انتقال سؤال مشتق‌شده به بانک عمومی را نمی‌دهد.',
      409
    ),
  sourceInternalUseBlocked: (source: { id: string; title: string; licenseStatus: string }) =>
    studioError(
      'CONTENT_STUDIO_LICENSE_NOT_USABLE',
      `متن منبع «${source.title}» برای استفادهٔ داخلی در دسترس نیست: مجوز مستقل «استفادهٔ داخلی» برای این منبع فعال نیست.`,
      409,
      {
        sourceId: source.id,
        sourceTitle: source.title,
        licenseStatus: source.licenseStatus,
        reason: 'internal_use_not_allowed'
      }
    ),
  sourceContentChanged: (details?: unknown) =>
    studioError(
      'CONTENT_STUDIO_SOURCE_CONTENT_CHANGED',
      'محتوای منبع پس از ثبت درخواست تغییر کرده است؛ ارسال یا ثبت نتیجهٔ این اجرا متوقف شد.',
      409,
      details
    ),
  licenseNotUsable: (source: { id: string; title: string; licenseStatus: string }, provider: string, providerKind: string, reason: string) => {
    const label = LICENSE_LABELS[source.licenseStatus] || source.licenseStatus || 'نامشخص';
    const reasonText =
      reason === 'prohibited'
        ? 'استفاده از این منبع برای تولید با هوش مصنوعی ممنوع است.'
        : reason === 'needs_review'
          ? 'وضعیت حقوقی این منبع هنوز تأیید نشده است.'
          : reason === 'external_send_not_allowed'
            ? 'وضعیت مجوز ثبت‌شده اجازهٔ ارسال متن کتاب به ارائه‌دهندهٔ خارجی را نمی‌دهد.'
            : reason === 'derivative_not_allowed'
              ? 'مجوز مستقل «تولید محتوای مشتق‌شده» برای این منبع فعال نیست.'
              : reason === 'internal_use_not_allowed'
                ? 'مجوز مستقل «استفادهٔ داخلی» برای این منبع فعال نیست.'
                : reason === 'provider_unknown'
                  ? 'نوع ارائه‌دهندهٔ هوش مصنوعی مشخص نیست؛ ارسال منبع مجاز نیست.'
                  : 'وضعیت مجوز ثبت‌شده اجازهٔ این استفاده را نمی‌دهد.';
    return studioError(
      'CONTENT_STUDIO_LICENSE_NOT_USABLE',
      `منبع «${source.title}» (${label}) برای تولید با ارائه‌دهندهٔ ${provider} قابل استفاده نیست: ${reasonText}`,
      409,
      {
        sourceId: source.id,
        sourceTitle: source.title,
        licenseStatus: source.licenseStatus,
        provider,
        providerKind,
        reason
      }
    );
  },
  credentialEncryptionUnavailable: () =>
    studioError(
      'CONTENT_STUDIO_CREDENTIAL_ENCRYPTION_UNAVAILABLE',
      'کلید رمزنگاری سرور برای نگهداری امن API پیکربندی نشده است؛ ذخیرهٔ کلید متوقف شد.',
      503
    ),
  credentialUnavailable: () =>
    studioError(
      'CONTENT_STUDIO_CREDENTIAL_UNAVAILABLE',
      'کلید API فعال قابل رمزگشایی یا استفاده نیست؛ کلید را جایگزین یا API دیگری را فعال کنید.',
      503
    ),
  credentialUnreadable: () =>
    studioError(
      'CONTENT_STUDIO_CREDENTIAL_UNREADABLE',
      'کلید ذخیره‌شدهٔ این API قابل رمزگشایی نیست؛ کلید را جایگزین کنید.',
      409
    ),
  providerNotAllowed: (provider: string, reason: string) => {
    const optInName = providerOptInEnvironmentName(provider);
    const optInHint = optInName ? `${optInName}=yes` : 'مجوز مستقل ارائه‌دهنده';
    return studioError(
      'CONTENT_STUDIO_PROVIDER_NOT_ALLOWED',
      reason === 'paid_not_allowed'
        ? `ارائه‌دهندهٔ پولی ${provider} بدون تأیید صریح روی سرور (${optInHint}) فعال یا قابل استفاده نیست.`
        : reason === 'cost_not_confirmed'
          ? `وضعیت هزینهٔ ارائه‌دهندهٔ ${provider} تأیید نشده است و به‌صورت پیش‌فرض رایگان فرض نمی‌شود؛ استفادهٔ آن فقط با تأیید صریح روی سرور (${optInHint}) ممکن است.`
          : `ارائه‌دهندهٔ ${provider} در فهرست ارائه‌دهندگان مجاز سرور نیست.`,
      403,
      { provider, reason }
    );
  },
  validationBlocked: (issues: unknown[]) =>
    studioError(
      'CONTENT_STUDIO_VALIDATION_BLOCKED',
      'سؤال دارای خطای اعتبارسنجی است و تا رفع آن قابل تأیید یا انتقال نیست.',
      409,
      { issues }
    ),
  notApproved: () =>
    studioError(
      'CONTENT_STUDIO_NOT_APPROVED',
      'فقط سؤال تأییدشده توسط مدیر کل قابل انتقال به بانک عمومی است.',
      409
    )
};

export function cleanText(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

export function isOneOf<T extends readonly string[]>(list: T, value: unknown): value is T[number] {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

export function requireReason(value: unknown, min = 3): string {
  const text = cleanText(value, 1000);
  if (text.length < min) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return text;
}
