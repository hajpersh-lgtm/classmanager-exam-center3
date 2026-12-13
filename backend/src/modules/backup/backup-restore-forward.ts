import type { QueryRunner } from 'typeorm';
import { MIGRATIONS } from '../../database/migrations';
import {
  applyArchiveIntoSchema,
  dependencyOrder,
  discoverTables,
  foreignKeyEdges,
  includedTables,
  qualified,
  quoteIdent,
  referenceChecks,
  RESET_EXCLUDED,
  writableColumns,
  type BackupManifest,
  type SnapshotTable
} from './backup.snapshot';

/**
 * Forward-compatible historical restore.
 *
 * A backup is a logical row dump of the schema it was taken from. The live
 * database is at a later schema, so the rows cannot simply be written into it:
 * columns added since then may be NOT NULL, tables may have been created or
 * dropped, and a migration may have had to transform the data. Refusing every
 * older backup (what the restore centre used to do) makes a recovery point
 * useless the moment one migration ships.
 *
 * This module therefore rebuilds the *source* schema instead of guessing at the
 * difference:
 *
 *   1. an empty staging schema is created inside the restore transaction,
 *   2. the repository's own migrations are replayed into it, in order, up to
 *      the exact version the backup was taken at — so the staging schema is the
 *      schema that produced the archive,
 *   3. the archive is loaded into that schema with the normal, fully verified
 *      loader (row counts, byte totals, file references),
 *   4. the remaining migrations run against the restored data, in order — the
 *      real migrations, not a hand-written approximation of them,
 *   5. the migrated result is validated: structural parity with the live
 *      schema, no table silently emptied, tenant boundaries and file
 *      references intact,
 *   6. only then are the rows promoted into the live schema, inside the same
 *      transaction that created everything above.
 *
 * Everything happens in one PostgreSQL transaction on the live database, so a
 * failure at any step leaves the live data exactly as it was, and the commit is
 * the cutover. There is no second database to keep in step, which is why this
 * works on shared hosting where the application role cannot CREATE DATABASE.
 *
 * Known limitation, documented for operators: a migration that tests for an
 * object by bare name (`pg_constraint WHERE conname = …`) can see the live
 * schema while it runs in the staging schema, so a constraint may be skipped
 * there. The promoted rows are still inserted into the live tables, whose
 * constraints are enforced, so data that violates one fails the promotion and
 * the transaction rolls back — it can never be committed.
 */

/**
 * The shape of a TypeORM migration *class* (what the registry holds): a
 * constructor whose instance carries `up`. Its `name` is the class name, which
 * is also the name TypeORM records in the migrations table.
 */
export interface MigrationLike {
  name?: string;
  new (): { up(q: any): Promise<void> };
}

export const STAGING_PREFIX = 'cmec_restore_';
const STAGING_NAME = /^cmec_restore_[0-9a-f]{12}$/;

/**
 * The staging schema for one restore job: fixed prefix plus the first twelve
 * hex digits of the job id. Validated against an exact pattern before it is
 * ever interpolated into SQL.
 */
export function stagingSchemaName(jobId: string): string {
  const hex = String(jobId || '')
    .replace(/-/g, '')
    .toLowerCase();
  const suffix = hex.slice(0, 12);
  if (!/^[0-9a-f]{12}$/.test(suffix)) throw new Error('restore job id is not a uuid');
  return STAGING_PREFIX + suffix;
}

export function isStagingSchemaName(name: string): boolean {
  return STAGING_NAME.test(String(name || ''));
}

/** The `1700000003400` suffix a migration name carries, or 0. */
export function migrationTimestamp(name: string): number {
  const match = /(\d{10,})$/.exec(String(name || ''));
  return match ? Number(match[1]) : 0;
}

function migrationName(entry: MigrationLike): string {
  return String((entry as any)?.name || '');
}

export interface MigrationStep {
  name: string;
  timestamp: number;
  migration: MigrationLike;
}

/** Every registered migration, in the order TypeORM applies them. */
export function registeredMigrations(migrations: MigrationLike[] = MIGRATIONS as unknown as MigrationLike[]): MigrationStep[] {
  return migrations
    .map((migration) => {
      const name = migrationName(migration);
      return { name, timestamp: migrationTimestamp(name), migration };
    })
    .filter((step) => step.timestamp > 0)
    .sort((a, b) => a.timestamp - b.timestamp);
}

/** The schema version the running code expects. */
export function applicationSchemaVersion(migrations: MigrationLike[] = MIGRATIONS as unknown as MigrationLike[]): number {
  const steps = registeredMigrations(migrations);
  return steps.length ? steps[steps.length - 1].timestamp : 0;
}

