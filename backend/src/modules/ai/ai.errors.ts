import { HttpStatus } from '@nestjs/common';
import { ApiError } from '../../common/errors';
import { AiProviderErrorCode } from './providers/ai-provider';

/**
 * User-safe AI errors. Messages never include provider responses, credentials
 * or stack traces; the API filter serializes these like every other ApiError.
 */
export const aiErrors = {
  featureDisabled: (message = 'قابلیت هوش مصنوعی در حال حاضر غیرفعال است.') =>
    new ApiError('AI_DISABLED', message, HttpStatus.FORBIDDEN),
  notConfigured: () =>
    new ApiError('AI_NOT_CONFIGURED', 'سرویس هوش مصنوعی پیکربندی نشده است.', HttpStatus.SERVICE_UNAVAILABLE),
  invalidCredentials: () =>
    new ApiError('AI_INVALID_CREDENTIALS', 'دسترسی سرویس هوش مصنوعی معتبر نیست.', HttpStatus.BAD_GATEWAY),
  unavailable: () =>
    new ApiError('AI_UNAVAILABLE', 'سرویس هوش مصنوعی در دسترس نیست. کمی بعد دوباره تلاش کنید.', HttpStatus.SERVICE_UNAVAILABLE),
  timeout: () =>
    new ApiError('AI_TIMEOUT', 'پاسخ سرویس هوش مصنوعی بیش از حد طول کشید.', HttpStatus.GATEWAY_TIMEOUT),
  rateLimited: () =>
    new ApiError('AI_RATE_LIMITED', 'سرویس هوش مصنوعی موقتاً درخواست‌ها را محدود کرده است.', HttpStatus.TOO_MANY_REQUESTS),
  providerQuotaExhausted: () =>
    new ApiError('AI_PROVIDER_QUOTA_EXHAUSTED', 'سهمیهٔ روزانهٔ رایگان Cloudflare تمام شده است؛ درخواست دیگری ارسال نشد. سهمیهٔ حساب یا پلن را بررسی کنید.', HttpStatus.TOO_MANY_REQUESTS),
  providerCapacityExceeded: () =>
    new ApiError('AI_PROVIDER_CAPACITY_EXCEEDED', 'ظرفیت فعلی Cloudflare موقتاً پر است؛ چند لحظه بعد دوباره تلاش کنید.', HttpStatus.SERVICE_UNAVAILABLE),
  providerModelNotFound: () =>
    new ApiError('AI_PROVIDER_MODEL_NOT_FOUND', 'مدل در Cloudflare پیدا نشد یا از دسترس خارج شده است.', HttpStatus.BAD_GATEWAY),
  providerPaidModel: () =>
    new ApiError('AI_PROVIDER_PAID_MODEL', 'این مدل به پلن پولی Cloudflare نیاز دارد؛ مدل رایگان دیگری انتخاب کنید.', HttpStatus.PAYMENT_REQUIRED),
  teacherQuotaExhausted: (details?: unknown) =>
    new ApiError(
      'AI_TEACHER_QUOTA_EXHAUSTED',
      'سهمیه روزانه استفاده از هوش مصنوعی شما تمام شده است.',
      HttpStatus.TOO_MANY_REQUESTS,
      details
    ),
  invalidResponse: () =>
    new ApiError('AI_INVALID_RESPONSE', 'پاسخ سرویس هوش مصنوعی معتبر نبود.', HttpStatus.BAD_GATEWAY),
  providerRejected: () =>
    new ApiError('AI_PROVIDER_REJECTED', 'ارائه‌دهنده درخواست را نپذیرفت؛ مدل و تنظیمات این مقصد را بررسی کنید.', HttpStatus.BAD_GATEWAY),
  contentBlocked: () =>
    new ApiError('AI_CONTENT_BLOCKED', 'درخواست به‌دلیل سیاست‌های ایمنی ارائه‌دهنده هوش مصنوعی پذیرفته نشد.', HttpStatus.UNPROCESSABLE_ENTITY)
};

/**
 * Provider-side failures: the caller never received a usable answer, so the
 * reserved quota slot is refunded. Client-side outcomes (authentication,
 * authorization, validation, teacher quota rejection, not configured) are
 * deliberately absent — they must never credit quota back.
 */
export const REFUNDABLE_AI_ERROR_CODES = [
  'AI_INVALID_CREDENTIALS',
  'AI_UNAVAILABLE',
  'AI_TIMEOUT',
  'AI_RATE_LIMITED',
  'AI_PROVIDER_QUOTA_EXHAUSTED',
  'AI_PROVIDER_CAPACITY_EXCEEDED',
  'AI_PROVIDER_MODEL_NOT_FOUND',
  'AI_PROVIDER_PAID_MODEL',
  'AI_PROVIDER_REJECTED',
  'AI_INVALID_RESPONSE'
] as const;

export function isRefundableAiError(code: string): boolean {
  return (REFUNDABLE_AI_ERROR_CODES as readonly string[]).includes(code);
}

/** Maps an adapter failure code to the public error, with no upstream detail. */
export function aiErrorForProviderCode(code: AiProviderErrorCode | string): ApiError {
  switch (code) {
    case 'AI_INVALID_CREDENTIALS':
      return aiErrors.invalidCredentials();
    case 'AI_TIMEOUT':
      return aiErrors.timeout();
    case 'AI_RATE_LIMITED':
      return aiErrors.rateLimited();
    case 'AI_PROVIDER_QUOTA_EXHAUSTED':
      return aiErrors.providerQuotaExhausted();
    case 'AI_PROVIDER_CAPACITY_EXCEEDED':
      return aiErrors.providerCapacityExceeded();
    case 'AI_PROVIDER_MODEL_NOT_FOUND':
      return aiErrors.providerModelNotFound();
    case 'AI_PROVIDER_PAID_MODEL':
      return aiErrors.providerPaidModel();
    case 'AI_PROVIDER_REJECTED':
    case 'AI_PROVIDER_ACCESS_DENIED':
    case 'AI_PROVIDER_REGION_RESTRICTED':
      return aiErrors.providerRejected();
    case 'AI_CONTENT_BLOCKED':
      return aiErrors.contentBlocked();
    case 'AI_INVALID_RESPONSE':
      return aiErrors.invalidResponse();
    default:
      return aiErrors.unavailable();
  }
}
