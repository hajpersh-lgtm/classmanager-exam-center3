import { ApiError, errors } from '../../common/errors';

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
  internal_only: 'مجاز برای استفاده داخلی',
  derivative_allowed: 'مجاز برای تولید محتوای مشتق‌شده',
  public_allowed: 'مجاز برای انتشار عمومی محتوای مشتق‌شده',
  public_distribution_allowed: 'مجاز برای توزیع عمومی محتوای مشتق‌شده',
  needs_review: 'نیازمند بررسی حقوقی',
  prohibited: 'غیرمجاز برای استفاده'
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

export const MAX_PDF_BYTES = 20 * 1024 * 1024;

/**
 * Four independent rights granted by a recorded license status:
 *   1. internalUse            — use the source text internally
 *   2. derivativeGeneration   — produce derived (AI-generated) content
 *   3. externalProviderSend   — send source text to an external AI provider
 *   4. publicPublication      — publish derived content in the public bank
 *
 * Fail-closed: unknown/missing statuses grant nothing. `derivative_allowed`
 * alone never grants external-provider processing or public publication.
 * `public_allowed` and `public_distribution_allowed` are mapped explicitly
 * (not treated as aliases): both permit public publication of derived content,
 * neither implies permission to send raw source text to an external provider.
 * An explicit server-recorded `externalProviderAllowed` flag may grant the
 * external-send right for derivative/public licenses, never for internal_only,
 * needs_review or prohibited.
 */
export interface LicenseRights {
  internalUse: boolean;
  derivativeGeneration: boolean;
  externalProviderSend: boolean;
  publicPublication: boolean;
}

const LICENSE_RIGHTS: Record<string, LicenseRights> = {
  internal_only: {
    internalUse: true,
    derivativeGeneration: true,
    externalProviderSend: false,
    publicPublication: false
  },
  derivative_allowed: {
    internalUse: true,
    derivativeGeneration: true,
    externalProviderSend: false,
    publicPublication: false
  },
  public_allowed: {
    internalUse: true,
    derivativeGeneration: true,
    externalProviderSend: false,
    publicPublication: true
  },
  public_distribution_allowed: {
    internalUse: true,
    derivativeGeneration: true,
    externalProviderSend: false,
    publicPublication: true
  },
  needs_review: {
    internalUse: false,
    derivativeGeneration: false,
    externalProviderSend: false,
    publicPublication: false
  },
  prohibited: {
    internalUse: false,
    derivativeGeneration: false,
    externalProviderSend: false,
    publicPublication: false
  }
};

const NO_RIGHTS: LicenseRights = {
  internalUse: false,
  derivativeGeneration: false,
  externalProviderSend: false,
  publicPublication: false
};

export function licenseRightsFor(licenseStatus: unknown, externalProviderAllowed = false): LicenseRights {
  const license = String(licenseStatus || '');
  const base = LICENSE_RIGHTS[license];
  if (!base) return NO_RIGHTS;
  const canGrantExternal =
    externalProviderAllowed === true &&
    (license === 'derivative_allowed' || license === 'public_allowed' || license === 'public_distribution_allowed');
  return Object.assign({}, base, {
    externalProviderSend: base.externalProviderSend || canGrantExternal
  });
}

/** Explicitly public statuses that permit publishing derived questions. */
export const PUBLIC_TRANSFER_LICENSES = new Set<string>(['public_allowed', 'public_distribution_allowed']);

export function licenseAllowsPublicTransfer(licenseStatus: unknown): boolean {
  return licenseRightsFor(licenseStatus).publicPublication;
}

/**
 * Whether a source may have its text sent to a provider for generation.
 *
 * Fail-closed: anything other than an explicit allow is refused. `internal_only`
 * permits internal use only — it is never an authorization to send the book to
 * an external provider such as Gemini. `derivative_allowed` alone is likewise
 * internal-only unless an explicit external-provider right was recorded.
 */
export function licenseAllowsGeneration(
  licenseStatus: unknown,
  providerKind: string,
  externalProviderAllowed = false
): { allowed: boolean; reason: string } {
  const license = String(licenseStatus || '');
  if (license === 'prohibited') return { allowed: false, reason: 'prohibited' };
  if (license === 'needs_review' || !license) return { allowed: false, reason: 'needs_review' };
  const rights = licenseRightsFor(license, externalProviderAllowed);
  if (!rights.derivativeGeneration) return { allowed: false, reason: 'unknown_license' };
  if (providerKind === 'internal') return { allowed: true, reason: '' };
  if (providerKind === 'external') {
    return rights.externalProviderSend
      ? { allowed: true, reason: '' }
      : { allowed: false, reason: 'external_send_not_allowed' };
  }
  return { allowed: false, reason: 'provider_unknown' };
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
  licenseNotUsable: (source: { id: string; title: string; licenseStatus: string }, provider: string, providerKind: string, reason: string) => {
    const label = LICENSE_LABELS[source.licenseStatus] || source.licenseStatus || 'نامشخص';
    const reasonText =
      reason === 'prohibited'
        ? 'استفاده از این منبع برای تولید با هوش مصنوعی ممنوع است.'
        : reason === 'needs_review'
          ? 'وضعیت حقوقی این منبع هنوز تأیید نشده است.'
          : reason === 'external_send_not_allowed'
            ? 'وضعیت مجوز ثبت‌شده اجازهٔ ارسال متن کتاب به ارائه‌دهندهٔ خارجی را نمی‌دهد.'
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
  providerNotAllowed: (provider: string, reason: string) =>
    studioError(
      'CONTENT_STUDIO_PROVIDER_NOT_ALLOWED',
      reason === 'paid_not_allowed'
        ? `ارائه‌دهندهٔ پولی ${provider} بدون تأیید صریح مالک محصول روی سرور (AI_CONTENT_ALLOW_PAID_PROVIDER=yes) فعال یا قابل استفاده نیست.`
        : reason === 'cost_not_confirmed'
          ? `وضعیت هزینهٔ ارائه‌دهندهٔ ${provider} تأیید نشده است و به‌صورت پیش‌فرض رایگان فرض نمی‌شود؛ استفادهٔ آن فقط با تأیید صریح مالک محصول روی سرور (AI_CONTENT_ALLOW_PAID_PROVIDER=yes) ممکن است.`
          : `ارائه‌دهندهٔ ${provider} در فهرست ارائه‌دهندگان مجاز سرور نیست.`,
      403,
      { provider, reason }
    ),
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
