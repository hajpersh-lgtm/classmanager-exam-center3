/*
 * Environment configuration. Every deployment-specific value comes from the
 * environment; nothing secret is ever read from the repository.
 */
import path from 'node:path';
import { APP_VERSION } from './version';
function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE } = process.env;
  if (!PGHOST || !PGUSER || !PGDATABASE) return '';
  const auth = PGPASSWORD
    ? `${encodeURIComponent(PGUSER)}:${encodeURIComponent(PGPASSWORD)}@`
    : `${encodeURIComponent(PGUSER)}@`;
  return `postgres://${auth}${PGHOST}:${PGPORT || 5432}/${PGDATABASE}`;
}
function resolveTokenCleanupMinutes(): number {
  const raw = process.env.GAME_CONTENT_TOKEN_CLEANUP_MINUTES;
  if (raw === undefined || raw.trim() === '') return 15;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 15;
}
export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  get isProd(): boolean { return process.env.NODE_ENV === 'production'; },
  port: Number(process.env.PORT || 4000),
  get databaseUrl(): string { return resolveDatabaseUrl(); },
  // Read at access time, like every other deployment value, so a boot check
  // sees the value the process actually runs with.
  get appOrigin(): string { return process.env.APP_ORIGIN || 'http://localhost:3000'; },
  accessTokenMinutes: Number(process.env.ACCESS_TOKEN_MINUTES || 30),
  refreshTokenDays: Number(process.env.REFRESH_TOKEN_DAYS || 30),
  /**
   * Session-cookie SameSite policy.
   *
   * `lax` is the default and the correct value for both shipped layouts: one
   * origin (page and API behind one nginx), and two subdomains
   * (`https://exam.xdars.ir` for the page, `https://api.exam.xdars.ir` for the
   * API). Two subdomains of one registrable domain are the *same site*, so a
   * `Lax` cookie is still sent on the API request; the differing subdomain is
   * not a reason to weaken the cookie. `none` is only for a genuinely
   * cross-site pair of domains: it disables the browser's SameSite barrier and
   * is therefore opt-in, never implied.
   */
  get cookieSameSite(): CookieSameSite {
    const value = String(process.env.COOKIE_SAMESITE || '').trim().toLowerCase();
    return value === 'none' || value === 'strict' ? value : 'lax';
  },
  trustProxy: process.env.TRUST_PROXY === '1',
  /**
   * Repository root the process reads `src/core/*` and `deploy/csp.js` from.
   * The image sets `/app`; a Passenger application runs from its own root.
   */
  get repoRoot(): string { return process.env.CMEC_REPO_ROOT || process.cwd(); },
  /**
   * Built page directory served by this same process.
   *
   * Empty (the default) keeps the API process API-only: nginx serves the page
   * in the shipped image. A host without a reverse proxy (cPanel/LiteSpeed with
   * a Passenger application) sets this to its built `public/` directory so the
   * page and the API stay on one origin.
   */
  get staticRoot(): string { return process.env.CMEC_STATIC_ROOT ? path.resolve(process.env.CMEC_STATIC_ROOT) : ''; },
  get superAdminBootstrapSecret(): string { return process.env.SUPER_ADMIN_BOOTSTRAP_SECRET || ''; },
  get nationalCodeHmacKey(): string { return process.env.NATIONAL_CODE_HMAC_KEY || ''; },
  get nationalCodeEncKey(): string { return process.env.NATIONAL_CODE_ENC_KEY || ''; },
  // Legacy student login is opt-in only during an explicitly controlled migration.
  get studentLegacyLogin(): boolean { return process.env.STUDENT_LEGACY_LOGIN === '1'; },
  version: APP_VERSION,
  apiVersion: 'v1',
  gameContentTokenCleanupMinutes: resolveTokenCleanupMinutes()
};
export const MIN_NATIONAL_CODE_KEY_LENGTH = 32;

export type CookieSameSite = 'lax' | 'strict' | 'none';

/**
 * Attributes shared by every session cookie.
 *
 * `SameSite=None` is only accepted by a browser when the cookie is also
 * `Secure`, so the two are decided together: a `none` cookie can never be
 * emitted without `Secure`. Production is HTTPS-only and always gets `Secure`.
 * No `domain` is ever returned, so the cookies stay host-only on the host that
 * set them (the API host) instead of leaking to every subdomain.
 */
export function cookiePolicy(sameSite: CookieSameSite, isProd: boolean): { sameSite: CookieSameSite; secure: boolean } {
  return { sameSite, secure: isProd || sameSite === 'none' };
}

/**
 * The browser origins the API accepts credentials from. In production the list
 * must be explicit HTTPS origins: the fallback (`http://localhost:3000`) is a
 * development default, and a wildcard combined with credentials would let any
 * site read a signed-in user's data.
 */
export function productionOriginProblem(appOrigin: string): string | null {
  const origins = String(appOrigin || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (!origins.length) return 'APP_ORIGIN must list the application origin in production.';
  for (const origin of origins) {
    if (origin.includes('*')) return 'APP_ORIGIN must not contain a wildcard in production.';
    if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(origin)) {
      return `APP_ORIGIN entry "${origin}" must be an https origin with no path or trailing slash.`;
    }
  }
  return null;
}

export function assertConfig() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not configured. See backend/.env.example.');
  if (!config.isProd) return;
  const keys: Array<[string, string]> = [
    ['NATIONAL_CODE_HMAC_KEY', config.nationalCodeHmacKey],
    ['NATIONAL_CODE_ENC_KEY', config.nationalCodeEncKey]
  ];
  for (const [name, value] of keys) {
    if (value.trim().length < MIN_NATIONAL_CODE_KEY_LENGTH) {
      throw new Error(`${name} must be set to at least ${MIN_NATIONAL_CODE_KEY_LENGTH} characters in production. See docs/ENVIRONMENT-VARIABLES.md.`);
    }
  }
  const originProblem = productionOriginProblem(config.appOrigin);
  if (originProblem) throw new Error(`${originProblem} See docs/ENVIRONMENT-VARIABLES.md.`);
  // Two subdomains of one domain (exam.xdars.ir / api.exam.xdars.ir) are the
  // same site and keep `lax`. `none` is only right for a genuinely cross-site
  // page/API pair, so it is recorded loudly: it is a deliberate weakening.
  if (config.cookieSameSite === 'none') {
    // eslint-disable-next-line no-console
    console.warn('[security] COOKIE_SAMESITE=none: session cookies are sent cross-site. Two subdomains of one domain do not need this; keep the default lax unless the page and API are genuinely cross-site.');
  }
  // The legacy username sign-in is a migration switch, never a production
  // default. It keeps working when an operator opts in explicitly, but the
  // decision is recorded loudly so it cannot be forgotten.
  if (config.studentLegacyLogin) {
    // eslint-disable-next-line no-console
    console.warn('[security] STUDENT_LEGACY_LOGIN=1: the legacy student sign-in is enabled. Turn it off once every account has a national code.');
  }
}
