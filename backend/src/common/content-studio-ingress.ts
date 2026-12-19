import { ACCESS_COOKIE, envInt, ingressGuard } from './ingress';
import { isContentStudioUpload } from './body-parsers';

/**
 * Ingress guard for the Content Studio PDF upload routes.
 *
 * The upload body (base64 PDF, up to 28 MB) is parsed before SessionGuard, so
 * an anonymous client must be refused before a byte is buffered. The route is
 * super-admin-only anyway; this is the same cheap pre-check every large route
 * uses (credential presence, per-address rate, concurrency window).
 */
export const CONTENT_STUDIO_INGRESS_PER_MINUTE = 30;
export const CONTENT_STUDIO_INGRESS_WINDOW_MS = 60 * 1000;
export const CONTENT_STUDIO_INGRESS_CONCURRENT = 2;

export function contentStudioIngress(options: { perMinute?: number; windowMs?: number; concurrent?: number } = {}) {
  return ingressGuard({
    matches: (req) => isContentStudioUpload(req.path),
    perMinute:
      options.perMinute === undefined
        ? envInt('CONTENT_STUDIO_INGRESS_PER_MINUTE', CONTENT_STUDIO_INGRESS_PER_MINUTE)
        : options.perMinute,
    windowMs: options.windowMs === undefined ? CONTENT_STUDIO_INGRESS_WINDOW_MS : options.windowMs,
    concurrent:
      options.concurrent === undefined
        ? envInt('CONTENT_STUDIO_INGRESS_CONCURRENT', CONTENT_STUDIO_INGRESS_CONCURRENT)
        : options.concurrent,
    cookieName: ACCESS_COOKIE,
    busyMessage: 'پردازش هم‌زمان فایل‌های کتاب زیاد است؛ کمی بعد دوباره تلاش کنید.'
  });
}
