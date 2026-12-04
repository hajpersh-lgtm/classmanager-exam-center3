import 'reflect-metadata';
import { buildDataSource } from './data-source';
import { config } from '../config';

/** `npm run migrate` — applies every pending migration, in order. */
async function main() {
  if (!config.databaseUrl) {
    console.error('DATABASE_URL is not configured. See backend/.env.example.');
    process.exit(1);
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
