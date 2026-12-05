import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { errors } from './errors';
import { isUuid } from './uuid';

/**
 * Route and query parameters that address a database row. A value that is not a
 * uuid cannot match anything, so it is rejected here: without this the invalid
 * text reaches Postgres, which fails the query and logs an error for what is
 * really just a missing resource.
 */
const UUID_PARAMS = new Set([
  'id',
  'workspaceId',
  'classId',
  'studentId',
  'membershipId',
  'examId',
  'attemptId',
  'questionId',
  'assignmentId',
  'gameId'
]);

@Injectable()
export class UuidParamsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest();
    const sources: Array<Record<string, unknown>> = [request.params || {}, request.query || {}];
    for (const source of sources) {
      for (const [name, value] of Object.entries(source)) {
        if (UUID_PARAMS.has(name) && value != null && value !== '' && !isUuid(value)) {
          throw errors.notFound('شناسه ارسال‌شده معتبر نیست یا پیدا نشد.');
        }
      }
    }
    return next.handle();
  }
}
