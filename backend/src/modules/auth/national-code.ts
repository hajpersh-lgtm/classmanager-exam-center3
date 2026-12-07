import crypto from 'node:crypto';
import { config, MIN_NATIONAL_CODE_KEY_LENGTH } from '../../config';
import { errors } from '../../common/errors';

/**
 * National code handling for the global student identity.
 *
 * The raw national code is never stored. Lookup and uniqueness use an HMAC
 * (deterministic, keyed, useless without the server key); the displayable value
 * is kept only as AES-256-GCM ciphertext and shown masked. Both keys live in
 * the server's secret store, never in the repository.
 */

const PERSIAN_DIGITS = /[\u06F0-\u06F9]/g;
const ARABIC_DIGITS = /[\u0660-\u0669]/g;

/** Persian/Arabic digits become ASCII; separators a human might type are removed. */
export function normalizeNationalCode(input: unknown): string {
  return String(input == null ? '' : input)
    .replace(PERSIAN_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(ARABIC_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\s\u200c\u200f\u200e-]/g, '');
}

/**
 * Iranian national code validation: exactly ten digits, not a repeated digit,
 * and the check digit must match the weighted sum rule.
 */
export function isValidNationalCode(input: unknown): boolean {
  const code = normalizeNationalCode(input);
  if (!/^\d{10}$/.test(code)) return false;
  if (/^(\d)\1{9}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(code[i]) * (10 - i);
  const remainder = sum % 11;
  const check = Number(code[9]);
  return remainder < 2 ? check === remainder : check === 11 - remainder;
}

/** Validates and returns the normalized ten-digit code, or throws a 422. */
export function assertNationalCode(input: unknown): string {
  const code = normalizeNationalCode(input);
  if (!code) throw errors.validation('کد ملی را وارد کنید.');
  if (!/^\d{10}$/.test(code) || !isValidNationalCode(code)) {
    throw errors.validation('کد ملی وارد‌شده معتبر نیست.');
  }
  return code;
}

function hmacKey(): string {
  const key = config.nationalCodeHmacKey;
  if (!key || key.length < MIN_NATIONAL_CODE_KEY_LENGTH) {
    throw new Error(
      `NATIONAL_CODE_HMAC_KEY is not configured (minimum ${MIN_NATIONAL_CODE_KEY_LENGTH} characters).`
    );
  }
  return key;
}

function encryptionKey(): Buffer {
  const key = config.nationalCodeEncKey;
  if (!key || key.length < MIN_NATIONAL_CODE_KEY_LENGTH) {
    throw new Error(
      `NATIONAL_CODE_ENC_KEY is not configured (minimum ${MIN_NATIONAL_CODE_KEY_LENGTH} characters).`
    );
  }
  // Any sufficiently long secret derives the required 32-byte AES key.
  return crypto.createHash('sha256').update(key).digest();
}

export function nationalCodeHmac(input: unknown): string {
  return crypto.createHmac('sha256', hmacKey()).update(normalizeNationalCode(input)).digest('hex');
}

/** AES-256-GCM ciphertext: v1:<iv>:<tag>:<ciphertext>, all base64. */
export function encryptNationalCode(input: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(normalizeNationalCode(input), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(':');
}

export function decryptNationalCode(payload: string | null | undefined): string {
  if (!payload) return '';
  const [version, ivText, tagText, dataText] = String(payload).split(':');
  if (version !== 'v1' || !ivText || !tagText || !dataText) return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivText, 'base64'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64')), decipher.final()]).toString('utf8');
  } catch (error) {
    return '';
  }
}

/** Only the last four digits may ever reach the interface. */
export function maskNationalCode(last4: string | null | undefined): string {
  const digits = String(last4 || '').replace(/\D/g, '').slice(-4);
  return digits ? `***${digits}` : '';
}

export function lastFour(input: unknown): string {
  return normalizeNationalCode(input).slice(-4);
}
