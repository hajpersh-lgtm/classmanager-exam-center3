import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { ApiError } from '../../common/errors';
import { PlatformSettingsService } from './platform-settings.service';

/**
 * Emergency maintenance mode.
 *
 * When `maintenance.enabled` is on, every state-changing request is refused
 * before it reaches a controller. Reads stay available (a teacher can still see
 * their data), and the administrator panel and authentication routes stay open
 * so the operator can turn maintenance off and sign in.
 *
 * The check is in the API process, not in the browser, so a client that ignores
 * the panel is refused exactly like the UI.
 */
@Injectable()
export class MaintenanceInterceptor implements NestInterceptor {
  private static readonly ALLOWED_PREFIXES = ['/api/v1/admin', '/api/v1/auth', '/api/v1/health', '/health'];

  constructor(private readonly settings: PlatformSettingsService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req: any = context.switchToHttp().getRequest();
    const method = String(req?.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next.handle();

    const path = String(req?.originalUrl || req?.url || '').split('?')[0];
    if (MaintenanceInterceptor.ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) return next.handle();

    if (await this.settings.get<boolean>('maintenance.enabled')) {
      throw new ApiError(
        'MAINTENANCE_MODE',
        'سامانه در حال به‌روزرسانی است. لطفاً کمی بعد دوباره تلاش کنید.',
        503
      );
    }
    return next.handle();
  }
}
