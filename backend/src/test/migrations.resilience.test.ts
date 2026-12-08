import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { buildDataSource } from '../database/data-source';
import { MIGRATIONS } from '../database/migrations';

/**
 * Migration resilience against the failure the TNTcloud host produced.
 *
 * The 3.0.0 deployment stopped on `1700000000000-InitialSchema` with
 * `extension "pgcrypto" is not available`, and the run left the database empty.
 * Two things have to hold for the operator to be able to recover without a
 * restore, and both are proved here against a real server:
 *
 *   1. a failing migration rolls its own transaction back, so no half-built
 *      schema and no `migrations` row survive it, and the fixed chain then
 *      continues from the last recorded migration;
 *   2. the whole chain runs as a least-privilege role — no superuser, and no
 *      right to install extensions — because that is the only role a shared
 *      cPanel database offers.
 *
 * Both tests create and drop their own throwaway database, so they never touch
 * the suite's database. A role that cannot CREATE DATABASE (or CREATE ROLE)
 * skips instead of failing: CI runs them as `postgres`.
 */
const TEST_DB = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';

const SUFFIX = `${process.pid}_${randomBytes(4).toString('hex')}`;

interface TestDbParts {
  prefix: string;
  credentials: string;
  hostPort: string;
  database: string;
  query: string;
}

function parts(): TestDbParts {
  const match = /^(postgres(?:ql)?:\/\/)([^/]*)\/([^?]*)(\?.*)?$/i.exec(TEST_DB);
  if (!match) {
    throw new Error(`DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database, got "${TEST_DB.replace(/:[^:@/]+@/, ':***@')}"`);
  }
  return { prefix: match[1], credentials: match[2], hostPort: match[2].split('@').pop() || '', database: match[3], query: match[4] || '' };
}

function urlFor(database: string, role?: { name: string; password: string }): string {
  const p = parts();
  const credentials = role ? `${encodeURIComponent(role.name)}:${encodeURIComponent(role.password)}@${p.hostPort}` : p.credentials;
  return `${p.prefix}${credentials}/${database}${p.query}`;
}

async function adminDataSource(): Promise<DataSource> {
  const admin = buildDataSource(urlFor('postgres'));
  try {
    await admin.initialize();
  } catch (error: any) {
    await admin.destroy().catch(() => undefined);
    assert.fail(`cannot reach the test PostgreSQL server: ${error.message}`);
  }
  return admin;
}

async function dropDatabase(admin: DataSource, name: string): Promise<void> {
  try {
    // WITH (FORCE) closes any connection a crashed run left behind (PG13+).
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } catch (error: any) {
    console.error(`cleanup: could not drop the throwaway database ${name}: ${error.message}`);
  }
}

/**
 * The migration that failed on the host, reduced to its essential shape: a
 * statement that works, then a `CREATE EXTENSION` the server cannot satisfy.
 * `cmec_missing_extension` does not exist anywhere, so the server answers
 * `extension "cmec_missing_extension" is not available` exactly as it did for
 * `pgcrypto` on TNTcloud.
 */
class UnavailableExtension1700000000001 implements MigrationInterface {
  name = 'UnavailableExtension1700000000001';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE broken_probe (id int)`);
    await q.query(`CREATE EXTENSION IF NOT EXISTS cmec_missing_extension`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS broken_probe`);
  }
}

