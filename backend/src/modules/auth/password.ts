import crypto from 'node:crypto';

/**
 * Password / PIN hashing.
 *
 * scrypt (N=2^15, r=8, p=1, 64-byte key) is used instead of Argon2id: it is a
 * memory-hard KDF built into Node, so deployments need no native build step.
 * Format: scrypt$N$r$p$salt$hash — parameters travel with the hash, so they can
 * be raised later without breaking existing accounts.
 */
const N = 1 << 15;
const R = 8;
const P = 1;
const KEYLEN = 64;

export function hashSecret(secret: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(secret.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: 128 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifySecret(secret: string, stored: string | null | undefined): boolean {
  if (!stored || !secret) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  const actual = crypto.scryptSync(secret.normalize('NFKC'), salt, expected.length, { N: n, r, p, maxmem: 256 * 1024 * 1024 });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/**
 * A real scrypt hash of a random secret. Sign-in paths verify against it when
 * the account does not exist, so an unknown email costs the same work as a
 * wrong password and response timing cannot be used to enumerate accounts.
 */
export const DUMMY_PASSWORD_HASH = hashSecret(crypto.randomBytes(24).toString('base64url'));

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Deterministic, low-entropy student code generator (no ambiguous characters). */
export function studentCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i += 1) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

export function pinValue(): string {
  return String(crypto.randomInt(100000, 1000000));
}