export interface ForwardPlan {
  /** False when this backup cannot be restored into the running application. */
  supported: boolean;
  /** `current` restores rows as they are; `forward` replays migrations. */
  mode: 'current' | 'forward';
  code: string;
  /** Persian, administrator-facing refusal reason. Empty when supported. */
  message: string;
  /** Schema version recorded in the backup. */
  from: number;
  /** Schema version of the running application. */
  to: number;
  steps: MigrationStep[];
}

function refuse(code: string, message: string, from: number, to: number): ForwardPlan {
  return { supported: false, mode: 'current', code, message, from, to, steps: [] };
}

/**
 * Decides whether a backup's schema version can be brought forward, and which
 * migrations that takes. A backup from a *newer* schema is always refused: the
 * application has no downgrade path and pretending otherwise would silently
 * drop data.
 */
export function planForwardRestore(
  backupVersion: number,
  currentVersion: number,
  migrations: MigrationLike[] = MIGRATIONS as unknown as MigrationLike[]
): ForwardPlan {
  const steps = registeredMigrations(migrations);
  const application = steps.length ? steps[steps.length - 1].timestamp : 0;
  const from = Number(backupVersion);
  const to = Number(currentVersion);

  if (!Number.isFinite(from) || from <= 0) {
    return refuse(
      'INVALID_SCHEMA_VERSION',
      'نسخهٔ شِمای این پشتیبان مشخص نیست؛ نقطهٔ بازیابی معتبری محسوب نمی‌شود.',
      from,
      to
    );
  }
  if (from > application) {
    return refuse(
      'SCHEMA_AHEAD',
      `این پشتیبان از شِمای ${from} ساخته شده و نسخهٔ فعلی برنامه ${application} است؛ بازگردانی به شِمای قدیمی‌تر پشتیبانی نمی‌شود و داده از دست می‌رفت. این پشتیبان را با نسخهٔ همان دوران بازیابی کنید.`,
      from,
      to
    );
  }
  if (to !== application) {
    return refuse(
      'SCHEMA_NOT_CURRENT',
      `پایگاه دادهٔ فعال در نسخهٔ ${to} است اما این نسخهٔ برنامه به ${application} نیاز دارد؛ پیش از بازیابی، مهاجرت‌ها را کامل کنید.`,
      from,
      to
    );
  }
  if (!steps.some((step) => step.timestamp === from)) {
    return refuse(
      'UNKNOWN_SCHEMA_VERSION',
      `نسخهٔ شِمای پشتیبان (${from}) با هیچ‌یک از مهاجرت‌های شناخته‌شدهٔ این نسخه از برنامه نمی‌خواند؛ بازیابی برای جلوگیری از بازسازی نادرست شِما متوقف شد.`,
      from,
      to
    );
  }
  if (from === application) {
    return { supported: true, mode: 'current', code: 'CURRENT', message: '', from, to, steps: [] };
  }
  return {
    supported: true,
    mode: 'forward',
    code: 'FORWARD',
    message: '',
    from,
    to,
    steps: steps.filter((step) => step.timestamp > from)
  };
}

export interface ForwardRestoreOptions {
  /** Validated staging schema name (`cmec_restore_<12 hex>`). */
  schema: string;
  filePath: string;
  key: Buffer;
  backupId: string;
  manifest: BackupManifest;
  plan: ForwardPlan;
  migrations?: MigrationLike[];
  onStage?: (stage: string, progress: number) => Promise<void> | void;
}

export interface ForwardRestoreResult {
  counts: Record<string, number>;
  validation: Record<string, unknown>;
  appliedMigrations: string[];
}

function tableMap(tables: SnapshotTable[]): Map<string, SnapshotTable> {
  return new Map(tables.map((table) => [table.name, table]));
}

function columnNames(table: SnapshotTable | undefined): Set<string> {
  return new Set((table?.columns || []).map((column) => column.name));
}

/**
 * Tenant-boundary and ownership invariants, restricted to the columns the
 * staged schema actually has, so the same checks work for every version.
 */
