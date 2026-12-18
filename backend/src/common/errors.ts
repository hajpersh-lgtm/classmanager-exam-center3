import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { recordOperationalError } from '../modules/health/error-buffer';

/**
 * Every failure leaves the API in the same shape:
 *   { error: { code, message, details? } }
 * Internal errors (database, stack traces) are never exposed to clients.
 */
export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = HttpStatus.BAD_REQUEST,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

export const errors = {
  unauthorized: (message = 'برای انجام این عملیات باید وارد شوید.') =>
    new ApiError('UNAUTHORIZED', message, HttpStatus.UNAUTHORIZED),
  forbidden: (message = 'اجازه دسترسی به این بخش را ندارید.') =>
    new ApiError('FORBIDDEN', message, HttpStatus.FORBIDDEN),
  notFound: (message = 'موردی پیدا نشد.') => new ApiError('NOT_FOUND', message, HttpStatus.NOT_FOUND),
  /**
   * The teacher must complete their profile before the workspace APIs open.
   * A distinct code lets the client show the completion form instead of a
   * generic permission error.
   */
  profileIncomplete: (
    message = 'برای استفاده از پنل، ابتدا اطلاعات پروفایل خود را کامل کنید.'
  ) => new ApiError('PROFILE_INCOMPLETE', message, HttpStatus.FORBIDDEN),
  passwordChangeRequired: (
    message = 'پیش از استفاده از بخش مدیریت، گذرواژه اولیه خود را تغییر دهید.'
  ) => new ApiError('PASSWORD_CHANGE_REQUIRED', message, HttpStatus.FORBIDDEN),
  /**
   * The student holds no membership with a valid (active) class, so the
   * operational exam paths stay closed. A distinct code lets the panel explain
   * the real reason — "ask your teacher to put you in a class" — instead of a
   * generic permission error.
   */
  classRequired: (
    message = 'برای شرکت در آزمون باید در یک کلاس فعال ثبت شده باشید. با معلم خود تماس بگیرید.'
  ) => new ApiError('CLASS_REQUIRED', message, HttpStatus.FORBIDDEN),
  /**
   * A sensitive operation needs a fresh password confirmation. The code lets
   * the panel ask for the password again instead of showing a generic error.
   */
  reauthRequired: (
    message = 'برای این عملیات حساس، گذرواژه مدیر کل را دوباره تأیید کنید.'
  ) => new ApiError('REAUTH_REQUIRED', message, HttpStatus.FORBIDDEN),
  conflict: (message = 'این عملیات با وضعیت فعلی سازگار نیست.', details?: unknown) =>
    new ApiError('CONFLICT', message, HttpStatus.CONFLICT, details),
  /**
   * A teacher password-recovery token is unknown, expired, spent or revoked.
   * One generic message and code for every case, so the public route never
   * reveals whether a token or an account exists.
   */
  recoveryInvalid: (message = 'این پیوند بازیابی معتبر نیست یا منقضی شده است.') =>
    new ApiError('RECOVERY_INVALID', message, HttpStatus.BAD_REQUEST),
  validation: (message = 'اطلاعات ارسال‌شده معتبر نیست.', details?: unknown) =>
    new ApiError('VALIDATION_FAILED', message, HttpStatus.UNPROCESSABLE_ENTITY, details),
  expired: (message = 'زمان این آزمون به پایان رسیده است.') =>
    new ApiError('EXPIRED', message, HttpStatus.CONFLICT),
  rateLimited: (message = 'تلاش‌های بیش از حد. لطفاً کمی بعد دوباره امتحان کنید.') =>
    new ApiError('RATE_LIMITED', message, HttpStatus.TOO_MANY_REQUESTS)
};

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiException');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const req = ctx.getRequest();

    if (exception instanceof ApiError) {
      return res.status(exception.status).json({
        error: { code: exception.code, message: exception.message, details: exception.details }
      });
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body: any = exception.getResponse();
      const message =
        typeof body === 'string' ? body : Array.isArray(body?.message) ? body.message.join('، ') : body?.message || 'خطا در پردازش درخواست.';
      const code = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'REQUEST_FAILED';
      // A server-side failure is kept for the health centre. Only the route
      // shape, status and code are stored — never the message or the payload.
      if (status >= 500) {
        recordOperationalError({ method: req?.method, path: req?.originalUrl || req?.url, status, code });
      }
      return res.status(status).json({ error: { code, message } });
    }

    // Body-parser and routing failures carry an HTTP status but are not
    // Nest HttpExceptions. Without this they reached the 500 branch: a request
    // that was too large or carried malformed JSON looked like a server fault
    // and was logged as one.
    const httpStatus = Number((exception as any)?.status || (exception as any)?.statusCode);
    if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus < 500) {
      if (httpStatus === HttpStatus.PAYLOAD_TOO_LARGE) {
        return res.status(httpStatus).json({
          error: { code: 'PAYLOAD_TOO_LARGE', message: 'حجم درخواست بیش از حد مجاز است.' }
        });
      }
      return res.status(httpStatus).json({
        error: { code: 'REQUEST_FAILED', message: 'بدنه درخواست معتبر نیست.' }
      });
    }

    const dbCode = (exception as any)?.code;
    // A value that exceeds its column's width (string too long) is a client
    // mistake, not a server fault: it is reported as validation feedback in
    // Persian instead of surfacing as a 500.
    if (dbCode === '22001') {
      return res.status(HttpStatus.BAD_REQUEST).json({
        error: { code: 'VALIDATION_FAILED', message: 'مقدار وارد‌شده بیش از حد مجاز طولانی است.' }
      });
    }
    // A malformed identifier (for example a non-UUID path segment) reaches the
    // database as an invalid text representation. That is a missing resource,
    // not a server fault, so callers get a 404 instead of a 500.
    if (dbCode === '22P02') {
      return res.status(HttpStatus.NOT_FOUND).json({
        error: { code: 'NOT_FOUND', message: 'شناسه ارسال‌شده معتبر نیست یا پیدا نشد.' }
      });
    }
    if (typeof dbCode === 'string' && dbCode.startsWith('23')) {
      return res.status(HttpStatus.CONFLICT).json({
        error: { code: 'CONFLICT', message: 'این داده با یک محدودیت پایگاه داده در تضاد است.' }
      });
    }

    this.logger.error((exception as any)?.message || String(exception));
    recordOperationalError({
      method: req?.method,
      path: req?.originalUrl || req?.url,
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'INTERNAL'
    });
    return res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: { code: 'INTERNAL', message: 'خطای داخلی سرور. لطفاً دوباره تلاش کنید.' }
    });
  }
}
