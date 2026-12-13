import 'reflect-metadata';
import { buildDataSource } from './data-source';
import { config } from '../config';

/**
 * Whether this target database is a throwaway one that a test/CI run created.
 * A name ending in `_test` is the same rule `prepareDatabase()` already trusts,
 * so CI never needs a confirmation flag.
 */
function isTemporaryDatabase(url: string): boolean {
  try {
    const name = new URL(url).pathname.replace(/^\//, '');
    return /_test$/i.test(name) || /_ci$/i.test(name);
  } catch {
    return false;
  }
}

/**
 * R10-L4 — the raw runner used to apply every pending migration as soon as
 * `DATABASE_URL` was exported, so a shell pointed at production migrated it with
 * no confirmation. It now refuses unless the target is clearly temporary, the
 * environment is explicitly development/test, or the operator states
 * `CMEC_MIGRATE_CONFIRM=yes` (which `deploy/cpanel/migrate.sh --yes` sets).
 *
 * Fail-closed: a host that looks deployed but forgot `NODE_ENV` still needs the
 * confirmation, because `config.secureDeployment` is true for it.
 */
function confirmationRequired(url: string): boolean {
  if (isTemporaryDatabase(url)) return false;
  const env = config.deploymentEnv;
  if (env === 'development' || env === 'test') return false;
  if (!config.secureDeployment && (config.nodeEnv === 'development' || config.nodeEnv === 'test')) return false;
  return true;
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
  if (confirmationRequired(config.databaseUrl) && String(process.env.CMEC_MIGRATE_CONFIRM || '').trim() !== 'yes') {
    console.error(
      [
        'Refusing to apply migrations without an explicit confirmation.',
        'This target is not a throwaway *_test database and the environment is not development.',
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