export function tenantChecks(
  schema: string,
  tables: Map<string, SnapshotTable>
): { sql: string; names: string[] } {
  const parts: string[] = [];
  const names: string[] = [];
  const has = (table: string, columns: string[]) => {
    const found = tables.get(table);
    if (!found) return false;
    const present = columnNames(found);
    return columns.every((column) => present.has(column));
  };
  const add = (label: string, requires: Array<[string, string[]]>, body: string) => {
    if (!requires.every(([table, columns]) => has(table, columns))) return;
    names.push(label);
    parts.push(`SELECT '${label}' AS check_name, count(*)::int AS violations FROM ${body}`);
  };
  const t = (name: string) => qualified(schema, name);

  add(
    'students.class_workspace',
    [
      ['students', ['workspace_id', 'class_id']],
      ['classes', ['id', 'workspace_id']]
    ],
    `${t('students')} st JOIN ${t('classes')} c ON c.id = st.class_id
      WHERE st.class_id IS NOT NULL AND st.workspace_id <> c.workspace_id`
  );
  add(
    'students.workspace_present',
    [
      ['students', ['workspace_id']],
      ['workspaces', ['id']]
    ],
    `${t('students')} st LEFT JOIN ${t('workspaces')} w ON w.id = st.workspace_id WHERE w.id IS NULL`
  );
  add(
    'enrollments.student_workspace',
    [
      ['student_enrollments', ['workspace_id', 'student_id']],
      ['students', ['id', 'workspace_id']]
    ],
    `${t('student_enrollments')} e JOIN ${t('students')} st ON st.id = e.student_id
      WHERE e.workspace_id <> st.workspace_id`
  );
  add(
    'enrollments.class_workspace',
    [
      ['student_enrollments', ['workspace_id', 'class_id']],
      ['classes', ['id', 'workspace_id']]
    ],
    `${t('student_enrollments')} e JOIN ${t('classes')} c ON c.id = e.class_id
      WHERE e.class_id IS NOT NULL AND e.workspace_id <> c.workspace_id`
  );
  add(
    'attempts.assignment_workspace',
    [
      ['exam_attempts', ['workspace_id', 'assignment_id']],
      ['exam_assignments', ['id', 'workspace_id']]
    ],
    `${t('exam_attempts')} a JOIN ${t('exam_assignments')} asg ON asg.id = a.assignment_id
      WHERE a.workspace_id <> asg.workspace_id`
  );
  add(
    'grading.attempt_workspace',
    [
      ['grading_records', ['workspace_id', 'attempt_id']],
      ['exam_attempts', ['id', 'workspace_id']]
    ],
    `${t('grading_records')} g JOIN ${t('exam_attempts')} a ON a.id = g.attempt_id
      WHERE g.workspace_id <> a.workspace_id`
  );
  add(
    'workspaces.owner_present',
    [
      ['workspaces', ['owner_user_id']],
      ['users', ['id']]
    ],
    `${t('workspaces')} w LEFT JOIN ${t('users')} u ON u.id = w.owner_user_id
      WHERE w.owner_user_id IS NOT NULL AND u.id IS NULL`
  );

  return { sql: parts.join(' UNION ALL '), names };
}

async function runInvariants(qr: QueryRunner, schema: string, tables: Map<string, SnapshotTable>) {
  const checks = tenantChecks(schema, tables);
  let violations = 0;
  if (checks.sql) {
    const rows = (await qr.query(checks.sql)) as any[];
    const broken = rows.filter((row) => Number(row.violations) > 0);
    violations = broken.reduce((sum, row) => sum + Number(row.violations), 0);
    if (broken.length) {
      throw new Error(`restored data breaks tenant boundaries (${broken.map((row) => row.check_name).join(', ')})`);
    }
  }
  const references = referenceChecks(schema, new Set(tables.keys()));
  let fileReferenceChecks = 0;
  if (references.sql) {
    const rows = (await qr.query(references.sql)) as any[];
    fileReferenceChecks = rows.length;
    const broken = rows.filter((row) => Number(row.orphans) > 0);
    if (broken.length) {
      throw new Error(`restored data has broken file references (${broken.map((row) => row.reference).join(', ')})`);
    }
  }
  return { tenantChecks: checks.names.length, tenantViolations: violations, fileReferenceChecks };
}

/**
 * Compares the migrated staging schema with the live one. A difference means
 * the replay did not reproduce this application's schema, so the rows cannot be
 * promoted safely.
 */
