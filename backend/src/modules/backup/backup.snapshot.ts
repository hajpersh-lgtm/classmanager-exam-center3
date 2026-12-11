import crypto from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';
import {
  BACKUP_ENCRYPTION,
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  createDecryptedReader,
  createEncryptedWriter,
  keyFingerprint,
  readJsonLines,
  type EncryptedWriter
} from './backup.crypto';

/**
 * Logical, consistent snapshot of every persistent table.
 *
 * The application keeps every binary asset — student photos, teacher avatars,
 * HTML5 package files and support attachments — as `bytea` columns in the same
 * PostgreSQL database. There is no object store or uploads directory to miss,
 * so a snapshot of these tables is also a snapshot of the files they reference.
 *
 * The export runs inside one `REPEATABLE READ, READ ONLY` transaction, which is
 * a single PostgreSQL snapshot: concurrent writes either happened before it or
 * are invisible to it, so the dump can never mix two versions of a row.
 *
 * Tables are exported in foreign-key dependency order, so the restore can insert
 * them in file order without disabling constraints. TypeORM's own `migrations`
 * table and every short-lived secret/session table are excluded and recorded in
 * the manifest, so the exclusions are visible rather than silent.
 */

export interface TableColumn {
  name: string;
  dataType: string;
  udtName: string;
  generated: boolean;
  identity: boolean;
  identityGeneration: string;
}

export interface SnapshotTable {
  name: string;
  columns: TableColumn[];
}

export interface ManifestTable {
  name: string;
  rows: number;
  checksum: string;
}

export interface ManifestAsset {
  table: string;
  column: string;
  rows: number;
  bytes: number;
}

export interface BackupManifest {
  backupId: string;
  format: string;
  formatVersion: number;
  createdAt: string;
  appVersion: string;
  schemaVersion: number;
  engine: string;
  engineVersion: string;
  encryption: { algorithm: string; keyId: string };
  tables: ManifestTable[];
  assets: ManifestAsset[];
  excluded: Array<{ name: string; reason: string }>;
  totalRows: number;
}

/**
 * Tables that are deliberately outside a backup, with the consequence stated
 * in the manifest. Session and token tables are secrets: restoring them would
 * resurrect sign-ins and invitation codes, which is exactly what a recovery
 * must not do.
 */
export const EXCLUDED_TABLES: Record<string, string> = {
  migrations: 'TypeORM bookkeeping; the running release owns the schema version.',
  auth_rate_limits: 'Ephemeral rate-limit counters.',
  refresh_sessions: 'Active session hashes; restoring them would resurrect sign-ins. Everyone signs in again after a restore.',
  game_content_tokens: 'Short-lived capability tokens for the sandboxed game player.',
  admin_reauth_grants: 'Short-lived administrator confirmation tokens.',
  teacher_recovery_tokens: 'Password-recovery token hashes; outstanding recovery links stop working.',
  student_invites: 'Single-use invitation codes; pending invitations must be re-issued.',
  backup_records: 'The backup history itself.',
  backup_restore_jobs: 'Restore operation history.',
  backup_download_tokens: 'Short-lived download grants.',
  backup_settings: 'Backup retention and schedule configuration.'
};

/** Excluded tables that a restore must empty, so no stale session survives. */
const RESET_EXCLUDED = [
  'refresh_sessions',
  'game_content_tokens',
  'admin_reauth_grants',
  'teacher_recovery_tokens',
  'student_invites',
  'auth_rate_limits'
];

interface Queryable {
  query(sql: string, parameters?: unknown[]): Promise<any>;
}

