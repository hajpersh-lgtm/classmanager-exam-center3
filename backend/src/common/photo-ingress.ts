import { ACCESS_COOKIE, envInt, ingressGuard } from './ingress';
import { isStudentPhotoUpload } from './body-parsers';

/**
 * Ingress guard for the student-photo route.
 *
 * `PUT /api/v1/students/:studentId/photo` is the one route that accepts a large
 * JSON body (14 MB, two base64 images). The body parser has to run before the
 * Nest router — and therefore before `SessionGuard` — so without this guard an
 * anonymous client could make the process buffer ~14 MB per request and pay the
 * Sharp decode for it.
 *
 * The checks themselves live in `ingress.ts`, shared with the other large
 * routes; this module keeps the photo route's own budgets. It matches on the
 * path alone (every method), exactly as the parser below it does, so no method
 * can reach the 14 MB parser without passing the guard.
 */
export const PHOTO_INGRESS_PER_MINUTE = 60;
export const PHOTO_INGRESS_WINDOW_MS = 60 * 1000;
/**
 * Uploads one process will process at once.
 *
 * A stored photo is decoded at up to PHOTO_MAX_PIXELS (40 MP ≈ 160 MB as RGB),
 * so the in-flight window is the process's memory bound as much as its CPU
 * bound: two at a time keeps the worst case near 320 MB while a school-sized
 * deployment never notices the queue.
 */
export const PHOTO_INGRESS_CONCURRENT = 2;

export interface PhotoIngressOptions {
  perMinute?: number;
  windowMs?: number;
  concurrent?: number;
  cookieName?: string;
}

export function photoIngress(options: PhotoIngressOptions = {}) {
  return ingressGuard({
    matches: (req) => isStudentPhotoUpload(req.path),
    perMinute: options.perMinute === undefined ? envInt('PHOTO_INGRESS_PER_MINUTE', PHOTO_INGRESS_PER_MINUTE) : options.perMinute,
    windowMs: options.windowMs === undefined ? PHOTO_INGRESS_WINDOW_MS : options.windowMs,
    concurrent: options.concurrent === undefined ? envInt('PHOTO_INGRESS_CONCURRENT', PHOTO_INGRESS_CONCURRENT) : options.concurrent,
    cookieName: options.cookieName || ACCESS_COOKIE,
    busyMessage: 'پردازش عکس‌های هم‌زمان زیاد است؛ کمی بعد دوباره تلاش کنید.'
  });
}
