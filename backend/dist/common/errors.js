"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ApiExceptionFilter = exports.errors = exports.ApiError = void 0;
const common_1 = require("@nestjs/common");
/**
 * Every failure leaves the API in the same shape:
 *   { error: { code, message, details? } }
 * Internal errors (database, stack traces) are never exposed to clients.
 */
class ApiError extends Error {
    code;
    status;
    details;
    constructor(code, message, status = common_1.HttpStatus.BAD_REQUEST, details) {
        super(message);
        this.code = code;
        this.status = status;
        this.details = details;
    }
}
exports.ApiError = ApiError;
exports.errors = {
    unauthorized: (message = 'برای انجام این عملیات باید وارد شوید.') => new ApiError('UNAUTHORIZED', message, common_1.HttpStatus.UNAUTHORIZED),
    forbidden: (message = 'اجازه دسترسی به این بخش را ندارید.') => new ApiError('FORBIDDEN', message, common_1.HttpStatus.FORBIDDEN),
    notFound: (message = 'موردی پیدا نشد.') => new ApiError('NOT_FOUND', message, common_1.HttpStatus.NOT_FOUND),
    conflict: (message = 'این عملیات با وضعیت فعلی سازگار نیست.', details) => new ApiError('CONFLICT', message, common_1.HttpStatus.CONFLICT, details),
    validation: (message = 'اطلاعات ارسال‌شده معتبر نیست.', details) => new ApiError('VALIDATION_FAILED', message, common_1.HttpStatus.UNPROCESSABLE_ENTITY, details),
    expired: (message = 'زمان این آزمون به پایان رسیده است.') => new ApiError('EXPIRED', message, common_1.HttpStatus.CONFLICT),
    rateLimited: (message = 'تلاش‌های بیش از حد. لطفاً کمی بعد دوباره امتحان کنید.') => new ApiError('RATE_LIMITED', message, common_1.HttpStatus.TOO_MANY_REQUESTS)
};
let ApiExceptionFilter = class ApiExceptionFilter {
    logger = new common_1.Logger('ApiException');
    catch(exception, host) {
        const ctx = host.switchToHttp();
        const res = ctx.getResponse();
        if (exception instanceof ApiError) {
            return res.status(exception.status).json({
                error: { code: exception.code, message: exception.message, details: exception.details }
            });
        }
        if (exception instanceof common_1.HttpException) {
            const status = exception.getStatus();
            const body = exception.getResponse();
            const message = typeof body === 'string' ? body : Array.isArray(body?.message) ? body.message.join('، ') : body?.message || 'خطا در پردازش درخواست.';
            const code = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'REQUEST_FAILED';
            return res.status(status).json({ error: { code, message } });
        }
        const dbCode = exception?.code;
        if (typeof dbCode === 'string' && dbCode.startsWith('23')) {
            return res.status(common_1.HttpStatus.CONFLICT).json({
                error: { code: 'CONFLICT', message: 'این داده با یک محدودیت پایگاه داده در تضاد است.' }
            });
        }
        this.logger.error(exception?.message || String(exception));
        return res.status(common_1.HttpStatus.INTERNAL_SERVER_ERROR).json({
            error: { code: 'INTERNAL', message: 'خطای داخلی سرور. لطفاً دوباره تلاش کنید.' }
        });
    }
};
exports.ApiExceptionFilter = ApiExceptionFilter;
exports.ApiExceptionFilter = ApiExceptionFilter = __decorate([
    (0, common_1.Catch)()
], ApiExceptionFilter);
