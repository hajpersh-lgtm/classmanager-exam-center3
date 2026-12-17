import { ACCESS_COOKIE, envInt, ingressGuard } from './ingress';
import { isGamePackageUpload, isSupportUpload } from './body-parsers';

/**
 * Ingress guards for the other routes that accept a large body.
 *
 * The student-photo guard (`photo-ingress.ts`) covers the 14 MB JSON photo
 * route. Three more routes accept a body that is far larger than the general
 * 8 MB JSON cap, and their parsers — like every parser — run before the Nest
 * router and therefore before `SessionGuard`:
 *
 *  - `POST /api/v1/support/tickets` (24 MB, the ticket plus its images);
 *  - `POST /api/v1/support/tickets/:id/messages` (24 MB, a reply with images);
 *  - `POST /api/v1/admin/support/tickets/:id/messages` (same, admin inbox);
 *  - `POST /api/v1/workspaces/:workspaceId/game-packages` (26 MB raw file).
 *
 * Each family gets its own budgets, so a support flood cannot spend the game
 * upload window (and vice versa), and both are scoped to `POST` on exactly
 * those paths: a read of the same path is never charged, and no other route is
 * touched. The body limits themselves stay where they were, in the parser that
 * runs right after these checks.
 */

/** Support tickets and replies: a person writes a few of these a minute. */
export const SUPPORT_INGRESS_PER_MINUTE = 60;
export const SUPPORT_INGRESS_WINDOW_MS = 60 * 1000;
/**
 * A support body is buffered at up to 24 MB and then decoded (up to three 5 MB
 * images), so three at once bounds one process near 72 MB of buffered bodies
 * plus the image work.
 */
export const SUPPORT_INGRESS_CONCURRENT = 3;

/** Game package uploads: a teacher uploads a package once in a while. */
export const GAME_INGRESS_PER_MINUTE = 30;
export const GAME_INGRESS_WINDOW_MS = 60 * 1000;
/**
 * A package body is 26 MB raw and is then unpacked and validated, so only two
 * uploads are handled at once — the same memory bound the photo route uses.
 */
export const GAME_INGRESS_CONCURRENT = 2;

export interface BulkIngressOptions {
  perMinute?: number;
  windowMs?: number;
  concurrent?: number;
  cookieName?: string;
}

/** POST only: a read of the same path carries no body and is never charged. */
function isSupportPost(req: { method?: string; path?: string }): boolean {
  return req.method === 'POST' && isSupportUpload(req.path);
}

function isGamePackagePost(req: { method?: string; path?: string }): boolean {
  return req.method === 'POST' && isGamePackageUpload(req.path);
}

export function supportIngress(options: BulkIngressOptions = {}) {
  return ingressGuard({
    matches: isSupportPost,
    perMinute:
      options.perMinute === undefined ? envInt('SUPPORT_INGRESS_PER_MINUTE', SUPPORT_INGRESS_PER_MINUTE) : options.perMinute,
    windowMs: options.windowMs === undefined ? SUPPORT_INGRESS_WINDOW_MS : options.windowMs,
    concurrent:
      options.concurrent === undefined ? envInt('SUPPORT_INGRESS_CONCURRENT', SUPPORT_INGRESS_CONCURRENT) : options.concurrent,
    cookieName: options.cookieName || ACCESS_COOKIE,
    busyMessage: 'درخواست‌های هم‌زمان پشتیبانی زیاد است؛ کمی بعد دوباره تلاش کنید.'
  });
}

export function gamePackageIngress(options: BulkIngressOptions = {}) {
  return ingressGuard({
    matches: isGamePackagePost,
    perMinute:
      options.perMinute === undefined ? envInt('GAME_INGRESS_PER_MINUTE', GAME_INGRESS_PER_MINUTE) : options.perMinute,
    windowMs: options.windowMs === undefined ? GAME_INGRESS_WINDOW_MS : options.windowMs,
    concurrent:
      options.concurrent === undefined ? envInt('GAME_INGRESS_CONCURRENT', GAME_INGRESS_CONCURRENT) : options.concurrent,
    cookieName: options.cookieName || ACCESS_COOKIE,
    busyMessage: 'بارگذاری هم‌زمان بستهٔ بازی زیاد است؛ کمی بعد دوباره تلاش کنید.'
  });
}
