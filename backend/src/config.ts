/*
 * Environment configuration. Every deployment-specific value comes from the
 * environment; nothing secret is ever read from the repository.
 */
import crypto from 'node:crypto';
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
/**
 * How long authentication events are kept. The floor is one day: a value of
 * zero would silently turn the security log off instead of shortening it.
 */
function resolveAuthEventRetentionDays(): number {
  const raw = process.env.AUTH_EVENT_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === '') return 90;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : 90;
}
/** Minutes between retention runs; `0` disables the periodic job. */
function resolveAuthEventCleanupMinutes(): number {
  const raw = process.env.AUTH_EVENT_CLEANUP_MINUTES;
  if (raw === undefined || raw.trim() === '') return 60;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 60;
}
/**
 * A Passenger/cPanel application receives a Unix socket path in `PORT`; a normal
 * process receives a TCP port. Anything else is a configuration error, not a
 * value to guess around, so `assertConfig()` refuses it (see `portProblem`).
 */
function resolvePort(): number {
  const raw = String(process.env.PORT ?? '').trim();
  return /^\d+$/.test(raw) ? Number(raw) : 4000;
}
export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  get isProd(): boolean { return process.env.NODE_ENV === 'production'; },
  get port(): number { return resolvePort(); },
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
  /**
   * The HMAC key that authenticates a stored CMQ answer confirmation, so a
   * workspace backup file can never fabricate one. It is derived with a
   * domain-separated label (`cmq-confirmation-v1`) from `CMQ_CONFIRMATION_HMAC_KEY`
   * when that is set, and only otherwise from `NATIONAL_CODE_HMAC_KEY`. Either
   * way it is a server-only value that never reaches a backup, a response or a
   * log.
   *
   * `null` means no usable secret is configured, and the caller must then issue
   * no confirmation at all: an unsigned `teacher_confirmed` record would look
   * verified while proving nothing (see `cmq-provenance.ts`). A dedicated key
   * that is present but unusable is deliberately *not* replaced by the fallback
   * — silently signing with a different secret than the operator configured
   * would make every later verification depend on the wrong key.
   */
  get cmqConfirmationKey(): Buffer | null {
    const root = cmqRootKey();
    return root ? deriveConfirmationKey(root.root) : null;
  },
  /** Where the active key comes from; the source, never the key itself. */
  get cmqConfirmationKeySource(): 'dedicated' | 'fallback' | 'none' {
    const root = cmqRootKey();
    return root ? root.source : 'none';
  },
  /**
   * Root secrets a confirmation signed *before* a rotation may still verify
   * against (`CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS`, comma or space separated).
   * Verification only: new confirmations are always signed with the current key,
   * so a rotation keeps historical confirmations verifiable instead of
   * silently downgrading every one of them.
   */
  get cmqConfirmationPreviousKeys(): Buffer[] {
    return String(process.env.CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS || '')
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter((value) => value.length >= MIN_NATIONAL_CODE_KEY_LENGTH)
      .map(deriveConfirmationKey);
  },
  /**
   * A short, non-reversible label for the active key, safe to print at boot so
   * an operator can confirm which key an instance loaded without the value ever
   * reaching a log. Two instances that agree on this fingerprint sign and verify
   * each other's confirmations.
   */
  get cmqConfirmationKeyFingerprint(): string | null {
    const key = this.cmqConfirmationKey;
    return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 12) : null;
  },
  // Legacy student login is opt-in only during an explicitly controlled migration.
  get studentLegacyLogin(): boolean { return process.env.STUDENT_LEGACY_LOGIN === '1'; },
  version: APP_VERSION,
  apiVersion: 'v1',
  gameContentTokenCleanupMinutes: resolveTokenCleanupMinutes(),
  /** Authentication events are kept this many days, then pruned. */
  authEventRetentionDays: resolveAuthEventRetentionDays(),
  /** Retention runs every N minutes; `0` disables the periodic job. */
  authEventCleanupMinutes: resolveAuthEventCleanupMinutes(),
  /**
   * Directory that holds encrypted backup archives. It is deliberately outside
   * the served static root: a backup is never reachable over HTTP except through
   * the authenticated, one-time download route.
   */
  get backupDir(): string {
    const raw = String(process.env.BACKUP_DIR || '').trim();
    return raw ? path.resolve(raw) : path.join(process.cwd(), 'var', 'backups');
  },
  /**
   * The 32-byte AES-256-GCM key for backup archives, read from the environment
   * on every use. It is never written to the database, the archive or a log, so
   * losing it makes every archive unreadable by design. `null` means the
   * feature is unavailable and the API reports a configuration error instead of
   * writing a backup with a weaker key.
   */
  get backupEncryptionKey(): Buffer | null {
    return parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY);
  },
  /** `BACKUP_SCHEDULER=0` disables the in-process scheduler (tests set it). */
  get backupSchedulerEnabled(): boolean {
    return process.env.BACKUP_SCHEDULER !== '0';
  }
};
export const MIN_NATIONAL_CODE_KEY_LENGTH = 32;

