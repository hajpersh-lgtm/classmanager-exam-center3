import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { MIGRATIONS } from '../database/migrations';
import {
  cascadeExtraTables,
  compareSchemas,
  executeForwardRestore,
  planForwardRestore,
  registeredMigrations,
  resyncSequences,
  schemaState,
  stagingSchemaName,
  stateDifference,
  type MigrationLike
} from '../modules/backup/backup-restore-forward';
import { applyArchive, exportSnapshot } from '../modules/backup/backup.snapshot';
import { buildHistoricalDatabase, createDatabase, withDatabase } from './backup-history.fixtures';

/**
 * Restore isolation (PR #86 safety audit).
 *
 * A forward restore replays this repository's migrations into a staging schema
 * while the live schema sits in `public` on the same database. Every migration
 * statement is unqualified, so `search_path` decides its target — and a name
 * that is missing from staging would resolve to the live object.
 *
 * Proven here, against real PostgreSQL:
 *
 *  - replaying every registered migration and promoting an archive leaves the
 *    live schema structurally identical;
 *  - a migration that reaches a live-only object is refused, naming the
 *    migration, and the live schema is unchanged after the rollback;
 *  - the parity report names the constraints a bare-name catalog query skips in
 *    staging as *reported* (the live table enforces them) rather than blocking;
 *  - sequences owned by restored columns are moved past the restored ids;
 *  - the migration registry refuses ambiguous history;
 *  - TRUNCATE CASCADE that would reach outside the restore set is refused, on
 *    both the staged promotion and the same-version restore, and a table the
 *    restore preserves cannot move;
 *  - a change to a live function's body is seen by the guard, and a server that
 *    is not collecting row counters refuses the restore instead of running
 *    with half a guard.
 */

const BASE_URL = process.env.DATABASE_URL_TEST || process.env.DATABASE_URL || 'postgres://******@localhost:55432/cmec_test';
const CURRENT_SCHEMA_VERSION = registeredMigrations(MIGRATIONS as unknown as MigrationLike[]).slice(-1)[0].timestamp;
const DB_NAME = `cmec_isolation_${process.pid}_${randomBytes(3).toString('hex')}_test`;
const BACKUP_DIR = path.join('/tmp', `xdars-isolation-backup-${process.pid}-${randomBytes(2).toString('hex')}`);

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'isolation-hmac-key-2026-abcdef';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'isolation-enc-key-2026-abcdef';
process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.BACKUP_SCHEDULER = '0';

// ------------------------------------------------------------------- registry

test('the migration registry refuses an ambiguous history', () => {
  const real = MIGRATIONS as unknown as MigrationLike[];
  const steps = registeredMigrations(real);
  assert.ok(steps.length > 30, 'the real registry is readable');
  assert.deepEqual(
    steps.map((step) => step.timestamp),
    [...steps.map((step) => step.timestamp)].sort((a, b) => a - b),
    'registered order is timestamp order'
  );
  assert.equal(new Set(steps.map((step) => step.timestamp)).size, steps.length, 'timestamps are unique');

  const duplicateTimestamp = class Duplicate1700000000000 {
    async up() {
      /* no-op */
    }
  };
  assert.throws(
    () => registeredMigrations([...real, duplicateTimestamp as any]),
    /share the timestamp 1700000000000/
  );

  const noTimestamp = class MigrationWithoutStamp {
    async up() {
      /* no-op */
    }
  };
  assert.throws(() => registeredMigrations([...real, noTimestamp as any]), /no numeric timestamp/);

  const outOfOrder = [...real];
  const first = outOfOrder[0];
  outOfOrder[0] = outOfOrder[1];
  outOfOrder[1] = first;
  assert.throws(() => registeredMigrations(outOfOrder), /order does not match timestamp order/);

  assert.throws(() => registeredMigrations([]), /registry is empty/);
  // The plan refuses to invent a version that no migration produced.
  assert.equal(planForwardRestore(1700000000050, CURRENT_SCHEMA_VERSION, real).code, 'UNKNOWN_SCHEMA_VERSION');
});