test('a failed migration leaves nothing behind and the fixed chain continues from there', async (t) => {
  const admin = await adminDataSource();
  const database = `cmec_migrations_${SUFFIX}_rollback`;
  let created = false;
  let broken: DataSource | null = null;
  let fixed: DataSource | null = null;
  try {
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
    } catch (error: any) {
      if (error?.code === '42501') {
        t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
        return;
      }
      throw error;
    }

    // 1. Run the initial schema followed by a migration that cannot succeed.
    broken = buildDataSource(urlFor(database));
    broken.setOptions({ migrations: [MIGRATIONS[0], UnavailableExtension1700000000001] });
    await broken.initialize();
    await assert.rejects(
      () => broken!.runMigrations({ transaction: 'each' }),
      /cmec_missing_extension|is not available/,
      'the run must stop on the migration that asks for a missing extension'
    );

    // 2. The failing migration rolled back completely: its table is gone and it
    //    is not recorded, so a retry starts at the same place.
    assert.equal((await broken.query(`SELECT to_regclass('public.broken_probe') AS rel`))[0].rel, null, 'a failed migration must not leave its tables behind');
    const recorded = await broken.query('SELECT name FROM migrations ORDER BY id');
    assert.deepEqual(
      recorded.map((row: any) => row.name),
      [MIGRATIONS[0].name],
      'the failed migration must not be recorded; the earlier, committed one must stay recorded'
    );
    const applied = await broken.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`);
    assert.ok(applied[0].n >= 10, 'the first migration stays applied, as the runbook states');

    // 3. Re-running the real chain after the cause is fixed completes the schema.
    fixed = buildDataSource(urlFor(database));
    await fixed.initialize();
    const rest = await fixed.runMigrations({ transaction: 'each' });
    assert.deepEqual(
      rest.map((migration: any) => migration.name),
      MIGRATIONS.slice(1).map((migration: any) => migration.name),
      'the retry must apply exactly the migrations that were still pending'
    );
    const finalRows = await fixed.query('SELECT name FROM migrations ORDER BY id');
    assert.deepEqual(finalRows.map((row: any) => row.name), MIGRATIONS.map((migration: any) => migration.name));
    assert.equal((await fixed.query(`SELECT to_regclass('public.broken_probe') AS rel`))[0].rel, null);
    assert.equal((await fixed.runMigrations({ transaction: 'each' })).length, 0, 'a further run applies nothing');
  } finally {
    if (broken && broken.isInitialized) await broken.destroy();
    if (fixed && fixed.isInitialized) await fixed.destroy();
    if (created) await dropDatabase(admin, database);
    if (admin.isInitialized) await admin.destroy();
  }
});

test('the whole chain runs as a least-privilege role without superuser or extension rights', async (t) => {
  const admin = await adminDataSource();
  const database = `cmec_migrations_${SUFFIX}_restricted`;
  const role = { name: `cmec_migrator_${SUFFIX}`, password: randomBytes(12).toString('hex') };
  let created = false;
  let roleCreated = false;
  let owner: DataSource | null = null;
  let restricted: DataSource | null = null;
  try {
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
    } catch (error: any) {
      if (error?.code === '42501') {
        t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
        return;
      }
      throw error;
    }
    try {
      await admin.query(`CREATE ROLE "${role.name}" LOGIN PASSWORD '${role.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
      roleCreated = true;
    } catch (error: any) {
      if (error?.code === '42501') {
        t.skip('the test role cannot CREATE ROLE; this test needs a role with CREATEROLE (CI uses postgres)');
        return;
      }
      throw error;
    }

    // Exactly the grants the runbook gives the application role: connect, and
    // rights on the public schema. Deliberately NO `CREATE` on the database, so
    // even a trusted extension such as pg_trgm cannot be installed by it.
    await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO "${role.name}"`);
    owner = buildDataSource(urlFor(database));
    await owner.initialize();
    await owner.query(`GRANT USAGE, CREATE ON SCHEMA public TO "${role.name}"`);
    await owner.destroy();
    owner = null;

    restricted = buildDataSource(urlFor(database, role));
    await restricted.initialize();

    // 1. The role really is the limited one we intend to test.
    const identity = await restricted.query('SELECT current_user AS name, rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user');
    assert.equal(identity[0].name, role.name);
    assert.equal(identity[0].rolsuper, false, 'the migration role must not be a superuser');
    assert.equal(identity[0].rolcreatedb, false);
    assert.equal(identity[0].rolcreaterole, false);

    // 2. The whole chain applies: a missing extension privilege costs the
    //    optional trigram index, never the migration.
    const applied = await restricted.runMigrations({ transaction: 'each' });
    assert.deepEqual(
      applied.map((migration: any) => migration.name),
      MIGRATIONS.map((migration: any) => migration.name),
      'every migration must apply as the least-privilege role'
    );

    const tables = await restricted.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    const tableNames = tables.map((row: any) => row.table_name);
    for (const table of ['users', 'workspaces', 'students', 'questions', 'migrations']) {
      assert.ok(tableNames.includes(table), `the restricted run must create ${table}`);
    }

    assert.equal(
      (await restricted.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`)).length,
      0,
      'this role cannot install pg_trgm; the migration must not depend on it'
    );
    assert.equal((await restricted.query(`SELECT to_regclass('public.questions_search_trgm_idx') AS rel`))[0].rel, null);
    assert.notEqual(
      (await restricted.query(`SELECT to_regclass('public.questions_search_idx') AS rel`))[0].rel,
      null,
      'the plain search index must still exist'
    );

    // 3. A second run is a no-op for this role too.
    assert.equal((await restricted.runMigrations({ transaction: 'each' })).length, 0);
  } finally {
    if (restricted && restricted.isInitialized) await restricted.destroy();
    if (owner && owner.isInitialized) await owner.destroy();
    if (created) await dropDatabase(admin, database);
    if (roleCreated) {
      await admin.query(`DROP ROLE IF EXISTS "${role.name}"`).catch((error: any) => {
        console.error(`cleanup: could not drop the throwaway role ${role.name}: ${error.message}`);
      });
    }
    if (admin.isInitialized) await admin.destroy();
  }
});
