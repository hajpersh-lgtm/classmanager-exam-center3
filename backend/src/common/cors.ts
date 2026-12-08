import { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { config } from '../config';

/**
 * Headers the browser is allowed to send to the API.
 *
 * HTML5 game uploads post the raw file and carry its name in `X-File-Name`, so
 * that header has to survive the CORS preflight when the frontend and the API
 * are served from different origins (APP_ORIGIN).
 */
export const ALLOWED_HEADERS = ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-File-Name'];

/**
 * One CORS policy for the application and the test server, so the preflight a
 * browser performs is the same one the tests exercise.
 *
 * Only the origins listed in APP_ORIGIN (comma separated) are allowed; an empty
 * list disables cross-origin access instead of falling back to a wildcard.
 */
export function parseOrigins(appOrigin: string): string[] {
  return String(appOrigin || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    // A wildcard is never a credentialed origin: echoing it back with
    // `Access-Control-Allow-Credentials: true` would let any site read a
    // signed-in user's response. It is dropped, never widened into a grant.
    .filter((origin) => !origin.includes('*'));
}

export function corsOptions(): CorsOptions {
  const origins = parseOrigins(config.appOrigin);
  return {
    origin: origins.length ? origins : false,
    // Credentials only alongside an explicit allowlist; an empty (or
    // wildcard-only) list grants nothing at all.
    credentials: origins.length > 0,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ALLOWED_HEADERS
  };
}

/**
 * Origin check for state-changing requests.
 *
 * CORS only stops a browser from *reading* a cross-site response; it does not
 * stop the request from being sent. The session cookie is SameSite=Lax, and
 * every cookie-authenticated write also needs the double-submit CSRF token, but
 * a browser-declared origin that is not the application is refused here as a
 * third, independent layer.
 */
export function isAllowedOrigin(origin: string | undefined | null, appOrigin: string): boolean {
  if (!origin) return true;
  return parseOrigins(appOrigin).includes(String(origin));
}

const MUTATING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const ACCESS_COOKIE = 'cmec_at';

/**
 * The origin the browser is actually on: `Origin` when present, otherwise the
 * origin of `Referer`. Some browsers and proxies omit `Origin` on a same-origin
 * form post; the referrer carries the same information there.
 */
export function originOf(headers: any): string | undefined {
  const origin = headers && headers.origin;
  if (origin) return String(origin);
  const referer = headers && (headers.referer || headers.referrer);
  if (!referer) return undefined;
  try {
    return new URL(String(referer)).origin;
  } catch {
    return undefined;
  }
}

export type OriginProblem = 'foreign' | 'missing' | null;

/**
 * Why a state-changing request may not be accepted, or `null` when it is fine.
 *
 * - A `Bearer` token is an API client, not a browser riding a session cookie,
 *   so it carries no browser origin and is left to the token check.
 * - A request that presents the access cookie must come from an allowed origin
 *   (Origin, or Referer as its fallback); a foreign origin is refused, and so
 *   is a cookie write with neither header, because no browser omits both.
 * - A cookie-less request (sign-in, refresh, registration) still may not come
 *   from a foreign browser origin, which would be a login-CSRF attempt.
 */
export function requestOriginProblem(req: any, appOrigin: string): OriginProblem {
  const method = String((req && req.method) || '').toUpperCase();
  if (!MUTATING_METHODS.includes(method)) return null;
  const authorization = String((req.headers && req.headers.authorization) || '');
  if (authorization.startsWith('Bearer ')) return null;
  const origin = originOf(req.headers);
  if (!origin) {
    const hasSessionCookie = Boolean(req.cookies && req.cookies[ACCESS_COOKIE]);
    return hasSessionCookie ? 'missing' : null;
  }
  return isAllowedOrigin(origin, appOrigin) ? null : 'foreign';
}

export function originGuard() {
  return (req: any, res: any, next: any) => {
    const problem = requestOriginProblem(req, config.appOrigin);
    if (!problem) return next();
    res.status(403).json({
      error: {
        code: 'FORBIDDEN',
        message: problem === 'missing'
          ? 'درخواست تغییردهنده وضعیت باید از مبدأ برنامه ارسال شود.'
          : 'مبدأ درخواست مجاز نیست.'
      }
    });
    return undefined;
  };
}