export async function validateStagedSchema(qr: QueryRunner, schema: string): Promise<{
  tables: number;
  rows: number;
  tenantChecks: number;
  tenantViolations: number;
  fileReferenceChecks: number;
  emptiedTables: string[];
}> {
  const staged = includedTables(await discoverTables(qr, schema));
  const live = includedTables(await discoverTables(qr, 'public'));
  const stagedByName = tableMap(staged);
  const liveByName = tableMap(live);

  const missing = Array.from(liveByName.keys()).filter((name) => !stagedByName.has(name));
  const unexpected = Array.from(stagedByName.keys()).filter((name) => !liveByName.has(name));
  if (missing.length || unexpected.length) {
    throw new Error(
      `restored schema does not match the current schema (missing: ${missing.slice(0, 3).join(', ') || '-'}; unexpected: ${
        unexpected.slice(0, 3).join(', ') || '-'
      })`
    );
  }
  const columnGaps: string[] = [];
  for (const [name, liveTable] of liveByName) {
    const stagedColumns = columnNames(stagedByName.get(name));
    const absent = liveTable.columns.map((column) => column.name).filter((column) => !stagedColumns.has(column));
    if (absent.length) columnGaps.push(`${name}.${absent.join('/')}`);
  }
  if (columnGaps.length) {
    throw new Error(`restored schema is missing columns (${columnGaps.slice(0, 3).join(', ')})`);
  }

  const invariants = await runInvariants(qr, schema, stagedByName);

  let rows = 0;
  const emptied: string[] = [];
  for (const table of staged) {
    const [count] = await qr.query(`SELECT count(*)::int AS total FROM ${qualified(schema, table.name)}`);
    const total = Number(count?.total || 0);
    rows += total;
    if (total === 0) emptied.push(table.name);
  }

  return {
    tables: staged.length,
    rows,
    tenantChecks: invariants.tenantChecks,
    tenantViolations: invariants.tenantViolations,
    fileReferenceChecks: invariants.fileReferenceChecks,
    emptiedTables: emptied
  };
}

/**
 * Copies the staged rows into the live schema inside the caller's transaction.
 * The live tables are truncated first, in one statement, so the swap is all or
 * nothing; rows go in dependency order, so the live foreign keys are satisfied
 * as they are written.
 */
export async function promoteStaging(
  qr: QueryRunner,
  options: { schema: string }
): Promise<{ counts: Record<string, number>; validation: Record<string, unknown> }> {
  const schema = options.schema;
  if (!isStagingSchemaName(schema)) throw new Error('restore staging schema name is not valid');

  const liveAll = await discoverTables(qr, 'public');
  const liveByName = tableMap(liveAll);
  const live = includedTables(liveAll);
  const stagedByName = tableMap(await discoverTables(qr, schema));
  const order = dependencyOrder(
    live.map((table) => table.name),
    await foreignKeyEdges(qr, 'public')
  );

  const counts: Record<string, number> = {};
  for (const name of order) {
    const [count] = await qr.query(`SELECT count(*)::int AS total FROM ${qualified(schema, name)}`);
    counts[name] = Number(count?.total || 0);
  }

  const resetExcluded = RESET_EXCLUDED.filter((name) => liveByName.has(name));
  const truncate = [...order, ...resetExcluded];
  const guardRows = await qr.query(
    `SELECT 1 FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'audit_events' AND n.nspname = 'public' AND t.tgname = 'audit_events_no_truncate'`
  );
  const auditGuard = guardRows.length > 0;
  if (auditGuard) await qr.query(`ALTER TABLE ${qualified('public', 'audit_events')} DISABLE TRIGGER audit_events_no_truncate`);
  try {
    await qr.query(`TRUNCATE TABLE ${truncate.map((name) => qualified('public', name)).join(', ')} CASCADE`);
  } finally {
    if (auditGuard) await qr.query(`ALTER TABLE ${qualified('public', 'audit_events')} ENABLE TRIGGER audit_events_no_truncate`);
  }

  for (const name of order) {
    const table = liveByName.get(name)!;
    const columns = writableColumns(table);
    const stagedColumns = columnNames(stagedByName.get(name));
    const absent = columns.filter((column) => !stagedColumns.has(column.name));
    if (absent.length) {
      throw new Error(`restored data is missing column ${name}.${absent[0].name}`);
    }
    const list = columns.map((column) => quoteIdent(column.name)).join(', ');
    const override = columns.some((column) => column.identity && column.identityGeneration === 'ALWAYS')
      ? ' OVERRIDING SYSTEM VALUE'
      : '';
    await qr.query(
      `INSERT INTO ${qualified('public', name)} (${list})${override}
       SELECT ${list} FROM ${qualified(schema, name)}`
    );
  }

  let rows = 0;
  for (const name of order) {
    const [count] = await qr.query(`SELECT count(*)::int AS total FROM ${qualified('public', name)}`);
    const total = Number(count?.total || 0);
    if (total !== counts[name]) throw new Error(`restored table ${name} did not keep its row count`);
    rows += total;
  }

  const invariants = await runInvariants(qr, 'public', liveByName);

  return {
    counts,
    validation: {
      promoted: true,
      tables: order.length,
      rows,
      tenantChecks: invariants.tenantChecks,
      tenantViolations: invariants.tenantViolations,
      fileReferenceChecks: invariants.fileReferenceChecks
    }
  };
}