function quoteIdent(name: string): string {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

export function backupFileName(backupId: string): string {
  return `backup-${backupId}.xdars`;
}

/** Discovers every base table in `public` and its writable columns. */
export async function discoverTables(db: Queryable): Promise<SnapshotTable[]> {
  const rows = await db.query(`
    SELECT c.table_name, c.column_name, c.data_type, c.udt_name,
           c.is_generated, c.is_identity, c.identity_generation
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.ordinal_position`);
  const byTable = new Map<string, SnapshotTable>();
  for (const row of rows as any[]) {
    const name = String(row.table_name);
    if (!byTable.has(name)) byTable.set(name, { name, columns: [] });
    byTable.get(name)!.columns.push({
      name: String(row.column_name),
      dataType: String(row.data_type),
      udtName: String(row.udt_name),
      generated: String(row.is_generated || 'NEVER') !== 'NEVER',
      identity: String(row.is_identity || 'NO') === 'YES',
      identityGeneration: String(row.identity_generation || '')
    });
  }
  return Array.from(byTable.values());
}

export function includedTables(tables: SnapshotTable[]): SnapshotTable[] {
  return tables.filter((table) => !EXCLUDED_TABLES[table.name]);
}

interface ForeignKeyEdge {
  source: string;
  target: string;
}

async function foreignKeyEdges(db: Queryable): Promise<ForeignKeyEdge[]> {
  const rows = await db.query(`
    SELECT src.relname AS source, dst.relname AS target
      FROM pg_constraint c
      JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_class dst ON dst.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = src.relnamespace
     WHERE c.contype = 'f' AND n.nspname = 'public'`);
  return (rows as any[]).map((row) => ({ source: String(row.source), target: String(row.target) }));
}

/**
 * Orders tables so a referenced table always precedes the table referencing it.
 * Self-references are ignored (a row may reference another row of its own
 * table). A cycle that cannot be ordered is left in alphabetical order and is
 * caught by the restore's constraint validation rather than silently guessed.
 */
export function dependencyOrder(names: string[], edges: ForeignKeyEdge[]): string[] {
  const present = new Set(names);
  const deps = new Map<string, Set<string>>();
  names.forEach((name) => deps.set(name, new Set()));
  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    if (!present.has(edge.source) || !present.has(edge.target)) continue;
    deps.get(edge.source)!.add(edge.target);
  }
  const ordered: string[] = [];
  const remaining = new Set(names);
  while (remaining.size) {
    const ready = Array.from(remaining)
      .filter((name) => Array.from(deps.get(name)!).every((dep) => !remaining.has(dep)))
      .sort();
    if (!ready.length) {
      // Unorderable cycle: keep the rest deterministic; validation will decide.
      ordered.push(...Array.from(remaining).sort());
      break;
    }
    for (const name of ready) {
      ordered.push(name);
      remaining.delete(name);
    }
  }
  return ordered;
}

function selectExpression(table: SnapshotTable): string {
  return table.columns
    .filter((column) => !column.generated)
    .map((column) => {
      const ident = quoteIdent(column.name);
      // int8/numeric would lose precision as a JSON number; text round-trips.
      if (column.dataType === 'bigint' || column.dataType === 'numeric') return `${ident}::text AS ${ident}`;
      return ident;
    })
    .join(', ');
}

function writableColumns(table: SnapshotTable): TableColumn[] {
  return table.columns.filter((column) => !column.generated);
}

function batchSize(table: SnapshotTable): number {
  return table.columns.some((column) => column.udtName === 'bytea') ? 20 : 200;
}

async function schemaVersion(db: Queryable): Promise<number> {
  const rows = await db.query(`SELECT COALESCE(max(timestamp), 0)::bigint AS version FROM migrations`);
  return Number(rows?.[0]?.version || 0);
}

async function engineVersion(db: Queryable): Promise<string> {
  const rows = await db.query(`SHOW server_version`);
  return String(rows?.[0]?.server_version || '');
}

export interface ExportOptions {
  backupId: string;
  appVersion: string;
  filePath: string;
  key: Buffer;
  createdAt?: Date;
  onProgress?: (progress: number, stage: string) => Promise<void> | void;
}

export interface ExportResult {
  manifest: BackupManifest;
  fileChecksum: string;
  plaintextChecksum: string;
  fileSize: number;
}

/**
 * Writes an encrypted snapshot and returns the manifest. The caller records the
 * returned checksums; the backup is not marked successful until verification of
 * the written archive has passed.
 */
