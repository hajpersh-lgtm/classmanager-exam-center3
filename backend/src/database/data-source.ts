import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { config } from '../config';
import { ENTITIES } from './entities';
import { InitialSchema1700000000000 } from './migrations/1700000000000-InitialSchema';
import { WorkspaceSettingsAndGames1700000000100 } from './migrations/1700000000100-WorkspaceSettingsAndGames';
import { QuestionBank1700000000200 } from './migrations/1700000000200-QuestionBank';
import { StudentAccounts1700000000300 } from './migrations/1700000000300-StudentAccounts';
import { QuestionTaxonomy1700000000400 } from './migrations/1700000000400-QuestionTaxonomy';
import { SuperAdmin1700000000500 } from './migrations/1700000000500-SuperAdmin';
import { EducationalGames1700000000600 } from './migrations/1700000000600-EducationalGames';
import { Html5GamePackages1700000000700 } from './migrations/1700000000700-Html5GamePackages';

export function buildDataSource(url = config.databaseUrl): DataSource {
  return new DataSource({
    type: 'postgres',
    url,
    entities: ENTITIES,
    migrations: [
      InitialSchema1700000000000,
      WorkspaceSettingsAndGames1700000000100,
      QuestionBank1700000000200,
      StudentAccounts1700000000300,
      QuestionTaxonomy1700000000400,
      SuperAdmin1700000000500,
      EducationalGames1700000000600,
      Html5GamePackages1700000000700
    ],
    synchronize: false,
    logging: false
  });
}

export const AppDataSource = buildDataSource();
