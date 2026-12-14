import type { QueryRunner } from 'typeorm';
import { MIGRATIONS } from '../../database/migrations';
import {
  applyArchiveIntoSchema,
  cascadeExtraTables,
  dependencyOrder,
  discoverTables,
  EXCLUDED_TABLES,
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
 * Isolation from the live schema. Every replayed statement is written with
 * unqualified names, so its target is decided by `search_path`. Two mechanisms
 * make sure a replay can never alter the live schema before promotion:
 *
 *  - **Ordering.** `search_path` is `staging, public`, so a name that exists in
 *    the staging schema always resolves there. Every object the registry
 *    references is created by a migration at or before the one using it, and
 *    every migration at or before the archive's version is replayed first, so
 *    those objects exist in staging. (`public` stays on the path only because
 *    extension objects — the `gin_trgm_ops` operator class from `pg_trgm` —
 *    live there and cannot be resolved without it; PostgreSQL has no
 *    read-only schema in `search_path`, and creating an event trigger to veto
 *    DDL needs superuser rights this application does not have.)
 *  - **Detection.** The live schema's structure and the live tables' row
 *    counters are captured before the replay and compared after *every*
 *    migration, after the archive load and after every forward migration. A
 *    single difference aborts the restore, naming the migration and the object.
 *    All DDL and DML is transactional, so the abort rolls it back: nothing can
 *    reach a commit. Both halves are proven available before the replay starts:
 *    a server that is not collecting row counters (`track_counts` off) would
 *    make the second half blind, so the restore refuses instead of running
 *    with it.
 *
 * The residual risk is therefore a lock, never a change: a migration that
 * reached a live object would hold a lock on it until the abort rolled the
 * transaction back. `migration-isolation.test.ts` statically proves that no
 * registered migration references an object the replay has not created.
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

/**
 * Every registered migration, in the order TypeORM applies them — validated,
 * never guessed.
 *
 * A migration whose name carries no timestamp, two migrations sharing one, a
 * duplicate class, or an array whose order disagrees with the timestamps makes
 * the mapping from "schema version" to "the migration that produced it"
 * ambiguous. A restore that guessed in that state could replay the wrong
 * subset, so it refuses instead.
 */
export function registeredMigrations(migrations: MigrationLike[] = MIGRATIONS as unknown as MigrationLike[]): MigrationStep[] {
  if (!Array.isArray(migrations) || !migrations.length) throw new Error('the migration registry is empty');
  const steps: MigrationStep[] = [];
  const names = new Set<string>();
  const timestamps = new Set<number>();
  for (const migration of migrations) {
    const name = migrationName(migration);
    if (!name) throw new Error('a registered migration has no class name');
    if (names.has(name)) throw new Error(`migration ${name} is registered more than once`);
    names.add(name);
    const timestamp = migrationTimestamp(name);
    if (!timestamp) throw new Error(`migration ${name} carries no numeric timestamp, so its schema version is ambiguous`);
    if (timestamps.has(timestamp)) throw new Error(`two registered migrations share the timestamp ${timestamp}`);
    timestamps.add(timestamp);
    steps.push({ name, timestamp, migration });
  }
  for (let index = 1; index < steps.length; index += 1) {
    if (steps[index].timestamp < steps[index - 1].timestamp) {
      throw new Error(
        `migration registry order does not match timestamp order (${steps[index - 1].name} then ${steps[index].name}); TypeORM would apply them in a different order than a restore would`
      );
    }
  }
  return steps;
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

// ------------------------------------------------------- live-schema isolation

type Queryable = { query(sql: string, params?: unknown[]): Promise<any> };

/** A schema's structure, plus the row counters this transaction has touched. */
export interface SchemaState {
  structure: Map<string, string>;
  rows: Map<string, string>;
}

/**
 * Everything about a schema that a migration could change, as comparable
 * strings: tables, columns (type, nullability, default, identity, generated),
 * constraints, indexes, sequences, triggers, enums and functions, plus the row
 * counters PostgreSQL keeps for the current transaction.
 *
 * This is the evidence the isolation guard uses. It is deliberately structural
 * rather than a checksum, so a violation can be named instead of just detected.
 */
export async function schemaState(db: Queryable, schema: string): Promise<SchemaState> {
  const structure = new Map<string, string>();
  const rows = new Map<string, string>();
  // PostgreSQL renders object definitions with the schema qualifier when the
  // object is not the one a bare name would resolve to — which changes as soon
  // as the staging schema holds a same-named table. Stripping both qualifiers
  // makes the fingerprint independent of search_path and of which schema is
  // being read.
  const normalize = (value: unknown): string =>
    String(value ?? '')
      .replaceAll(`"${schema}".`, '')
      .replaceAll(`${schema}.`, '')
      .replaceAll('"public".', '')
      .replaceAll('public.', '');

  const tables = await db.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
    [schema]
  );
  for (const row of tables as any[]) structure.set(`table:${row.table_name}`, 'table');

  const columns = await db.query(
    `SELECT c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable,
            COALESCE(c.column_default, ''), c.is_identity, COALESCE(c.identity_generation, ''), c.is_generated
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = $1 AND t.table_type = 'BASE TABLE'`,
    [schema]
  );
  for (const row of columns as any[]) {
    structure.set(
      `column:${row.table_name}.${row.column_name}`,
      [
        row.data_type,
        row.udt_name,
        row.is_nullable,
        row.column_default,
        row.is_identity,
        row.identity_generation,
        row.is_generated
      ].join('|')
    );
  }

  const constraints = await db.query(
    `SELECT c.conname, c2.relname AS relation, c.contype, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_class c2 ON c2.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1`,
    [schema]
  );
  for (const row of constraints as any[]) {
    structure.set(`constraint:${row.relation}.${row.conname}`, `${row.contype}|${normalize(row.definition)}`);
  }

  const indexes = await db.query(`SELECT indexname, tablename, indexdef FROM pg_indexes WHERE schemaname = $1`, [schema]);
  for (const row of indexes as any[]) {
    structure.set(`index:${row.indexname}`, `${row.tablename}|${normalize(row.indexdef)}`);
  }

  const sequences = await db.query(`SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = $1`, [
    schema
  ]);
  for (const row of sequences as any[]) structure.set(`sequence:${row.sequence_name}`, 'sequence');

  const triggers = await db.query(
    `SELECT t.tgname, c.relname, pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal`,
    [schema]
  );
  for (const row of triggers as any[]) {
    structure.set(`trigger:${row.relname}.${row.tgname}`, normalize(row.definition));
  }

  const enums = await db.query(
    `SELECT t.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS labels
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       LEFT JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE n.nspname = $1 AND t.typtype = 'e'
      GROUP BY t.typname`,
    [schema]
  );
  for (const row of enums as any[]) structure.set(`enum:${row.typname}`, String(row.labels || ''));

  // The definition, not just the signature: `ALTER FUNCTION` on a name the
  // replay did not create would leave the identity arguments untouched and only
  // change the body or its configuration, so a signature-only fingerprint could
  // not see it. Functions installed by an extension (pg_trgm, uuid-ossp) live in
  // the same schema but are not part of this application's schema, so they are
  // excluded — no migration installs or edits them.
  const functions = await db.query(
    `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
            md5(pg_get_functiondef(p.oid)) AS definition
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
        )`,
    [schema]
  );
  for (const row of functions as any[]) {
    structure.set(`function:${row.proname}(${normalize(row.args)})`, String(row.definition || ''));
  }

  const activity = await db.query(
    `SELECT relname, n_tup_ins, n_tup_upd, n_tup_del FROM pg_stat_xact_user_tables WHERE schemaname = $1`,
    [schema]
  );
  for (const row of activity as any[]) {
    const counters = [row.n_tup_ins, row.n_tup_upd, row.n_tup_del].map(Number);
    if (counters.some((value) => value !== 0)) rows.set(`rows:${row.relname}`, counters.join('|'));
  }

  return { structure, rows };
}

/** The objects that differ between two states, named exactly. */
export function stateDifference(before: SchemaState, after: SchemaState): string[] {
  const changed: string[] = [];
  for (const [key, value] of after.structure) {
    if (before.structure.get(key) !== value) changed.push(key);
  }
  for (const key of before.structure.keys()) {
    if (!after.structure.has(key)) changed.push(`${key} (removed)`);
  }
  for (const [key, value] of after.rows) {
    if (before.rows.get(key) !== value) changed.push(`${key} (row counters moved)`);
  }
  return changed.sort();
}

/**
 * Fails closed if the live schema moved during `context`. All DDL and DML is
 * transactional, so throwing here rolls the change back; nothing can commit.
 * Returns the new baseline, so a caller can compare incrementally.
 */
export async function assertLiveSchemaUntouched(
  db: Queryable,
  before: SchemaState,
  context: string
): Promise<SchemaState> {
  const after = await schemaState(db, 'public');
  const changed = stateDifference(before, after);
  if (changed.length) {
    throw new Error(
      `restore isolation violated during ${context}: the live schema changed (${changed.slice(0, 5).join(', ')})`
    );
  }
  return after;
}

/**
 * The row-counter half of the guard only exists while PostgreSQL collects
 * statistics. With `track_counts` off, a migration that wrote into a live table
 * would move rows without moving any counter — the structure would be identical
 * and the guard would pass. The restore therefore refuses to start rather than
 * run with half a guard.
 */
export async function assertRowCountersEnabled(db: Queryable): Promise<void> {
  const rows = (await db.query('SHOW track_counts')) as any[];
  const value = String(rows?.[0]?.track_counts ?? '')
    .trim()
    .toLowerCase();
  if (value !== 'on') {
    throw new Error(
      `restore isolation cannot be verified: PostgreSQL is not collecting row counters (track_counts is ${value || 'unknown'}), so a write to the live schema would be invisible to the guard`
    );
  }
}

/** Extensions whose objects were installed inside `schema`. */
export async function extensionsInSchema(db: Queryable, schema: string): Promise<string[]> {
  const rows = await db.query(
    `SELECT e.extname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = $1`,
    [schema]
  );
  return (rows as any[]).map((row) => String(row.extname));
}

/**
 * Defined in `backup.snapshot` beside the foreign-key discovery it uses, and
 * re-exported here because both promotion paths — the staged one below and the
 * same-version restore — refuse a cascade that reaches outside the restore set.
 */
export { cascadeExtraTables };

/**
 * After rows are copied with explicit ids, a sequence still holds the value it
 * had before the cutover. If the archive's ids are above it, the next insert
 * collides with a restored row. Every sequence owned by a live column is moved
 * past the highest restored value (or back to its empty state for an empty
 * table).
 */
export async function resyncSequences(qr: QueryRunner): Promise<string[]> {
  const rows = await qr.query(
    `SELECT c.relname AS table_name, a.attname AS column_name,
            pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS sequence_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL`
  );
  const resynced: string[] = [];
  for (const row of rows as any[]) {
    const [value] = await qr.query(
      `SELECT max(${quoteIdent(row.column_name)})::text AS maximum FROM ${qualified('public', row.table_name)}`
    );
    const maximum = value?.maximum;
    if (maximum === null || maximum === undefined) {
      await qr.query(`SELECT setval($1::regclass, 1, false)`, [row.sequence_name]);
    } else {
      await qr.query(`SELECT setval($1::regclass, $2::bigint, true)`, [row.sequence_name, maximum]);
    }
    resynced.push(`${row.table_name}.${row.column_name}`);
  }
  return resynced;
}

// ------------------------------------------------------------ schema parity

export interface SchemaComparison {
  columnsCompared: number;
  /** Differences that make the promotion unsafe; a non-empty list refuses the restore. */
  blocking: string[];
  /**
   * Differences that are enforced by the live objects at promotion instead of
   * by the staged copy, with the reason recorded here.
   */
  reported: string[];
  counts: { constraints: number; indexes: number; sequences: number; triggers: number };
}

interface ColumnShape {
  type: string;
  nullable: string;
  identity: string;
  generated: string;
  default: string;
}

async function columnShapes(db: Queryable, schema: string): Promise<Map<string, ColumnShape>> {
  const rows = await db.query(
    `SELECT c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable,
            COALESCE(c.column_default, '') AS column_default, c.is_identity,
            COALESCE(c.identity_generation, '') AS identity_generation, c.is_generated
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = $1 AND t.table_type = 'BASE TABLE'`,
    [schema]
  );
  const shapes = new Map<string, ColumnShape>();
  for (const row of rows as any[]) {
    shapes.set(`${row.table_name}.${row.column_name}`, {
      type: `${row.data_type}/${row.udt_name}`,
      nullable: String(row.is_nullable),
      identity: `${row.is_identity}/${row.identity_generation}`,
      generated: String(row.is_generated),
      default: String(row.column_default)
    });
  }
  return shapes;
}

function objectsOf(state: SchemaState, prefix: string): Map<string, string> {
  const objects = new Map<string, string>();
  for (const [key, value] of state.structure) {
    if (key.startsWith(prefix)) objects.set(key.slice(prefix.length), value);
  }
  return objects;
}

/**
 * Compares the migrated staging schema with the live one, object by object.
 *
 * **Blocking** — the copy itself would be wrong: a table or column that only
 * one side has, a column whose type, nullability, identity or generated
 * property differs, and an object this release creates that the live schema
 * lacks (a constraint or trigger the promotion would not enforce).
 *
 * **Reported** — present on one side only, and enforced by the live object at
 * promotion rather than by the staged copy: a live constraint, index, trigger
 * or sequence the staging schema does not have, and column defaults (promotion
 * writes every writable column explicitly, so a default never applies).
 *
 * A constraint skipped in staging by a bare-name catalog query is therefore
 * reported, not blocking — and the live table still rejects violating rows when
 * they are inserted.
 */
export async function compareSchemas(qr: QueryRunner, schema: string): Promise<SchemaComparison> {
  const staged = await schemaState(qr, schema);
  const live = await schemaState(qr, 'public');
  const blocking: string[] = [];
  const reported: string[] = [];

  // Tables outside a backup (the migration table, the backup history) are not
  // part of the restored schema and are compared nowhere.
  const excluded = (table: string) => Boolean(EXCLUDED_TABLES[table]);
  const tableOfColumn = (name: string) => name.split('.')[0];
  const stagedColumns = await columnShapes(qr, schema);
  const liveColumns = await columnShapes(qr, 'public');
  let columnsCompared = 0;
  for (const [name, liveShape] of liveColumns) {
    if (excluded(tableOfColumn(name))) continue;
    const stagedShape = stagedColumns.get(name);
    if (!stagedShape) {
      blocking.push(`${name} (missing from the restored schema)`);
      continue;
    }
    columnsCompared += 1;
    for (const property of ['type', 'nullable', 'identity', 'generated'] as const) {
      if (liveShape[property] !== stagedShape[property]) {
        blocking.push(`${name} (${property} ${stagedShape[property]} vs ${liveShape[property]})`);
      }
    }
    if (liveShape.default !== stagedShape.default) {
      reported.push(`${name} (default differs; the promotion writes the column explicitly)`);
    }
  }
  for (const name of stagedColumns.keys()) {
    if (!liveColumns.has(name) && !excluded(tableOfColumn(name))) blocking.push(`${name} (not in the live schema)`);
  }

  const compareObjects = (
    prefix: string,
    label: string,
    stagedOnlyIsBlocking: boolean,
    relationOf: (name: string, value: string) => string
  ) => {
    const stagedObjects = objectsOf(staged, prefix);
    const liveObjects = objectsOf(live, prefix);
    let compared = 0;
    for (const [name, value] of liveObjects) {
      if (excluded(relationOf(name, value))) continue;
      compared += 1;
      const stagedValue = stagedObjects.get(name);
      if (stagedValue === undefined) {
        reported.push(`${label} ${name} (live only; enforced by the live table during promotion)`);
      } else if (stagedValue !== value) {
        blocking.push(`${label} ${name} (definition differs)`);
      }
    }
    for (const [name, value] of stagedObjects) {
      if (!liveObjects.has(name) && !excluded(relationOf(name, value))) {
        compared += 1;
        const message = `${label} ${name} (staged only; the live schema lacks an object this release creates)`;
        if (stagedOnlyIsBlocking) blocking.push(message);
        else reported.push(message);
      }
    }
    return compared;
  };

  const byRelation = (name: string) => name.split('.')[0];
  const byValueRelation = (_name: string, value: string) => value.split('|')[0];

  const constraints = compareObjects('constraint:', 'constraint', true, byRelation);
  const triggers = compareObjects('trigger:', 'trigger', true, byRelation);
  const indexes = compareObjects('index:', 'index', false, byValueRelation);
  const sequences = compareObjects('sequence:', 'sequence', false, () => '');

  return {
    columnsCompared,
    blocking,
    reported,
    counts: {
      constraints,
      indexes,
      sequences,
      triggers
    }
  };
}

/**
 * Compares the migrated staging schema with the live one. A blocking difference
 * means the replay did not reproduce this application's schema, so the rows
 * cannot be promoted safely.
 */
export async function validateStagedSchema(qr: QueryRunner, schema: string): Promise<{
  tables: number;
  rows: number;
  tenantChecks: number;
  tenantViolations: number;
  fileReferenceChecks: number;
  emptiedTables: string[];
  schema: SchemaComparison;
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

  const comparison = await compareSchemas(qr, schema);
  if (comparison.blocking.length) {
    throw new Error(
      `restored schema differs from the live schema in a way that cannot be promoted (${comparison.blocking
        .slice(0, 4)
        .join('; ')})`
    );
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
    emptiedTables: emptied,
    schema: comparison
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
  const edges = await foreignKeyEdges(qr, 'public');
  const order = dependencyOrder(
    live.map((table) => table.name),
    edges
  );

  const counts: Record<string, number> = {};
  for (const name of order) {
    const [count] = await qr.query(`SELECT count(*)::int AS total FROM ${qualified(schema, name)}`);
    counts[name] = Number(count?.total || 0);
  }

  const resetExcluded = RESET_EXCLUDED.filter((name) => liveByName.has(name));
  const truncate = [...order, ...resetExcluded];

  // TRUNCATE … CASCADE empties every table that references one of the listed
  // ones, transitively. If that reaches beyond the set this restore intends to
  // replace, it would destroy data the restore deliberately keeps (the backup
  // history, the migration table), so it is a refusal, not a warning.
  const extra = cascadeExtraTables(truncate, edges);
  if (extra.length) {
    throw new Error(
      `refusing to promote: TRUNCATE CASCADE would also empty tables outside the restore set (${extra
        .slice(0, 4)
        .join(', ')})`
    );
  }

  // Tables the restore keeps on purpose: everything excluded from a backup and
  // not deliberately emptied. Their counts must survive the cutover unchanged.
  const preserved = Object.keys(EXCLUDED_TABLES)
    .filter((name) => liveByName.has(name) && !resetExcluded.includes(name))
    .sort();
  const preservedBefore: Record<string, number> = {};
  for (const name of preserved) {
    const [count] = await qr.query(`SELECT count(*)::int AS total FROM ${qualified('public', name)}`);
    preservedBefore[name] = Number(count?.total || 0);
  }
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

  for (const name of preserved) {
    const [count] = await qr.query(`SELECT count(*)::int AS total FROM ${qualified('public', name)}`);
    const total = Number(count?.total || 0);
    if (total !== preservedBefore[name]) {
      throw new Error(`restore changed ${name}, a table it must preserve (${preservedBefore[name]} → ${total} rows)`);
    }
  }

  // Rows were copied with their original ids; the sequences still hold their
  // pre-restore values, so the next insert would collide with a restored row.
  const sequences = await resyncSequences(qr);

  const invariants = await runInvariants(qr, 'public', liveByName);

  return {
    counts,
    validation: {
      promoted: true,
      tables: order.length,
      rows,
      tenantChecks: invariants.tenantChecks,
      tenantViolations: invariants.tenantViolations,
      fileReferenceChecks: invariants.fileReferenceChecks,
      preservedTables: preserved.length,
      sequencesResynced: sequences.length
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

  // Half of the guard below is row counters; without them it would be blind.
  await assertRowCountersEnabled(qr);

  await qr.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
  // Every unqualified name resolves inside the staging schema first, so the
  // migrations build this schema, not the live one. `public` stays on the path
  // only because extension objects (the `gin_trgm_ops` operator class from
  // `pg_trgm`) live there; the guard below proves nothing in it moved.
  await qr.query(`SET LOCAL search_path TO ${quoteIdent(schema)}, public`);

  // The evidence every phase is judged against: the live schema exactly as it
  // is now. All DDL and DML is transactional, so a difference found below is
  // rolled back with everything else — it can never reach the commit.
  let liveState = await schemaState(qr, 'public');

  await report('building_schema', 42);
  const replay = registeredMigrations(migrations).filter((step) => step.timestamp <= options.plan.from);
  for (const step of replay) {
    try {
      await new (step.migration as any)().up(qr);
    } catch (error) {
      throw new Error(`schema replay failed at ${step.name}: ${(error as Error).message}`);
    }
    liveState = await assertLiveSchemaUntouched(qr, liveState, `schema replay of ${step.name}`);
  }

  // An extension installed inside the staging schema would be destroyed with
  // it, leaving the database with a broken extension. Refuse, and say which.
  const stagedExtensions = await extensionsInSchema(qr, schema);
  if (stagedExtensions.length) {
    throw new Error(
      `restore isolation violated: extension ${stagedExtensions[0]} was installed inside the restore staging schema and would be destroyed with it; install it in the live database first`
    );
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
  liveState = await assertLiveSchemaUntouched(qr, liveState, 'loading the archive');

  await report('migrating_forward', 78);
  const applied: string[] = [];
  for (const step of options.plan.steps) {
    try {
      await new (step.migration as any)().up(qr);
      applied.push(step.name);
    } catch (error) {
      throw new Error(`forward migration ${step.name} failed: ${(error as Error).message}`);
    }
    liveState = await assertLiveSchemaUntouched(qr, liveState, `forward migration ${step.name}`);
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
      stagedFileReferenceChecks: staged.fileReferenceChecks,
      schemaColumnsCompared: staged.schema.columnsCompared,
      schemaObjectsCompared: staged.schema.counts,
      schemaReportedDifferences: staged.schema.reported.length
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