export async function exportSnapshot(dataSource: DataSource, options: ExportOptions): Promise<ExportResult> {
  const createdAt = options.createdAt || new Date();
  const writer: EncryptedWriter = await createEncryptedWriter(options.filePath, options.key, options.backupId);
  const queryRunner = dataSource.createQueryRunner();
  let committed = false;
  try {
    await queryRunner.connect();
    // One snapshot for every read: a concurrent write cannot split the dump.
    await queryRunner.startTransaction('REPEATABLE READ');
    await queryRunner.query('SET TRANSACTION READ ONLY');

    const tables = includedTables(await discoverTables(queryRunner));
    const order = dependencyOrder(
      tables.map((table) => table.name),
      await foreignKeyEdges(queryRunner)
    );
    const byName = new Map(tables.map((table) => [table.name, table]));
    const orderedTables = order.map((name) => byName.get(name)!).filter(Boolean);

    const version = await schemaVersion(queryRunner);
    const serverVersion = await engineVersion(queryRunner);
    const excluded = Object.keys(EXCLUDED_TABLES).map((name) => ({ name, reason: EXCLUDED_TABLES[name] }));

    await writer.writeLine(
      JSON.stringify({
        type: 'header',
        backupId: options.backupId,
        format: BACKUP_FORMAT,
        formatVersion: BACKUP_FORMAT_VERSION,
        createdAt: createdAt.toISOString(),
        appVersion: options.appVersion,
        schemaVersion: version,
        engine: 'postgresql',
        engineVersion: serverVersion,
        encryption: { algorithm: BACKUP_ENCRYPTION, keyId: keyFingerprint(options.key) },
        tableOrder: orderedTables.map((table) => table.name),
        excluded
      })
    );

    const manifestTables: ManifestTable[] = [];
    const assets: ManifestAsset[] = [];
    let totalRows = 0;

    for (let index = 0; index < orderedTables.length; index += 1) {
      const table = orderedTables[index];
      const columns = writableColumns(table);
      const tableHash = crypto.createHash('sha256');
      let rows = 0;

      await queryRunner.query(
        `DECLARE backup_export_cursor NO SCROLL CURSOR FOR
           SELECT row_to_json(t) AS row
             FROM (SELECT ${selectExpression(table)} FROM ${quoteIdent(table.name)}) t`
      );
      try {
        for (;;) {
          const batch = (await queryRunner.query(`FETCH 200 FROM backup_export_cursor`)) as any[];
          if (!batch.length) break;
          for (const entry of batch) {
            const row = entry.row;
            tableHash.update(JSON.stringify(row)).update('\n');
            rows += 1;
            await writer.writeLine(JSON.stringify({ type: 'row', table: table.name, row }));
          }
        }
      } finally {
        await queryRunner.query(`CLOSE backup_export_cursor`);
      }

      const checksum = tableHash.digest('hex');
      manifestTables.push({ name: table.name, rows, checksum });
      totalRows += rows;
      await writer.writeLine(JSON.stringify({ type: 'table-end', table: table.name, rows, checksum }));

      // Binary assets live in bytea columns of these same tables; record their
      // real byte totals so a restore can prove the files came back intact.
      for (const column of columns.filter((item) => item.udtName === 'bytea')) {
        const stat = await queryRunner.query(
          `SELECT count(*)::int AS rows, COALESCE(sum(octet_length(${quoteIdent(column.name)})), 0)::bigint AS bytes
             FROM ${quoteIdent(table.name)}`
        );
        assets.push({
          table: table.name,
          column: column.name,
          rows: Number(stat?.[0]?.rows || 0),
          bytes: Number(stat?.[0]?.bytes || 0)
        });
      }

      if (options.onProgress) {
        await options.onProgress(5 + Math.floor((80 * (index + 1)) / orderedTables.length), `table:${table.name}`);
      }
    }

    const manifest: BackupManifest = {
      backupId: options.backupId,
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: createdAt.toISOString(),
      appVersion: options.appVersion,
      schemaVersion: version,
      engine: 'postgresql',
      engineVersion: serverVersion,
      encryption: { algorithm: BACKUP_ENCRYPTION, keyId: keyFingerprint(options.key) },
      tables: manifestTables,
      assets,
      excluded,
      totalRows
    };
    await writer.writeLine(JSON.stringify({ type: 'footer', manifest }));

    await queryRunner.commitTransaction();
    committed = true;
    const finished = await writer.finish();
    return {
      manifest,
      fileChecksum: finished.fileChecksum,
      plaintextChecksum: finished.plaintextChecksum,
      fileSize: finished.bytes
    };
  } catch (error) {
    if (!committed) await queryRunner.rollbackTransaction().catch(() => undefined);
    await writer.abort().catch(() => undefined);
    throw error;
  } finally {
    await queryRunner.release();
  }
}