// ---------------------------------------------------------------- pure guards

test('a cascade that would reach outside the restore set is detected', () => {
  const edges = [
    { source: 'classes', target: 'workspaces' },
    { source: 'students', target: 'classes' },
    { source: 'backup_restore_jobs', target: 'backup_records' }
  ];
  assert.deepEqual(cascadeExtraTables(['workspaces', 'classes', 'students'], edges), []);
  assert.deepEqual(cascadeExtraTables(['workspaces'], edges), ['classes', 'students']);
  assert.deepEqual(cascadeExtraTables(['backup_records'], edges), ['backup_restore_jobs']);
});

test('the live-schema guard names exactly what moved', () => {
  const before = {
    structure: new Map([
      ['table:users', 'table'],
      ['column:users.name', 'text|text|NO||NO||NEVER'],
      ['index:users_name_idx', 'users|CREATE INDEX …']
    ]),
    rows: new Map<string, string>()
  };
  const after = {
    structure: new Map([
      ['table:users', 'table'],
      ['column:users.name', 'text|text|YES||NO||NEVER'],
      ['index:users_name_idx', 'users|CREATE INDEX …']
    ]),
    rows: new Map([['rows:users', '1|0|0']])
  };
  const changed = stateDifference(before, after);
  assert.ok(changed.includes('column:users.name'), 'the altered column is named');
  assert.ok(changed.includes('rows:users (row counters moved)'), 'a row write is named');
  assert.equal(changed.some((entry) => entry.includes('users_name_idx')), false, 'an unchanged index is not named');

  const removed = {
    structure: new Map([['table:users', 'table']]),
    rows: new Map<string, string>()
  };
  assert.ok(stateDifference(before, removed).includes('column:users.name (removed)'));
});

// ------------------------------------------------------------------ integration

