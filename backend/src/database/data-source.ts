import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { config } from '../config';
import { ENTITIES } from './entities';
import { InitialSchema1700000000000 } from './migrations/1700000000000-InitialSchema';

export function buildDataSource(url = config.databaseUrl): DataSource {
  return new DataSource({
    type: 'postgres',
    url,
    entities: ENTITIES,
    migrations: [InitialSchema1700000000000],
    synchronize: false,
    logging: false
  });
}

export const AppDataSource = buildDataSource();
