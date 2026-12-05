import { HttpStatus } from '@nestjs/common';
import { ApiError } from '../../common/errors';
import { AiProviderErrorCode } from './providers/ai-provider';

/**
 * User-safe AI errors. Messages never include provider responses, credentials
 * or stack traces; the API filter serializes these like every other ApiError.
 */
export const aiErrors = {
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
    new ApiError('AI_PROVIDER_QUOTA_EXHAUSTED', 'سهمیه سرویس هوش مصنوعی تمام شده است.', HttpStatus.TOO_MANY_REQUESTS),
  teacherQuotaExhausted: (details?: unknown) =>
    new ApiError(
      'AI_TEACHER_QUOTA_EXHAUSTED',
      'سهمیه روزانه استفاده از هوش مصنوعی شما تمام شده است.',
      HttpStatus.TOO_MANY_REQUESTS,
      details
    ),
  invalidResponse: () =>
    new ApiError('AI_INVALID_RESPONSE', 'پاسخ سرویس هوش مصنوعی معتبر نبود.', HttpStatus.BAD_GATEWAY)
};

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
    case 'AI_INVALID_RESPONSE':
      return aiErrors.invalidResponse();
    default:
      return aiErrors.unavailable();
  }
}