/**
 * Runs the whole staged restore. The caller owns the transaction: this function
 * never commits, and a thrown error is the signal to roll everything back.
 */
export async function executeForwardRestore(
  qr: QueryRunner,
  options: ForwardRestoreOptions
): Promise<ForwardRestoreResult> {
  const schema = options.schema;
  if (!isStagingSchemaName(schema)) throw new Error('restore staging schema name is not valid');
  if (options.plan.mode !== 'forward') throw new Error('forward restore requires a forward plan');
  const migrations = options.migrations || (MIGRATIONS as unknown as MigrationLike[]);
  const report = options.onStage || (() => undefined);

  await qr.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
  // Everything the replay creates resolves inside the staging schema first, so
  // the migrations build this schema, not the live one.
  await qr.query(`SET LOCAL search_path TO ${quoteIdent(schema)}, public`);

  await report('building_schema', 42);
  const replay = registeredMigrations(migrations).filter((step) => step.timestamp <= options.plan.from);
  for (const step of replay) {
    try {
      await new (step.migration as any)().up(qr);
    } catch (error) {
      throw new Error(`schema replay failed at ${step.name}: ${(error as Error).message}`);
    }
  }

  await report('loading_archive', 50);
  const loaded = await applyArchiveIntoSchema(qr, {
    schema,
    filePath: options.filePath,
    key: options.key,
    backupId: options.backupId,
    manifest: options.manifest,
    onProgress: (progress, stage) => report(stage, progress)
  });

  await report('migrating_forward', 78);
  const applied: string[] = [];
  for (const step of options.plan.steps) {
    try {
      await new (step.migration as any)().up(qr);
      applied.push(step.name);
    } catch (error) {
      throw new Error(`forward migration ${step.name} failed: ${(error as Error).message}`);
    }
  }

  // Promotion and its validation must resolve to the live schema.
  await qr.query(`SET LOCAL search_path TO public`);

  await report('validating', 88);
  const staged = await validateStagedSchema(qr, schema);
  // A migration may legitimately merge or delete rows, but no table that had
  // rows may end up empty — that is data loss, not migration.
  const emptied = staged.emptiedTables.filter((name) => Number(loaded.counts[name] || 0) > 0);
  if (emptied.length) {
    throw new Error(`forward migration emptied tables that held data (${emptied.slice(0, 3).join(', ')})`);
  }

  await report('promoting', 92);
  const promoted = await promoteStaging(qr, { schema });

  return {
    counts: promoted.counts,
    appliedMigrations: applied,
    validation: {
      ...loaded.validation,
      ...promoted.validation,
      restoreMode: 'forward',
      fromSchema: options.plan.from,
      toSchema: options.plan.to,
      forwardMigrations: applied,
      stagedTables: staged.tables,
      stagedRows: staged.rows,
      stagedTenantChecks: staged.tenantChecks,
      stagedFileReferenceChecks: staged.fileReferenceChecks
    }
  };
}

/**
 * Removes one staging schema. Returns false for a name this module did not
 * create (so nothing outside the namespace can ever be dropped) and lets a real
 * failure propagate, because the caller has to report it.
 */
export async function dropStagingSchema(
  db: { query(sql: string, params?: unknown[]): Promise<any> },
  schema: string
): Promise<boolean> {
  if (!isStagingSchemaName(schema)) return false;
  await db.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
  return true;
}

/**
 * Staging schemas left behind by a process that died between its commit and its
 * cleanup. Only schemas this module could have created are considered, and one
 * belonging to a restore that is still in flight is left alone.
 */
export async function abandonedStagingSchemas(
  db: { query(sql: string, params?: unknown[]): Promise<any> }
): Promise<string[]> {
  const rows = (await db.query(`SELECT nspname FROM pg_namespace WHERE nspname ~ '^cmec_restore_[0-9a-f]{12}$'`)) as any[];
  const active = (await db.query(
    `SELECT id FROM backup_restore_jobs WHERE status IN ('queued', 'running', 'validating')`
  )) as any[];
  const activePrefixes = new Set(
    active.map((row) => String(row.id || '').replace(/-/g, '').toLowerCase().slice(0, 12))
  );
  return rows
    .map((row) => String(row.nspname))
    .filter((name) => isStagingSchemaName(name))
    .filter((name) => !activePrefixes.has(name.slice(STAGING_PREFIX.length)));
}
