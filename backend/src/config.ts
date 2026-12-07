/*
 * Environment configuration. Every deployment-specific value comes from the
 * environment; nothing secret is ever read from the repository.
 */
import { APP_VERSION } from './version';
/**
 * A single connection string is preferred, but standard PG* variables are also
 * supported so a deployment can inject the password without embedding it in a
 * URL (and so orchestrators can keep credentials in their own secret store).
 */
function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE } = process.env;
  if (!PGHOST || !PGUSER || !PGDATABASE) return '';
  const auth = PGPASSWORD
    ? `${encodeURIComponent(PGUSER)}:${encodeURIComponent(PGPASSWORD)}@`
    : `${encodeURIComponent(PGUSER)}@`;
  return `postgres://${auth}${PGHOST}:${PGPORT || 5432}/${PGDATABASE}`;
}

/** Expired HTML5 game content tokens are removed every N minutes; 0 disables. */
function resolveTokenCleanupMinutes(): number {
  const raw = process.env.GAME_CONTENT_TOKEN_CLEANUP_MINUTES;
  if (raw === undefined || raw.trim() === '') return 15;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 15;
}

export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT || 4000),
  // Resolved on read: the integration tests point DATABASE_URL at their own
  // database after this module is loaded, so the value must not be frozen here.
  get databaseUrl(): string {
    return resolveDatabaseUrl();
  },
  appOrigin: process.env.APP_ORIGIN || 'http://localhost:3000',
  accessTokenMinutes: Number(process.env.ACCESS_TOKEN_MINUTES || 30),
  refreshTokenDays: Number(process.env.REFRESH_TOKEN_DAYS || 30),
  trustProxy: process.env.TRUST_PROXY === '1',
  // Read on access: the integration suite sets the secret after the module is
  // loaded, and a deployment may rotate it without a code change.
  get superAdminBootstrapSecret(): string {
    return process.env.SUPER_ADMIN_BOOTSTRAP_SECRET || '';
  },
  // Keyed lookup for national codes. Read on access so a deployment can rotate
  // the key without a code change; both stay in the server secret store.
  get nationalCodeHmacKey(): string {
    return process.env.NATIONAL_CODE_HMAC_KEY || '';
  },
  get nationalCodeEncKey(): string {
    return process.env.NATIONAL_CODE_ENC_KEY || '';
  },
  /**
   * Temporary migration switch. While "1" (the default during the transition),
   * the previous username + password sign-in keeps working for students who
   * have not registered a national code yet. Set to "0" once every account is
   * migrated; the national-code flow is always enabled.
   */
  get studentLegacyLogin(): boolean {
    return (process.env.STUDENT_LEGACY_LOGIN || '1') !== '0';
  },
  version: APP_VERSION,
  apiVersion: 'v1',
  gameContentTokenCleanupMinutes: resolveTokenCleanupMinutes()
};

export function assertConfig() {
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is not configured. See backend/.env.example.');
  }
}
