import { ACCESS_COOKIE, envInt, ingressGuard } from './ingress';
import { isCmqSourceUpload } from './body-parsers';

/**
 * Ingress guard for the CMQ source-document upload.
 *
 * The body (a base64 PDF, up to 28 MB once encoded) is parsed before
 * SessionGuard runs, so an anonymous client must be refused before a byte is
 * buffered — the same cheap pre-check every large route uses: credential
 * presence, per-address rate and a concurrency window.
 */
export const CMQ_SOURCE_INGRESS_PER_MINUTE = 20;
export const CMQ_SOURCE_INGRESS_WINDOW_MS = 60 * 1000;
export const CMQ_SOURCE_INGRESS_CONCURRENT = 2;

export function cmqSourceIngress(options: { perMinute?: number; windowMs?: number; concurrent?: number } = {}) {
  return ingressGuard({
    matches: (req) => isCmqSourceUpload(req.path),
    perMinute:
      options.perMinute === undefined
        ? envInt('CMQ_SOURCE_INGRESS_PER_MINUTE', CMQ_SOURCE_INGRESS_PER_MINUTE)
        : options.perMinute,
    windowMs: options.windowMs === undefined ? CMQ_SOURCE_INGRESS_WINDOW_MS : options.windowMs,
    concurrent:
      options.concurrent === undefined
        ? envInt('CMQ_SOURCE_INGRESS_CONCURRENT', CMQ_SOURCE_INGRESS_CONCURRENT)
        : options.concurrent,
    cookieName: ACCESS_COOKIE,
    busyMessage: 'استخراج متن سند منبع در حال انجام است؛ کمی بعد دوباره تلاش کنید.'
  });
}