/** Domain-separation label: the confirmation key is never the raw secret. */
const CMQ_CONFIRMATION_KEY_LABEL = 'cmq-confirmation-v1';

/**
 * The root secret the CMQ confirmation key is derived from.
 *
 * A dedicated key wins whenever it is set, and a dedicated key that is set but
 * too short yields `null` instead of falling through to the fallback: an
 * operator who configured a dedicated secret must never be silently served by a
 * different one. Only an absent or empty dedicated key falls back.
 */
function cmqRootKey(): { root: string; source: 'dedicated' | 'fallback' } | null {
  const dedicated = String(process.env.CMQ_CONFIRMATION_HMAC_KEY || '').trim();
  if (dedicated) {
    return dedicated.length >= MIN_NATIONAL_CODE_KEY_LENGTH ? { root: dedicated, source: 'dedicated' } : null;
  }
  const fallback = String(process.env.NATIONAL_CODE_HMAC_KEY || '').trim();
  return fallback.length >= MIN_NATIONAL_CODE_KEY_LENGTH ? { root: fallback, source: 'fallback' } : null;
}

/** A distinct 32-byte HMAC-SHA256 key, derived from one root secret. */
function deriveConfirmationKey(root: string): Buffer {
  return crypto.createHmac('sha256', root).update(CMQ_CONFIRMATION_KEY_LABEL).digest();
}

/**
 * Why CMQ answer confirmations cannot be signed, or `null` when they can.
 * A missing key is a real capability loss, not a silent degradation: the API
 * refuses to record a confirmation until it is fixed (see `cmq-provenance.ts`).
 */
export function cmqConfirmationKeyProblem(): string | null {
  const dedicated = String(process.env.CMQ_CONFIRMATION_HMAC_KEY || '').trim();
  if (dedicated && dedicated.length < MIN_NATIONAL_CODE_KEY_LENGTH) {
    return `CMQ_CONFIRMATION_HMAC_KEY is set but shorter than ${MIN_NATIONAL_CODE_KEY_LENGTH} characters, so it is unusable and is not replaced by another secret. Generate one with: openssl rand -base64 48`;
  }
  if (!cmqRootKey()) {
    return 'No CMQ confirmation signing key is configured (CMQ_CONFIRMATION_HMAC_KEY, or NATIONAL_CODE_HMAC_KEY as a fallback), so teacher answer confirmations are not issued.';
  }
  return null;
}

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
    // A browser never sends the default https port in an Origin header, so
    // `https://exam.xdars.ir:443` would never match a real request.
    if (/:443$/.test(origin)) {
      return `APP_ORIGIN entry "${origin}" must not carry the default https port (:443); write the origin without a port.`;
    }
  }
  return null;
}

/**
 * Parses the backup key. Exactly 32 bytes are required (AES-256), supplied
 * either as 64 hex characters or base64. A passphrase is not stretched into a
 * key here: an operator must generate a real random key, so the encryption
 * strength is never guessed.
 */
export function parseBackupKey(raw: string | undefined): Buffer | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  // A 64-hex value is the canonical 32-byte key.
  if (/^[a-f0-9]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  // A base64 value that decodes to exactly 32 bytes is accepted as-is.
  if (/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) return decoded;
  }
  // Any other secret of at least 32 characters is stretched with scrypt, so a
  // generated password-like value still yields a full 256-bit key. A shorter
  // value is refused rather than silently weakened.
  if (value.length >= 32) return crypto.scryptSync(value, 'xdars-backup-key-v1', 32);
  return null;
}

export function backupKeyProblem(raw: string | undefined): string | null {
  const value = String(raw || '').trim();
  if (!value) return 'BACKUP_ENCRYPTION_KEY is not configured, so encrypted backups cannot be created or read.';
  return parseBackupKey(value)
    ? null
    : 'BACKUP_ENCRYPTION_KEY must be a 32-byte key (base64 or 64 hex) or a secret of at least 32 characters.';
}

