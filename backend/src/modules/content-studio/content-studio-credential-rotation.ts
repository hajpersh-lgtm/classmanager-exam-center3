import {
  credentialKeyStatus,
  decryptCredentialSecret,
  decryptCredentialSecretWithActiveKey,
  encryptCredentialSecret
} from './content-studio-credential-crypto';

/**
 * Safe, repeatable re-encryption of stored Content Studio provider credentials.
 *
 * The tool moves every readable record onto the active key version and leaves
 * everything else untouched:
 *
 *   - A row is re-encrypted only after it decrypts with the configured key ring
 *     (active key plus the retained previous versions). A row no key can read is
 *     reported and skipped — never overwritten with a guessed value.
 *   - The update is one statement guarded by the ciphertext it read
 *     (`encrypted_secret = <old>`), so a concurrent key replacement or delete
 *     wins instead of being clobbered. Each row is atomic: on any failure the
 *     stored record stays exactly as it was.
 *   - The run is idempotent. A row already readable with the active key is
 *     skipped, so a second run rotates nothing, and a run interrupted halfway
 *     is completed by simply running it again.
 *   - The report contains ids, versions and counters only. Plaintext, key
 *     material and ciphertext never enter the report, a log line or an audit row.
 */

export interface RotationRunner {
  query(sql: string, params?: any[]): Promise<any>;
}

export interface RotationOptions {
  /** Rows fetched per query (1–500, default 100). */
  batchSize?: number;
  /** Stop after this many rows; omit for the whole table. */
  limit?: number;
  /** Count what would change without writing anything. */
  dryRun?: boolean;
}

export type RotationSkipReason = 'undecryptable' | 'conflict';

export interface RotationReport {
  activeKeyVersion: string;
  keySource: 'dedicated' | 'legacy-fallback';
  dryRun: boolean;
  scanned: number;
  rotated: number;
  alreadyCurrent: number;
  failed: number;
  fromVersions: Record<string, number>;
  errors: Array<{ id: string; reason: RotationSkipReason }>;
}

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 500;
const MAX_REPORTED_ERRORS = 50;

function rowsOf(result: any): any[] {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  return [];
}

function batchSizeOf(value: number | undefined): number {
  if (!Number.isFinite(value) || !value || value < 1) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, Math.floor(value));
}

function limitOf(value: number | undefined): number {
  if (!Number.isFinite(value) || !value || value < 1) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

function recordError(report: RotationReport, id: string, reason: RotationSkipReason): void {
  if (report.errors.length < MAX_REPORTED_ERRORS) report.errors.push({ id, reason });
}

export async function rotateCredentialSecrets(
  runner: RotationRunner,
  options: RotationOptions = {}
): Promise<RotationReport> {
  const status = credentialKeyStatus();
  if (status.source !== 'dedicated') {
    throw new Error(
      'Credential key rotation needs a dedicated AI_CONTENT_CREDENTIAL_ENC_KEY as the active key; the legacy national-code fallback is not a rotation target.'
    );
  }
  const batchSize = batchSizeOf(options.batchSize);
  const limit = limitOf(options.limit);
  const dryRun = options.dryRun === true;
  const report: RotationReport = {
    activeKeyVersion: status.version,
    keySource: status.source,
    dryRun,
    scanned: 0,
    rotated: 0,
    alreadyCurrent: 0,
    failed: 0,
    fromVersions: {},
    errors: []
  };

  let cursor: string | null = null;
  while (report.scanned < limit) {
    const remaining = Math.min(batchSize, limit - report.scanned);
    const rows = rowsOf(
      cursor
        ? await runner.query(
            `SELECT id, encrypted_secret, secret_key_version
               FROM ai_content_provider_credentials
              WHERE deleted_at IS NULL AND id > $1::uuid
              ORDER BY id
              LIMIT $2`,
            [cursor, remaining]
          )
        : await runner.query(
            `SELECT id, encrypted_secret, secret_key_version
               FROM ai_content_provider_credentials
              WHERE deleted_at IS NULL
              ORDER BY id
              LIMIT $1`,
            [remaining]
          )
    );
    if (!rows.length) break;

    for (const row of rows) {
      const id = String(row.id);
      cursor = id;
      report.scanned += 1;
      const version = String(row.secret_key_version || 'unknown');
      report.fromVersions[version] = (report.fromVersions[version] || 0) + 1;
      const stored = String(row.encrypted_secret || '');

      // A row is up to date only when BOTH its label and its key material are
      // the active ones: a legacy `v1` record may already be readable with the
      // active key yet still carry the wrong version, and the label is what
      // selects the key after a later rotation.
      let alreadyCurrent = false;
      if (version === status.version) {
        try {
          decryptCredentialSecretWithActiveKey(stored);
          alreadyCurrent = true;
        } catch {
          alreadyCurrent = false;
        }
      }
      if (alreadyCurrent) {
        report.alreadyCurrent += 1;
        continue;
      }

      let secret: string;
      try {
        secret = decryptCredentialSecret(stored);
      } catch {
        report.failed += 1;
        recordError(report, id, 'undecryptable');
        continue;
      }

      const encrypted = encryptCredentialSecret(secret);
      if (dryRun) {
        report.rotated += 1;
        continue;
      }
      const updated = rowsOf(
        await runner.query(
          `UPDATE ai_content_provider_credentials
              SET encrypted_secret = $2, secret_key_version = $3, updated_at = now()
            WHERE id = $1::uuid AND encrypted_secret = $4 AND deleted_at IS NULL
            RETURNING id`,
          [id, encrypted.ciphertext, encrypted.keyVersion, stored]
        )
      );
      if (!updated.length) {
        // The row changed (or was deleted) between the read and the write; the
        // other writer wins and a later run picks the row up again.
        recordError(report, id, 'conflict');
        continue;
      }
      report.rotated += 1;
    }
  }

  return report;
}