export interface VerifyResult {
  manifest: BackupManifest;
  plaintextChecksum: string;
}

/**
 * Decrypts the archive, authenticates it and recomputes every per-table
 * checksum and row count. A truncated file, a modified ciphertext, a wrong key
 * or an edited manifest all fail here; no restore starts from such a file.
 */
export async function verifyArchive(filePath: string, key: Buffer, backupId: string): Promise<VerifyResult> {
  const reader = await createDecryptedReader(filePath, key, backupId);
  const plainHash = crypto.createHash('sha256');
  const tableHashes = new Map<string, crypto.Hash>();
  const tableCounts = new Map<string, number>();
  const ended = new Set<string>();
  let header: any = null;
  let manifest: BackupManifest | null = null;

  for await (const line of readJsonLines(reader.chunks, plainHash)) {
    if (line.type === 'header') {
      if (header) throw new Error('archive has more than one header');
      header = line;
      if (line.backupId !== backupId) throw new Error('archive belongs to a different backup');
      if (line.format !== BACKUP_FORMAT || Number(line.formatVersion) !== BACKUP_FORMAT_VERSION) {
        throw new Error('archive format is not supported');
      }
      if (!Array.isArray(line.tableOrder)) throw new Error('archive header has no table order');
      for (const name of line.tableOrder as string[]) tableHashes.set(name, crypto.createHash('sha256'));
      continue;
    }
    if (!header) throw new Error('archive has no header');
    if (line.type === 'row') {
      const name = String(line.table || '');
      if (!tableHashes.has(name)) throw new Error('archive row belongs to an unknown table');
      if (ended.has(name)) throw new Error('archive row follows its table end');
      tableHashes.get(name)!.update(JSON.stringify(line.row)).update('\n');
      tableCounts.set(name, (tableCounts.get(name) || 0) + 1);
      continue;
    }
    if (line.type === 'table-end') {
      const name = String(line.table || '');
      if (!tableHashes.has(name)) throw new Error('archive table end is unknown');
      const actual = tableHashes.get(name)!.digest('hex');
      if (actual !== String(line.checksum || '')) throw new Error('table checksum mismatch');
      if ((tableCounts.get(name) || 0) !== Number(line.rows)) throw new Error('table row count mismatch');
      ended.add(name);
      continue;
    }
    if (line.type === 'footer') {
      manifest = (line.manifest || null) as BackupManifest | null;
      continue;
    }
    throw new Error('archive contains an unknown record');
  }

  if (!header || !manifest) throw new Error('archive is incomplete');
  if (manifest.backupId !== backupId) throw new Error('manifest belongs to a different backup');
  if (manifest.format !== BACKUP_FORMAT || Number(manifest.formatVersion) !== BACKUP_FORMAT_VERSION) {
    throw new Error('manifest format is not supported');
  }
  const order = header.tableOrder as string[];
  if (manifest.tables.length !== order.length) throw new Error('manifest table count does not match the archive');
  for (const table of manifest.tables) {
    if (!ended.has(table.name)) throw new Error(`table ${table.name} is incomplete`);
    if ((tableCounts.get(table.name) || 0) !== table.rows) throw new Error(`table ${table.name} count mismatch`);
  }
  return { manifest, plaintextChecksum: plainHash.digest('hex') };
}

export interface ApplyOptions {
  filePath: string;
  key: Buffer;
  backupId: string;
  manifest: BackupManifest;
  onProgress?: (progress: number, stage: string) => Promise<void> | void;
}

