"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
require("reflect-metadata");
const data_source_1 = require("./data-source");
const config_1 = require("../config");
/** `npm run migrate` — applies every pending migration, in order. */
async function main() {
    if (!config_1.config.databaseUrl) {
        console.error('DATABASE_URL is not configured. See backend/.env.example.');
        process.exit(1);
    }
    const dataSource = (0, data_source_1.buildDataSource)();
    await dataSource.initialize();
    try {
        const applied = await dataSource.runMigrations({ transaction: 'each' });
        console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.');
    }
    finally {
        await dataSource.destroy();
    }
}
main().catch((error) => {
    console.error('Migration failed:', error.message);
    process.exit(1);
});