test('a forward restore never changes the live schema before promotion', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('cannot create a disposable database');
    return;
  }

  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  const live = new DataSource({ type: 'postgres', url: testUrl, entities: [], migrations: MIGRATIONS as any[], synchronize: false });
  await live.initialize();
  await live.runMigrations({ transaction: 'each' });

  const historyName = `${DB_NAME}_history`;
  let historical: DataSource | undefined;
  const archivePath = path.join(BACKUP_DIR, 'isolation-archive.xdars');
  const backupId = randomUUID();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  t.after(async () => {
    await live.destroy().catch(() => undefined);
    await historical?.destroy().catch(() => undefined);
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${historyName} WITH (FORCE)`);
    await admin.end();
  });

  // A genuine archive of schema 3300: the replay then covers every migration.
  assert.ok(await createDatabase(admin, historyName));
  historical = await buildHistoricalDatabase(withDatabase(BASE_URL, historyName), 1700000003300);
  const exported = await exportSnapshot(historical, {
    backupId,
    appVersion: '3.0.0',
    filePath: archivePath,
    key: Buffer.from(process.env.BACKUP_ENCRYPTION_KEY!, 'base64')
  });
  await historical.destroy();
  historical = undefined;

  const schema = stagingSchemaName(randomUUID());
  const plan = planForwardRestore(1700000003300, CURRENT_SCHEMA_VERSION);
  assert.equal(plan.mode, 'forward');

  const queryRunner = live.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();
  try {
    const before = await schemaState(queryRunner, 'public');
    const result = await executeForwardRestore(queryRunner, {
      schema,
      filePath: archivePath,
      key: Buffer.from(process.env.BACKUP_ENCRYPTION_KEY!, 'base64'),
      backupId,
      manifest: exported.manifest,
      plan
    });

    const after = await schemaState(queryRunner, 'public');
    assert.deepEqual(
      [...after.structure.entries()].sort(),
      [...before.structure.entries()].sort(),
      'the live schema is structurally identical after the replay, the load and the promotion'
    );
    assert.equal(after.rows.size > 0, true, 'the promotion did replace the live rows');

    assert.equal(result.validation.promoted, true);
    assert.ok(Number(result.validation.schemaColumnsCompared) > 500, 'columns were compared, not just tables');
    assert.ok(Number(result.validation.preservedTables) > 0, 'tables outside the backup were preserved');
    assert.equal(Number(result.validation.sequencesResynced) >= 1, true, 'owned sequences were resynchronised');

    // Parity: nothing blocking, and the constraints a bare-name catalog query
    // skips in staging are reported — the live table enforces them instead.
    const comparison = await compareSchemas(queryRunner, schema);
    assert.deepEqual(comparison.blocking, []);
    assert.ok(
      comparison.reported.some((entry) => entry.includes('questions_visibility_chk')),
      `expected the skipped check constraint to be reported, got: ${comparison.reported.join('; ')}`
    );
  } finally {
    await queryRunner.rollbackTransaction();
    await queryRunner.release();
  }
});

test('a migration that reaches a live-only object is refused and changes nothing', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('cannot create a disposable database');
    return;
  }
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  const live = new DataSource({ type: 'postgres', url: testUrl, entities: [], migrations: MIGRATIONS as any[], synchronize: false });
  await live.initialize();
  await live.runMigrations({ transaction: 'each' });

  const historyName = `${DB_NAME}_history`;
  let historical: DataSource | undefined;
  const archivePath = path.join(BACKUP_DIR, 'isolation-evil.xdars');
  const backupId = randomUUID();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  t.after(async () => {
    await live.destroy().catch(() => undefined);
    await historical?.destroy().catch(() => undefined);
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${historyName} WITH (FORCE)`);
    await admin.end();
  });

  assert.ok(await createDatabase(admin, historyName));
  historical = await buildHistoricalDatabase(withDatabase(BASE_URL, historyName), 1700000003300);
  const exported = await exportSnapshot(historical, {
    backupId,
    appVersion: '3.0.0',
    filePath: archivePath,
    key: Buffer.from(process.env.BACKUP_ENCRYPTION_KEY!, 'base64')
  });
  await historical.destroy();
  historical = undefined;

  // `migrations` is TypeORM's own table: it exists in the live schema and no
  // migration creates it, so it is exactly the object an unqualified statement
  // would reach in public when the staging schema has none.
  const reachesLive = class ReachesLive1700000000005 {
    async up(q: any) {
      await q.query('ALTER TABLE migrations ADD COLUMN restore_isolation_probe integer');
    }
  };
  const registry = [MIGRATIONS[0], reachesLive, ...MIGRATIONS.slice(1)] as unknown as MigrationLike[];
  const plan = planForwardRestore(1700000003300, CURRENT_SCHEMA_VERSION, registry);

  const queryRunner = live.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();
  let structureBefore: Array<[string, string]> = [];
  try {
    structureBefore = [...(await schemaState(queryRunner, 'public')).structure.entries()].sort();
    await assert.rejects(
      () =>
        executeForwardRestore(queryRunner, {
          schema: stagingSchemaName(randomUUID()),
          filePath: archivePath,
          key: Buffer.from(process.env.BACKUP_ENCRYPTION_KEY!, 'base64'),
          backupId,
          manifest: exported.manifest,
          plan,
          migrations: registry
        }),
      /restore isolation violated during schema replay of ReachesLive1700000000005/
    );
  } finally {
    await queryRunner.rollbackTransaction();
    await queryRunner.release();
  }

  // The same guard must also catch a statement that changes live *rows*
  // without changing any structure.
  const touchesLiveRows = class TouchesLiveRows1700000000006 {
    async up(q: any) {
      await q.query('UPDATE migrations SET name = name');
    }
  };
  const rowRegistry = [MIGRATIONS[0], touchesLiveRows, ...MIGRATIONS.slice(1)] as unknown as MigrationLike[];
  const rowPlan = planForwardRestore(1700000003300, CURRENT_SCHEMA_VERSION, rowRegistry);
  const rowRunner = live.createQueryRunner();
  await rowRunner.connect();
  await rowRunner.startTransaction();
  try {
    await assert.rejects(
      () =>
        executeForwardRestore(rowRunner, {
          schema: stagingSchemaName(randomUUID()),
          filePath: archivePath,
          key: Buffer.from(process.env.BACKUP_ENCRYPTION_KEY!, 'base64'),
          backupId,
          manifest: exported.manifest,
          plan: rowPlan,
          migrations: rowRegistry
        }),
      /restore isolation violated during schema replay of TouchesLiveRows1700000000006: .*rows:migrations \(row counters moved\)/
    );
  } finally {
    await rowRunner.rollbackTransaction();
    await rowRunner.release();
  }

  const after = await schemaState(live, 'public');
  assert.deepEqual([...after.structure.entries()].sort(), structureBefore, 'the live schema is unchanged after the rollback');
  const probe = await live.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'migrations' AND column_name = 'restore_isolation_probe'`
  );
  assert.equal(probe.length, 0, 'the rejected change never reached the live table');
});

test('sequences owned by restored columns move past the restored ids', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('cannot create a disposable database');
    return;
  }
  const live = new DataSource({ type: 'postgres', url: testUrl, entities: [], migrations: MIGRATIONS as any[], synchronize: false });
  await live.initialize();
  t.after(async () => {
    await live.destroy().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });
  await live.runMigrations({ transaction: 'each' });

  const queryRunner = live.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();
  try {
    await queryRunner.query(`CREATE TABLE public.restore_sequence_probe (id serial PRIMARY KEY, note text)`);
    await queryRunner.query(`INSERT INTO public.restore_sequence_probe (note) VALUES ('a'), ('b'), ('c')`);
    // A sequence left behind by an older, smaller dataset.
    await queryRunner.query(`SELECT setval(pg_get_serial_sequence('public.restore_sequence_probe', 'id'), 1, true)`);
    await resyncSequences(queryRunner);
    const [row] = await queryRunner.query(
      `SELECT nextval(pg_get_serial_sequence('public.restore_sequence_probe', 'id'))::int AS next`
    );
    assert.ok(Number(row.next) >= 4, `nextval must be past the highest id, got ${row.next}`);
  } finally {
    await queryRunner.rollbackTransaction();
    await queryRunner.release();
  }
});

/** A disposable database with every migration applied, dropped by the test. */
async function migratedDatabase(t: any): Promise<DataSource | null> {
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('cannot create a disposable database');
    return null;
  }
  const live = new DataSource({
    type: 'postgres',
    url: withDatabase(BASE_URL, DB_NAME),
    entities: [],
    migrations: MIGRATIONS as any[],
    synchronize: false
  });
  await live.initialize();
  t.after(async () => {
    await live.destroy().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });
  await live.runMigrations({ transaction: 'each' });
  return live;
}

test('a restore refuses to run when PostgreSQL is not collecting row counters', async (t) => {
  const live = await migratedDatabase(t);
  if (!live) return;
  const queryRunner = live.createQueryRunner();
  await queryRunner.connect();
  t.after(async () => {
    await queryRunner.query('SET track_counts = on').catch(() => undefined);
    await queryRunner.release();
  });
  try {
    await queryRunner.query('SET track_counts = off');
  } catch {
    t.skip('this role cannot change track_counts, so the blind-guard case cannot be produced');
    return;
  }
  const plan = planForwardRestore(1700000003300, CURRENT_SCHEMA_VERSION);
  assert.equal(plan.mode, 'forward');
  const schema = stagingSchemaName(randomUUID());
  // With the counters off, a migration that wrote into the live schema would
  // move rows without moving any counter — the guard would pass. The restore
  // must refuse instead of running blind.
  await assert.rejects(
    () =>
      executeForwardRestore(queryRunner, {
        schema,
        filePath: path.join(BACKUP_DIR, 'never-read.xdars'),
        key: Buffer.alloc(32),
        backupId: randomUUID(),
        manifest: { tables: [] } as any,
        plan
      }),
    /track_counts is off/
  );
  const created = await queryRunner.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [schema]);
  assert.equal(created.length, 0, 'the restore refused before creating anything');
});

test('the live-schema guard sees a change to a function body', async (t) => {
  const live = await migratedDatabase(t);
  if (!live) return;
  const queryRunner = live.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();
  try {
    const before = await schemaState(queryRunner, 'public');
    // Same name, same identity arguments, different body: only a fingerprint of
    // the definition can see this.
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION public.audit_events_immutable() RETURNS trigger AS $$
       BEGIN
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`
    );
    const after = await schemaState(queryRunner, 'public');
    const changed = stateDifference(before, after);
    assert.ok(
      changed.some((entry) => entry.startsWith('function:audit_events_immutable')),
      `the changed function must be named, got: ${changed.join(', ')}`
    );
  } finally {
    await queryRunner.rollbackTransaction();
    await queryRunner.release();
  }
});

