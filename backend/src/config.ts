/*
 * Environment configuration. Every deployment-specific value comes from the
 * environment; nothing secret is ever read from the repository.
 */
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
  appOrigin: process.env.APP_ORIGIN || 'http://localhost:3000',
  accessTokenMinutes: Number(process.env.ACCESS_TOKEN_MINUTES || 30),
  refreshTokenDays: Number(process.env.REFRESH_TOKEN_DAYS || 30),
  trustProxy: process.env.TRUST_PROXY === '1',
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
}