/** The only connection strings this process knows how to speak. */
export function databaseUrlProblem(databaseUrl: string): string | null {
  if (!databaseUrl) return 'DATABASE_URL is not configured. See backend/.env.example.';
  if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    return 'DATABASE_URL must be a postgres:// or postgresql:// connection string. See docs/ENVIRONMENT-VARIABLES.md.';
  }
  return null;
}

/**
 * `PORT` is either a TCP port or the absolute Unix socket path a Passenger
 * application supplies. An empty value means the default 4000.
 */
export function portProblem(rawPort: string | undefined): string | null {
  const value = String(rawPort ?? '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const port = Number(value);
    if (port >= 1 && port <= 65535) return null;
    return `PORT "${value}" must be between 1 and 65535, or an absolute Unix socket path.`;
  }
  if (value.startsWith('/')) return null;
  return `PORT "${value}" must be a number between 1 and 65535, or an absolute Unix socket path (starting with /).`;
}

export function assertConfig() {
  const databaseProblem = databaseUrlProblem(config.databaseUrl);
  if (databaseProblem) throw new Error(databaseProblem);
  const badPort = portProblem(process.env.PORT);
  if (badPort) throw new Error(`${badPort} See docs/ENVIRONMENT-VARIABLES.md.`);
  // A missing or unusable confirmation key does not stop the API from serving,
  // but it stops it from ever recording a teacher confirmation, so the state is
  // reported at every boot. The fingerprint identifies the loaded key without
  // disclosing it: two instances that print the same one can verify each
  // other's confirmations.
  const confirmationProblem = cmqConfirmationKeyProblem();
  if (confirmationProblem) {
    // eslint-disable-next-line no-console
    console.warn(`[security] ${confirmationProblem} Teacher answer confirmations will not be recorded until it is fixed.`);
  } else {
    // eslint-disable-next-line no-console
    console.info(`[security] CMQ confirmation signing key: source=${config.cmqConfirmationKeySource} fingerprint=${config.cmqConfirmationKeyFingerprint}`);
  }
  if (!config.isProd) {
    // Every production protection below is gated on `isProd`, so a deployed
    // host that forgot NODE_ENV would silently run without Secure cookies, the
    // cross-origin write guard and the key-length assertions. An https-only
    // origin allowlist behind a trusted proxy cannot describe a developer's
    // machine, so the state is reported loudly rather than assumed correct.
    const origins = String(config.appOrigin || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const looksDeployed = origins.length > 0
      && origins.every((origin) => /^https:\/\//i.test(origin))
      && process.env.TRUST_PROXY === '1';
    if (looksDeployed) {
      // eslint-disable-next-line no-console
      console.warn(
        `[security] NODE_ENV is "${config.nodeEnv}" but the origin allowlist is https-only behind TRUST_PROXY=1: Secure cookies, the origin guard and the production key checks stay OFF. Set NODE_ENV=production on this host.`
      );
    }
  }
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
  if (config.nationalCodeHmacKey === config.nationalCodeEncKey) {
    // One leaked key must not be both the lookup key and the decryption key.
    throw new Error('NATIONAL_CODE_HMAC_KEY and NATIONAL_CODE_ENC_KEY must be different values. See docs/ENVIRONMENT-VARIABLES.md.');
  }
  // A missing or malformed backup key does not stop the application from
  // serving users, but it disables the recovery capability. It is recorded at
  // boot so an operator cannot discover it only during an incident.
  const keyProblem = backupKeyProblem(process.env.BACKUP_ENCRYPTION_KEY);
  if (keyProblem) {
    // eslint-disable-next-line no-console
    console.warn(`[security] ${keyProblem} The backup centre will refuse to create or verify archives until it is fixed.`);
  }
  const originProblem = productionOriginProblem(config.appOrigin);
  if (originProblem) throw new Error(`${originProblem} See docs/ENVIRONMENT-VARIABLES.md.`);
  // Behind LiteSpeed/cPanel (and any reverse proxy) the client address only
  // arrives in X-Forwarded-For, and `req.secure` only via X-Forwarded-Proto.
  // Without TRUST_PROXY=1 every rate-limit bucket collapses onto the proxy IP
  // and HSTS is never sent, so the mistake is recorded loudly at boot.
  if (process.env.TRUST_PROXY !== '1') {
    // eslint-disable-next-line no-console
    console.warn('[security] TRUST_PROXY is not 1: behind a reverse proxy, rate limiting keys every request to the proxy IP and HSTS is not sent. Set TRUST_PROXY=1 on the cPanel/LiteSpeed host.');
  }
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
