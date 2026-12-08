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
    .filter(Boolean);
}

export function corsOptions(): CorsOptions {
  const origins = parseOrigins(config.appOrigin);
  return {
    origin: origins.length ? origins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ALLOWED_HEADERS
  };
}

/**
 * Origin check for state-changing requests.
 *
 * CORS only stops a browser from *reading* a cross-site response; it does not
 * stop the request from being sent. The session cookie is SameSite=Lax, and
 * every mutating request also needs the double-submit CSRF token, but a
 * browser-supplied Origin that is not the application is refused here as a
 * third, independent layer.
 *
 * A request without an Origin header (curl, a server-to-server call, a
 * same-origin form in a very old browser) is not a browser cross-site request
 * and is left to the CSRF token check.
 */
export function isAllowedOrigin(origin: string | undefined | null, appOrigin: string): boolean {
  if (!origin) return true;
  return parseOrigins(appOrigin).includes(String(origin));
}

export function originGuard() {
  return (req: any, res: any, next: any) => {
    const method = String(req.method || '').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return next();
    if (isAllowedOrigin(req.headers.origin, config.appOrigin)) return next();
    res.status(403).json({
      error: { code: 'FORBIDDEN', message: 'مبدأ درخواست مجاز نیست.' }
    });
    return undefined;
  };
}