export interface ApplyResult {
  counts: Record<string, number>;
  validation: Record<string, unknown>;
}

async function assetStats(db: Queryable, table: string, column: string): Promise<{ rows: number; bytes: number }> {
  const rows = await db.query(
    `SELECT count(*)::int AS rows, COALESCE(sum(octet_length(${quoteIdent(column)})), 0)::bigint AS bytes
       FROM ${quoteIdent(table)}`
  );
  return { rows: Number(rows?.[0]?.rows || 0), bytes: Number(rows?.[0]?.bytes || 0) };
}

/**
 * Restores an archive into the open transaction.
 *
 * The whole replacement happens inside the caller's transaction:
 *
 *   1. the included tables are truncated (the audit guard is disabled for that
 *      one statement and immediately restored),
 *   2. every row is re-inserted in dependency order,
 *   3. row counts, bytea byte totals and file references are validated,
 *   4. the caller marks the cutover inside the same transaction and commits.
 *
 * Nothing is visible to any other session until the commit, so a failed
 * validation rolls back to the exact previous state. A crash mid-restore is
 * rolled back by PostgreSQL itself.
 */
export async function applyArchive(queryRunner: QueryRunner, options: ApplyOptions): Promise<ApplyResult> {
  const current = await discoverTables(queryRunner);
  const byName = new Map(current.map((table) => [table.name, table]));
  const included = includedTables(current);
  const includedNames = new Set(included.map((table) => table.name));

  const manifestNames = new Set(options.manifest.tables.map((table) => table.name));
  for (const name of manifestNames) {
    if (!includedNames.has(name)) throw new Error(`the archive contains an unknown table (${name})`);
  }
  for (const name of includedNames) {
    if (!manifestNames.has(name)) throw new Error(`the current schema has a table the archive does not contain (${name})`);
  }

  const truncate = included.map((table) => table.name).concat(RESET_EXCLUDED.filter((name) => byName.has(name)));
  await queryRunner.query(`ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_truncate`);
  try {
    await queryRunner.query(`TRUNCATE TABLE ${truncate.map(quoteIdent).join(', ')} CASCADE`);
  } finally {
    // The guard is restored immediately; inserts are unaffected by it.
    await queryRunner.query(`ALTER TABLE audit_events ENABLE TRIGGER audit_events_no_truncate`);
  }

  const counts: Record<string, number> = {};
  const reader = await createDecryptedReader(options.filePath, options.key, options.backupId);
  const plainHash = crypto.createHash('sha256');
  let currentTable: SnapshotTable | null = null;
  let batch: unknown[] = [];
  let tableRows = 0;

  const flush = async () => {
    if (!currentTable || !batch.length) return;
    const table = currentTable;
    const columns = writableColumns(table);
    const columnList = columns.map((column) => quoteIdent(column.name)).join(', ');
    const override = columns.some((column) => column.identity && column.identityGeneration === 'ALWAYS')
      ? ' OVERRIDING SYSTEM VALUE'
      : '';
    const payload = JSON.stringify(batch);
    await queryRunner.query(
      `INSERT INTO ${quoteIdent(table.name)} (${columnList})${override}
       SELECT ${columnList}
         FROM json_populate_recordset(NULL::public.${quoteIdent(table.name)}, $1::json)`,
      [payload]
    );
    counts[table.name] = (counts[table.name] || 0) + batch.length;
    batch = [];
  };

  for await (const line of readJsonLines(reader.chunks, plainHash)) {
    if (line.type === 'header' || line.type === 'footer') continue;
    if (line.type === 'row') {
      const name = String(line.table || '');
      if (!currentTable || currentTable.name !== name) {
        await flush();
        const table = byName.get(name);
        if (!table) throw new Error(`the archive contains an unknown table (${name})`);
        currentTable = table;
        tableRows = 0;
      }
      batch.push(line.row);
      tableRows += 1;
      if (batch.length >= batchSize(currentTable)) await flush();
      continue;
    }
    if (line.type === 'table-end') {
      const name = String(line.table || '');
      await flush();
      // An empty table has no row line at all, so `currentTable` may legitimately
      // still be null here; only a table change is an ordering error.
      if (currentTable && currentTable.name !== name) throw new Error('archive table order is invalid');
      if (tableRows !== Number(line.rows)) throw new Error(`table ${name} row count mismatch`);
      const expected = options.manifest.tables.find((table) => table.name === name);
      if (!expected || expected.rows !== tableRows) throw new Error(`table ${name} count does not match the manifest`);
      currentTable = null;
      tableRows = 0;
      if (options.onProgress) {
        const done = Object.keys(counts).length;
        await options.onProgress(40 + Math.min(45, Math.floor((45 * done) / Math.max(1, options.manifest.tables.length))), `restore:${name}`);
      }
      continue;
    }
    throw new Error('archive contains an unknown record');
  }
  await flush();

  // Every row count must match the manifest exactly.
  for (const table of options.manifest.tables) {
    if ((counts[table.name] || 0) !== table.rows) throw new Error(`table ${table.name} was not restored completely`);
  }

  // Binary assets: the byte totals prove the files came back, not just the rows.
  const assets = [];
  for (const asset of options.manifest.assets) {
    const actual = await assetStats(queryRunner, asset.table, asset.column);
    if (actual.rows !== asset.rows || actual.bytes !== asset.bytes) {
      throw new Error(`asset ${asset.table}.${asset.column} does not match the manifest`);
    }
    assets.push({ ...asset, actual });
  }

  // Explicit reference checks for the binary asset tables.
  const orphanRows = await queryRunner.query(`
    SELECT 'student_photos.student_id' AS reference, count(*)::int AS orphans
      FROM student_photos p LEFT JOIN students s ON s.id = p.student_id
     WHERE p.student_id IS NOT NULL AND s.id IS NULL
    UNION ALL
    SELECT 'teacher_profile_photos.user_id', count(*)::int
      FROM teacher_profile_photos p LEFT JOIN users u ON u.id = p.user_id
     WHERE p.user_id IS NOT NULL AND u.id IS NULL
    UNION ALL
    SELECT 'game_package_files.package_id', count(*)::int
      FROM game_package_files f LEFT JOIN game_packages p ON p.id = f.package_id
     WHERE p.id IS NULL
    UNION ALL
    SELECT 'support_attachments.message_id', count(*)::int
      FROM support_attachments a LEFT JOIN support_messages m ON m.id = a.message_id
     WHERE m.id IS NULL
    UNION ALL
    SELECT 'support_attachments.ticket_id', count(*)::int
      FROM support_attachments a LEFT JOIN support_tickets t ON t.id = a.ticket_id
     WHERE t.id IS NULL`);
  const orphans = (orphanRows as any[]).filter((row) => Number(row.orphans) > 0);
  if (orphans.length) {
    throw new Error(`restored data has broken file references (${orphans.map((row) => row.reference).join(', ')})`);
  }

  // Validate any foreign key that was added as NOT VALID; a normal constraint
  // was already enforced row by row during the insert.
  const unvalidated = await queryRunner.query(`
    SELECT conrelid::regclass::text AS table_name, conname
      FROM pg_constraint
     WHERE contype = 'f' AND NOT convalidated AND connamespace = 'public'::regnamespace`);
  for (const row of unvalidated as any[]) {
    await queryRunner.query(`ALTER TABLE ${row.table_name} VALIDATE CONSTRAINT ${quoteIdent(row.conname)}`);
  }

  return {
    counts,
    validation: {
      tables: options.manifest.tables.length,
      rows: Object.values(counts).reduce((sum, value) => sum + value, 0),
      assets: assets.length,
      assetRows: assets.reduce((sum, asset) => sum + asset.actual.rows, 0),
      assetBytes: assets.reduce((sum, asset) => sum + asset.actual.bytes, 0),
      fileReferenceChecks: orphanRows.length,
      orphanReferences: 0,
      validatedConstraints: (unvalidated as any[]).length
    }
  };
}

export async function currentSchemaVersion(dataSource: DataSource): Promise<number> {
  return schemaVersion(dataSource);
}
