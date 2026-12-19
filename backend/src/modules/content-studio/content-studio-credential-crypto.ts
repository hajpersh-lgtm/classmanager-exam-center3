import crypto from 'node:crypto';
import { config, MIN_NATIONAL_CODE_KEY_LENGTH } from '../../config';

/**
 * Versioned encryption for stored Content Studio provider credentials.
 *
 * Every secret is kept as AES-256-GCM ciphertext in the exact
 * `<key-version>:<iv>:<tag>:<ciphertext>` form (base64 parts), and the version
 * prefix is the id of the key that produced it. The server keeps a small key
 * ring instead of a single key:
 *
 *   - The ACTIVE key encrypts every new or replaced secret. It comes from
 *     `AI_CONTENT_CREDENTIAL_ENC_KEY` (minimum 32 characters) and is labelled
 *     by `AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION` (default `v1`, so a deployment
 *     that never rotated keeps writing exactly the records it wrote before).
 *   - PREVIOUS keys are read-only and come from
 *     `AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS` as `<version>:<secret>` entries.
 *     They let a record written before a rotation stay readable until the
 *     rotation tool has re-encrypted it. A previous entry may not reuse the
 *     active version: one version always identifies exactly one key.
 *   - The legacy `v1` derivation from `NATIONAL_CODE_ENC_KEY` (domain separated)
 *     is kept as a decryption candidate for `v1` only. Records created before a
 *     dedicated key existed therefore remain readable, while no new record is
 *     ever encrypted with the national-code key once a dedicated key is set.
 *
 * Everything fails closed: a missing key, an unknown version, a malformed or
 * tampered payload, or a payload that no configured key can authenticate all
 * raise an error. No random replacement key is ever derived, and an error
 * message never contains a secret, a key or ciphertext.
 */

/** The version written by the original single-key implementation. */
export const LEGACY_KEY_VERSION = 'v1';
/** Default active version; preserves the pre-rotation on-disk format. */
export const DEFAULT_KEY_VERSION = LEGACY_KEY_VERSION;

const MIN_DEDICATED_KEY_LENGTH = 32;
const DOMAIN_LABEL = 'xdars:content-studio-provider-credential:v1';
const KEY_VERSION_PATTERN = /^v[0-9]{1,6}$/;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export type CredentialKeySource = 'dedicated' | 'legacy-fallback';

export interface CredentialKeyStatus {
  /** Version new ciphertext is written with. */
  version: string;
  /** Where the active key comes from — never the key itself. */
  source: CredentialKeySource;
  /** Versions still available for decryption only. */
  previousVersions: string[];
}

interface ActiveKey {
  version: string;
  key: Buffer;
  source: CredentialKeySource;
}

interface PreviousKeyEntry {
  version: string;
  material: string;
}

function deriveKey(material: string): Buffer {
  return crypto.createHash('sha256').update(material, 'utf8').digest();
}

function configuredKeyVersion(): string {
  const raw = String(process.env.AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION || '').trim();
  if (!raw) return DEFAULT_KEY_VERSION;
  if (!KEY_VERSION_PATTERN.test(raw)) {
    throw new Error('AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION must look like v1, v2, … (letters "v" and digits only).');
  }
  return raw;
}

function dedicatedKeyMaterial(): string | null {
  const dedicated = String(process.env.AI_CONTENT_CREDENTIAL_ENC_KEY || '').trim();
  if (!dedicated) return null;
  if (dedicated.length < MIN_DEDICATED_KEY_LENGTH) {
    throw new Error(
      `AI_CONTENT_CREDENTIAL_ENC_KEY is set but shorter than ${MIN_DEDICATED_KEY_LENGTH} characters.`
    );
  }
  return dedicated;
}

/** The pre-rotation derivation; decryption-only, never used once a dedicated key exists. */
function legacyFallbackKey(): Buffer | null {
  const fallback = config.nationalCodeEncKey;
  if (fallback && fallback.length >= MIN_NATIONAL_CODE_KEY_LENGTH) {
    // Domain separation keeps this key independent of the national-code key
    // even though both originate from the same configured secret.
    return deriveKey(`${DOMAIN_LABEL}:${fallback}`);
  }
  return null;
}

function activeKey(): ActiveKey {
  const version = configuredKeyVersion();
  const dedicated = dedicatedKeyMaterial();
  if (dedicated) return { version, key: deriveKey(dedicated), source: 'dedicated' };
  if (version === LEGACY_KEY_VERSION) {
    const fallback = legacyFallbackKey();
    if (fallback) return { version, key: fallback, source: 'legacy-fallback' };
  }
  throw new Error('No server encryption key is configured for Content Studio provider credentials.');
}

