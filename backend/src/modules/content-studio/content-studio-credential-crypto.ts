import crypto from 'node:crypto';
import { config, MIN_NATIONAL_CODE_KEY_LENGTH } from '../../config';

/**
 * Encryption for stored Content Studio provider credentials.
 *
 * Every secret is kept as AES-256-GCM ciphertext in the exact
 * `v1:<iv>:<tag>:<ciphertext>` form (base64 parts). The server key is chosen in
 * this order:
 *
 *   1. `AI_CONTENT_CREDENTIAL_ENC_KEY` when present (minimum 32 characters);
 *      a present but too-short dedicated key is rejected rather than silently
 *      replaced by another secret.
 *   2. Otherwise a domain-separated derivation from `NATIONAL_CODE_ENC_KEY`
 *      (which must itself be at least 32 characters).
 *
 * When neither key is usable the encryption fails closed — a secret is never
 * written in plaintext. Error messages never contain the secret or ciphertext.
 */

export const CREDENTIAL_KEY_VERSION = 'v1';
const MIN_DEDICATED_KEY_LENGTH = 32;
const DOMAIN_LABEL = 'xdars:content-studio-provider-credential:v1';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

function encryptionKey(): Buffer {
  const dedicated = String(process.env.AI_CONTENT_CREDENTIAL_ENC_KEY || '');
  if (dedicated.length > 0) {
    if (dedicated.length < MIN_DEDICATED_KEY_LENGTH) {
      throw new Error(
        `AI_CONTENT_CREDENTIAL_ENC_KEY is set but shorter than ${MIN_DEDICATED_KEY_LENGTH} characters.`
      );
    }
    return deriveKey(dedicated);
  }
  const fallback = config.nationalCodeEncKey;
  if (fallback && fallback.length >= MIN_NATIONAL_CODE_KEY_LENGTH) {
    // Domain separation keeps this key independent of the national-code key
    // even though both originate from the same configured secret.
    return deriveKey(`${DOMAIN_LABEL}:${fallback}`);
  }
  throw new Error('No server encryption key is configured for Content Studio provider credentials.');
}

export function encryptCredentialSecret(secret: string): { ciphertext: string; keyVersion: string } {
  const key = encryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: [
      CREDENTIAL_KEY_VERSION,
      iv.toString('base64'),
      tag.toString('base64'),
      encrypted.toString('base64')
    ].join(':'),
    keyVersion: CREDENTIAL_KEY_VERSION
  };
}

/** Throws on a malformed or tampered payload; never returns partial plaintext. */
export function decryptCredentialSecret(payload: string | null | undefined): string {
  const [version, ivText, tagText, dataText] = String(payload || '').split(':');
  if (version !== CREDENTIAL_KEY_VERSION || !ivText || !tagText || !dataText) {
    throw new Error('Credential ciphertext is malformed.');
  }
  const key = encryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivText, 'base64'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataText, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

/** Only a masked hint (last four characters) may ever be shown or stored. */
export function secretHint(secret: string): string {
  const value = String(secret || '');
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}
