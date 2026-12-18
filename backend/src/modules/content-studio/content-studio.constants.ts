import { ApiError, errors } from '../../common/errors';

/** License statuses for an educational source (section 3 of the spec). */
export const LICENSE_STATUSES = [
  'internal_only',
  'derivative_allowed',
  'public_allowed',
  'needs_review',
  'prohibited'
] as const;
export type LicenseStatus = (typeof LICENSE_STATUSES)[number];

export const LICENSE_LABELS: Record<string, string> = {
  internal_only: 'مجاز برای استفاده داخلی',
  derivative_allowed: 'مجاز برای تولید محتوای مشتق‌شده',
  public_allowed: 'مجاز برای انتشار عمومی',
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

/** Source licenses that allow a generated (derivative) question into the public bank. */
export const PUBLIC_TRANSFER_LICENSES = new Set<string>(['derivative_allowed', 'public_allowed']);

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
