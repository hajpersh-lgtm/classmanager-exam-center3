import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { config } from '../config';
import { ENTITIES } from './entities';
import { MIGRATIONS } from './migrations';

export function buildDataSource(url = config.databaseUrl): DataSource {
  return new DataSource({
    type: 'postgres',
    url,
    entities: ENTITIES,
    migrations: MIGRATIONS,
    synchronize: false,
    logging: false,
    // Same bounded pool as the application, so a migration run cannot open an
    // unbounded number of connections either.
    extra: config.dbPoolOptions
  });
}

export const AppDataSource = buildDataSource();
