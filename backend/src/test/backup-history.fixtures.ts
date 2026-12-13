import { StringDecoder } from 'node:string_decoder';
import type { Client } from 'pg';
import { DataSource } from 'typeorm';
import { MIGRATIONS } from '../database/migrations';
import { migrationTimestamp } from '../modules/backup/backup-restore-forward';
import { createDecryptedReader, createEncryptedWriter } from '../modules/backup/backup.crypto';
import type { BackupManifest } from '../modules/backup/backup.snapshot';

/**
 * Fixtures for historical-backup tests.
 *
 * A "historical backup" here is a genuine one: a disposable database is built
 * by running this repository's real migrations only up to a chosen version, the
 * data is written into that schema, and the archive is produced by the same
 * `exportSnapshot` the product uses. Nothing about the archive is faked — its
 * schema version, table list and checksums are whatever that older schema
 * produced, which is exactly the input a real old backup is.
 *
 * The helpers deliberately keep the disposable database's lifetime explicit so
 * a test can drop it as soon as the archive exists.
 */

export function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

export async function createDatabase(admin: Client, name: string): Promise<boolean> {
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    return true;
  } catch (error: any) {
    if (error?.code === '42P04') return true;
    if (error?.code === '42501') return false;
    throw error;
  }
}

/** A database whose schema stops at `version`, built by the real migrations. */
export async function buildHistoricalDatabase(url: string, version: number): Promise<DataSource> {
  const migrations = (MIGRATIONS as any[]).filter((migration) => migrationTimestamp(migration.name) <= version);
  if (!migrations.length) throw new Error(`no migration is at or below ${version}`);
  const dataSource = new DataSource({
    type: 'postgres',
    url,
    entities: [],
    migrations,
    synchronize: false,
    logging: false
  });
  await dataSource.initialize();
  await dataSource.runMigrations({ transaction: 'each' });
  return dataSource;
}

/**
 * Copies the live installation's accounts into the historical database, so a
 * restored installation still contains the administrator who started the
 * restore — which is what the product's session preservation expects.
 */
export async function copyUsers(live: DataSource, historical: DataSource): Promise<void> {
  const users = await live.query(
    `SELECT id, name, email, password_hash, status, is_platform_admin, created_at, updated_at FROM users`
  );
  for (const user of users as any[]) {
    await historical.query(
      `INSERT INTO users (id, name, email, password_hash, status, is_platform_admin, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        user.id,
        user.name,
        user.email,
        user.password_hash,
        user.status,
        user.is_platform_admin,
        user.created_at,
        user.updated_at
      ]
    );
  }
}

export interface RewriteResult {
  fileChecksum: string;
  plaintextChecksum: string;
  bytes: number;
}

/**
 * Re-encrypts an archive with edited NDJSON records, recomputing the checksums
 * a genuine archive of that content would carry. Used to build the cases the
 * product must refuse: wrong schema metadata, an unexpected table, a truncated
 * file.
 */
export async function rewriteArchive(
  sourcePath: string,
  targetPath: string,
  key: Buffer,
  sourceBackupId: string,
  targetBackupId: string,
  mutate: (lines: string[]) => string[]
): Promise<RewriteResult> {
  // The backup id is authenticated data, so the source archive is decrypted
  // with its own id and the rewritten one is encrypted under the new id.
  //
  // The mutation works on the raw NDJSON lines, not on parsed objects: a row
  // that is not being edited is written back byte for byte, so its table
  // checksum still matches. Re-serialising every row would silently change
  // JSON number formatting (`1.0` → `1`) and break every checksum.
  const reader = await createDecryptedReader(sourcePath, key, sourceBackupId);
  const decoder = new StringDecoder('utf8');
  const chunks: string[] = [];
  for await (const chunk of reader.chunks) chunks.push(decoder.write(chunk as Buffer));
  chunks.push(decoder.end());
  const lines = chunks.join('').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const next = mutate(lines).map((line) => {
    if (!line) return line;
    let value: any;
    try {
      value = JSON.parse(line);
    } catch {
      return line;
    }
    if (value && value.type === 'footer' && value.manifest) {
      return JSON.stringify({ ...value, manifest: { ...value.manifest, backupId: targetBackupId } });
    }
    return value && value.backupId ? JSON.stringify({ ...value, backupId: targetBackupId }) : line;
  });

  const writer = await createEncryptedWriter(targetPath, key, targetBackupId);
  try {
    for (const line of next) await writer.writeLine(line);
  } catch (error) {
    await writer.abort();
    throw error;
  }
  return writer.finish();
}

export interface RegisterBackupInput {
  id: string;
  fileName: string;
  manifest: BackupManifest;
  fileChecksum: string;
  plaintextChecksum: string;
  sizeBytes: number;
  appVersion: string;
  /** Defaults to the manifest's own schema version. */
  schemaVersion?: number;
  createdBy?: string | null;
}

/**
 * Registers an archive in the live backup history exactly as the executor
 * would, so the restore centre sees it as a completed, verified recovery point.
 */
export async function registerBackup(db: DataSource, input: RegisterBackupInput): Promise<void> {
  const counts: Record<string, number> = {};
  for (const table of input.manifest.tables) counts[table.name] = table.rows;
  await db.query(
    `INSERT INTO backup_records
       (id, kind, trigger, status, stage, progress, file_name, file_size, file_checksum,
        plaintext_checksum, schema_version, app_version, engine, engine_version, format,
        format_version, encryption, key_id, manifest, table_counts, completed_at, verified_at, created_by)
     VALUES ($1,'full','manual','completed','completed',100,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
             $14::jsonb,$15::jsonb, now(), now(), $16)`,
    [
      input.id,
      input.fileName,
      input.sizeBytes,
      input.fileChecksum,
      input.plaintextChecksum,
      input.schemaVersion ?? input.manifest.schemaVersion,
      input.appVersion,
      input.manifest.engine,
      input.manifest.engineVersion,
      input.manifest.format,
      input.manifest.formatVersion,
      input.manifest.encryption.algorithm,
      input.manifest.encryption.keyId,
      JSON.stringify(input.manifest),
      JSON.stringify(counts),
      input.createdBy ?? null
    ]
  );
}

export function backupFile(id: string): string {
  return `backup-${id}.xdars`;
}
