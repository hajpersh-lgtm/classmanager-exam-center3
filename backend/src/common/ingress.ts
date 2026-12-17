import type { NextFunction, Request, Response } from 'express';
import { RateLimiter } from '../modules/auth/rate-limit';
import { ApiError, errors } from './errors';

/**
 * Shared ingress guard for the routes that accept a large body.
 *
 * A body parser has to run before the Nest router — and therefore before
 * `SessionGuard` — so without a guard an anonymous client can make the process
 * buffer a route's full body and pay for decoding it. Every such route mounts a
 * guard built here ahead of the parsers; it refuses a request on cheap facts
 * alone, before a byte of the body is read:
 *
 *  - more than `perMinute` requests from one address → 429 (charged first, so an
 *    anonymous flood spends the same budget as a signed-in client);
 *  - no credential at all (neither the httpOnly session cookie the browser
 *    client always sends nor a bearer token) → 401;
 *  - more than `concurrent` requests in flight → 429, which also bounds how much
 *    work and memory one process can be pushed into at once.
 *
 * A forged cookie or token still costs the attacker the per-address budget and
 * a slot in the concurrency window, and the real authentication still happens in
 * `SessionGuard`; the body limit itself is enforced by the parser that runs
 * right after this check.
 */
export const ACCESS_COOKIE = 'cmec_at';

export interface IngressGuardOptions {
  /**
   * Cheap route test. The guard is a no-op for anything it does not match, so
   * one guard can be mounted globally without touching another route.
   */
  matches: (req: Request) => boolean;
  /** Requests allowed from one address per window. */
  perMinute: number;
  windowMs?: number;
  /** Requests one process will handle at once. */
  concurrent: number;
  cookieName?: string;
  /** Message returned when the in-flight window is full. */
  busyMessage: string;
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
export function envInt(name: string, fallback: number): number {
  const raw = String(process.env[name] === undefined ? '' : process.env[name]).trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback;
}

export function ingressGuard(options: IngressGuardOptions) {
  const windowMs = options.windowMs === undefined ? 60 * 1000 : options.windowMs;
  const cookieName = options.cookieName || ACCESS_COOKIE;
  const limiter = new RateLimiter(options.perMinute, windowMs);
  let inFlight = 0;

  function refuse(res: Response, error: ApiError): void {
    // The API's own error shape, written before the Nest filter exists for this
    // request; no parser text and no stack trace reaches the client.
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
  }

  return function ingress(req: Request, res: Response, next: NextFunction): void {
    if (!options.matches(req)) return next();
    // The budget is charged first, so an anonymous flood spends it too instead
    // of being refused for free until the credential check passes.
    try {
      limiter.hit(String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'));
    } catch (error) {
      if (error instanceof ApiError) return refuse(res, error);
      throw error;
    }
    if (!hasCredential(req, cookieName)) return refuse(res, errors.unauthorized());

    if (inFlight >= options.concurrent) {
      return refuse(res, errors.rateLimited(options.busyMessage));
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
