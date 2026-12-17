import type { NextFunction, Request, Response } from 'express';
import { RateLimiter } from '../modules/auth/rate-limit';
import { ApiError, errors } from './errors';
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
 * This middleware is mounted ahead of the body parsers and refuses a request on
 * cheap facts alone, before a byte of the body is read:
 *
 *  - more than `perMinute` uploads from one address → 429 (charged first, so an
 *    anonymous flood spends the same budget as a signed-in client);
 *  - no credential at all (neither the httpOnly session cookie the browser
 *    client always sends nor a bearer token) → 401;
 *  - more than `concurrent` uploads in flight → 429, which also bounds how much
 *    Sharp work and memory one process can be pushed into at once.
 *
 * A forged cookie or token still costs the attacker the per-address budget and
 * a slot in the concurrency window, and the real authentication still happens in
 * `SessionGuard`; the body limit itself is enforced by the parser that runs
 * right after this check.
 */
const ACCESS_COOKIE = 'cmec_at';

/** Uploads allowed from one address per window. */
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

function hasCookie(header: string | undefined, name: string): boolean {
  if (!header) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|;\\s*)' + escaped + '=').test(String(header));
}

/** True when the request carries any credential at all — cookie or bearer. */
function hasCredential(req: Request, cookieName: string): boolean {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ') && header.slice(7).trim()) return true;
  return hasCookie(req.headers.cookie, cookieName);
}

/** A positive integer from the environment, or the fallback. */
function envInt(name: string, fallback: number): number {
  const raw = String(process.env[name] === undefined ? '' : process.env[name]).trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback;
}

export function photoIngress(options: PhotoIngressOptions = {}) {
  const perMinute = options.perMinute === undefined ? envInt('PHOTO_INGRESS_PER_MINUTE', PHOTO_INGRESS_PER_MINUTE) : options.perMinute;
  const windowMs = options.windowMs === undefined ? PHOTO_INGRESS_WINDOW_MS : options.windowMs;
  const concurrent = options.concurrent === undefined ? envInt('PHOTO_INGRESS_CONCURRENT', PHOTO_INGRESS_CONCURRENT) : options.concurrent;
  const cookieName = options.cookieName || ACCESS_COOKIE;
  const limiter = new RateLimiter(perMinute, windowMs);
  let inFlight = 0;

  function refuse(res: Response, error: ApiError): void {
    // The API's own error shape, written before the Nest filter exists for this
    // request; no parser text and no stack trace reaches the client.
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
  }

  return function photoIngressGuard(req: Request, res: Response, next: NextFunction): void {
    if (!isStudentPhotoUpload(req.path)) return next();
    // The budget is charged first, so an anonymous flood spends it too instead
    // of being refused for free until the credential check passes.
    try {
      limiter.hit(String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'));
    } catch (error) {
      if (error instanceof ApiError) return refuse(res, error);
      throw error;
    }
    if (!hasCredential(req, cookieName)) return refuse(res, errors.unauthorized());

    if (inFlight >= concurrent) {
      return refuse(res, errors.rateLimited('پردازش عکس‌های هم‌زمان زیاد است؛ کمی بعد دوباره تلاش کنید.'));
    }
    inFlight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight -= 1;
    };
    // A finished or aborted request frees its slot either way, so one dropped
    // connection can never shrink the window for good.
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}
