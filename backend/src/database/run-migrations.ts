import 'reflect-metadata';
import { buildDataSource } from './data-source';
import { config } from '../config';

/**
 * The parsed target of `DATABASE_URL`, or `null` when it cannot be trusted.
 *
 * The gate never guesses: a value that is not an absolute `postgres://` /
 * `postgresql://` URL with a host and a database name is rejected instead of
 * being treated as a throwaway database.
 */
function parseTarget(url: string): { database: string } | null {
  const value = String(url || '').trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null;
  if (!parsed.hostname) return null;
  const database = parsed.pathname.replace(/^\//, '');
  // An empty name would make the driver fall back to the user name, so it is
  // not a database the gate can reason about.
  if (!database) return null;
  return { database };
}

/**
 * A throwaway database name: `*_test` or `*_ci`, exact suffix, with at least
 * one character before the underscore. `_test` alone, `test`, `mydb_test2`,
 * `MYDB_TEST` (PostgreSQL would fold an unquoted identifier to lower case, so
 * the target is not the one the name claims) and anything the parser could not
 * read all fail closed.
 */
const TEMPORARY_DATABASE = /^[A-Za-z0-9_]+_(test|ci)$/;

function isTemporaryDatabase(url: string): boolean {
  const target = parseTarget(url);
  return target !== null && TEMPORARY_DATABASE.test(target.database);
}

/**
 * R10-L4 / R11 — the raw runner used to apply every pending migration as soon
 * as `DATABASE_URL` was exported, so a shell pointed at production migrated it
 * with no confirmation.
 *
 * The rule is now one line, with no environment escape hatch: only a database
 * whose *name* proves it is disposable skips the confirmation. Neither
 * `NODE_ENV=development` nor `CMEC_ENV=development|test` can turn a real
 * database into a temporary one — that was the R10 loophole, and a development
 * shell pointed at production is exactly the mistake this gate exists for.
 *
 * `CMEC_MIGRATE_CONFIRM=yes` is the operator's explicit decision; the cPanel
 * one-shot script sets it from its own `--yes`.
 */
function confirmationRequired(url: string): boolean {
  return !isTemporaryDatabase(url);
}

/** `npm run migrate` — applies every pending migration, in order. */
async function main() {
  if (!config.databaseUrl) {
    console.error('DATABASE_URL is not configured. See backend/.env.example.');
    process.exit(1);
  }
  if (config.deploymentEnvInvalid) {
    console.error(`CMEC_ENV="${config.deploymentEnvInvalid}" is not a known environment. Use production, staging, development or test.`);
    process.exit(2);
  }
  // Every check below runs before a connection is built or opened.
  const target = parseTarget(config.databaseUrl);
  if (!target) {
    console.error(
      [
        'Refusing to connect: DATABASE_URL is not a usable PostgreSQL URL.',
        'Expected postgres://user:password@host:5432/database (a host and a database name are required).',
        'See docs/MIGRATION.md §1.3–1.4.'
      ].join('\n')
    );
    process.exit(2);
  }
  if (confirmationRequired(config.databaseUrl) && String(process.env.CMEC_MIGRATE_CONFIRM || '').trim() !== 'yes') {
    console.error(
      [
        'Refusing to apply migrations without an explicit confirmation.',
        `The target database "${target.database}" is not a throwaway *_test or *_ci database,`,
        'and no environment value makes it one.',
        '  - On a cPanel host run: deploy/cpanel/migrate.sh --yes (it sets the confirmation for you).',
        '  - Otherwise set CMEC_MIGRATE_CONFIRM=yes after taking and verifying a backup.',
        'See docs/MIGRATION.md §1.3–1.4.'
      ].join('\n')
    );
    process.exit(2);
  }
  const dataSource = buildDataSource();
  await dataSource.initialize();
  try {
    const applied = await dataSource.runMigrations({ transaction: 'each' });
    console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.');
  } finally {
    await dataSource.destroy();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error.message);
  process.exit(1);
});