test('a same-version restore never empties a table it must preserve', async (t) => {
  const live = await migratedDatabase(t);
  if (!live) return;
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  t.after(() => fs.rmSync(BACKUP_DIR, { recursive: true, force: true }));
  const archivePath = path.join(BACKUP_DIR, 'same-version.xdars');
  const backupId = randomUUID();
  const key = Buffer.from(process.env.BACKUP_ENCRYPTION_KEY!, 'base64');

  const workspaceId = randomUUID();
  await live.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, 'کارگاه', 'same-version-workspace')`, [workspaceId]);
  await live.query(
    `INSERT INTO students (id, workspace_id, code, full_name) VALUES ($1, $2, 'S001', 'SAME-VERSION-STUDENT')`,
    [randomUUID(), workspaceId]
  );
  const exported = await exportSnapshot(live, { backupId, appVersion: '3.0.0', filePath: archivePath, key });

  // 1. A preserved table (outside every backup) starts referencing a replaced
  //    one, so TRUNCATE … CASCADE would empty the backup history.
  const cascadeRunner = live.createQueryRunner();
  await cascadeRunner.connect();
  await cascadeRunner.startTransaction();
  try {
    await cascadeRunner.query(
      `ALTER TABLE backup_settings ADD CONSTRAINT backup_settings_updated_by_probe FOREIGN KEY (updated_by) REFERENCES users(id)`
    );
    await assert.rejects(
      () => applyArchive(cascadeRunner, { filePath: archivePath, key, backupId, manifest: exported.manifest }),
      /TRUNCATE CASCADE would also empty tables outside the restore set \(backup_settings\)/
    );
  } finally {
    await cascadeRunner.rollbackTransaction();
    await cascadeRunner.release();
  }

  // 2. A trigger on a restored table writing into a preserved one moves its
  //    rows without any cascade, and the row-count guard catches it.
  const triggerRunner = live.createQueryRunner();
  await triggerRunner.connect();
  await triggerRunner.startTransaction();
  try {
    await triggerRunner.query(
      `CREATE FUNCTION restore_preserved_probe() RETURNS trigger AS $$
       BEGIN
         INSERT INTO backup_settings (id) VALUES ('restore-probe');
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`
    );
    await triggerRunner.query(
      `CREATE TRIGGER students_restore_preserved_probe AFTER INSERT ON students FOR EACH ROW EXECUTE FUNCTION restore_preserved_probe()`
    );
    await assert.rejects(
      () => applyArchive(triggerRunner, { filePath: archivePath, key, backupId, manifest: exported.manifest }),
      /restore changed backup_settings, a table it must preserve/
    );
  } finally {
    await triggerRunner.rollbackTransaction();
    await triggerRunner.release();
  }

  // The refusals rolled back: the live data is still the seeded state.
  const [student] = await live.query(`SELECT full_name FROM students`);
  assert.equal(student.full_name, 'SAME-VERSION-STUDENT');
});
