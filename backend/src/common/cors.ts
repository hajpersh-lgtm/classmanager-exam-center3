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
export function corsOptions(): CorsOptions {
  const origins = config.appOrigin
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    origin: origins.length ? origins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ALLOWED_HEADERS
  };
}