function previousKeyEntries(): PreviousKeyEntry[] {
  const raw = String(process.env.AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS || '').trim();
  if (!raw) return [];
  const active = configuredKeyVersion();
  const seen = new Set<string>();
  const entries: PreviousKeyEntry[] = [];
  for (const item of raw.split(',')) {
    const text = item.trim();
    if (!text) continue;
    const separator = text.indexOf(':');
    if (separator <= 0) {
      throw new Error('AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS entries must be written as <version>:<secret>.');
    }
    const version = text.slice(0, separator).trim();
    const material = text.slice(separator + 1).trim();
    if (!KEY_VERSION_PATTERN.test(version)) {
      throw new Error('AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS contains an invalid key version.');
    }
    if (material.length < MIN_DEDICATED_KEY_LENGTH) {
      throw new Error(
        `AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS entry "${version}" is shorter than ${MIN_DEDICATED_KEY_LENGTH} characters.`
      );
    }
    if (version === active) {
      throw new Error('AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS must not repeat the active key version; bump AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION for the new key.');
    }
    if (seen.has(version)) {
      throw new Error(`AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS repeats the key version "${version}".`);
    }
    seen.add(version);
    entries.push({ version, material });
  }
  return entries;
}

/** Every key that may authenticate a payload carrying `version`, in try order. */
function keyCandidates(version: string): Buffer[] {
  const candidates: Buffer[] = [];
  const active = activeKey();
  if (version === active.version) candidates.push(active.key);
  for (const entry of previousKeyEntries()) {
    if (entry.version === version) candidates.push(deriveKey(entry.material));
  }
  if (version === LEGACY_KEY_VERSION) {
    const fallback = legacyFallbackKey();
    if (fallback) candidates.push(fallback);
  }
  const unique: Buffer[] = [];
  for (const key of candidates) {
    if (!unique.some((existing) => existing.equals(key))) unique.push(key);
  }
  return unique;
}

/** Safe, non-secret description of the active key ring (for operators and tests). */
export function credentialKeyStatus(): CredentialKeyStatus {
  const active = activeKey();
  return {
    version: active.version,
    source: active.source,
    previousVersions: previousKeyEntries().map((entry) => entry.version)
  };
}

function splitPayload(payload: string | null | undefined): { version: string; iv: Buffer; tag: Buffer; data: Buffer } {
  const parts = String(payload || '').split(':');
  if (parts.length !== 4) throw new Error('Credential ciphertext is malformed.');
  const [version, ivText, tagText, dataText] = parts;
  if (!KEY_VERSION_PATTERN.test(version) || !ivText || !tagText || !dataText) {
    throw new Error('Credential ciphertext is malformed.');
  }
  const iv = Buffer.from(ivText, 'base64');
  const tag = Buffer.from(tagText, 'base64');
  const data = Buffer.from(dataText, 'base64');
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES || data.length === 0) {
    throw new Error('Credential ciphertext is malformed.');
  }
  return { version, iv, tag, data };
}

function open(key: Buffer, iv: Buffer, tag: Buffer, data: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function encryptCredentialSecret(secret: string): { ciphertext: string; keyVersion: string } {
  const active = activeKey();
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', active.key, iv);
  const encrypted = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: [active.version, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':'),
    keyVersion: active.version
  };
}

/**
 * Decrypts only when the payload is already readable with the ACTIVE key.
 * The rotation tool uses this to recognise an up-to-date row without relying on
 * the version label alone (legacy `v1` records may predate the dedicated key).
 */
export function decryptCredentialSecretWithActiveKey(payload: string | null | undefined): string {
  const active = activeKey();
  const { iv, tag, data } = splitPayload(payload);
  return open(active.key, iv, tag, data);
}

/**
 * Decrypts with the key that owns the payload's version (the active key or a
 * retained previous key). Throws on a malformed payload, an unknown version or
 * a payload no configured key can authenticate; never returns partial text.
 */
export function decryptCredentialSecret(payload: string | null | undefined): string {
  const { version, iv, tag, data } = splitPayload(payload);
  const candidates = keyCandidates(version);
  if (!candidates.length) {
    throw new Error(`Credential ciphertext uses key version "${version}", which is not configured on this server.`);
  }
  for (const key of candidates) {
    try {
      return open(key, iv, tag, data);
    } catch {
      // Try the next configured key for this version; a failed authentication
      // tag is not an error until every candidate has been rejected.
    }
  }
  throw new Error('Credential ciphertext could not be decrypted with the configured keys.');
}

/** Only a masked hint (last four characters) may ever be shown or stored. */
export function secretHint(secret: string): string {
  const value = String(secret || '');
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}
