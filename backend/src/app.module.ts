import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { config } from './config';
import { ENTITIES } from './database/entities';
import { InitialSchema1700000000000 } from './database/migrations/1700000000000-InitialSchema';
import { WorkspaceSettingsAndGames1700000000100 } from './database/migrations/1700000000100-WorkspaceSettingsAndGames';
import { QuestionBank1700000000200 } from './database/migrations/1700000000200-QuestionBank';
import { StudentAccounts1700000000300 } from './database/migrations/1700000000300-StudentAccounts';
import { QuestionTaxonomy1700000000400 } from './database/migrations/1700000000400-QuestionTaxonomy';
import { SuperAdmin1700000000500 } from './database/migrations/1700000000500-SuperAdmin';
import { EducationalGames1700000000600 } from './database/migrations/1700000000600-EducationalGames';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { WorkspacesModule } from './modules/workspaces/workspaces.module';
import { QuestionsModule } from './modules/questions/questions.module';
import { TaxonomyModule } from './modules/taxonomy/taxonomy.module';
import { GamesModule } from './modules/games/games.module';
import { ExamsModule } from './modules/exams/exams.module';
import { AttemptsModule } from './modules/attempts/attempts.module';
import { DataModule } from './modules/data/data.module';
import { AdminModule } from './modules/admin/admin.module';
import { HealthController } from './modules/health/health.controller';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      url: config.databaseUrl,
      entities: ENTITIES,
      migrations: [
        InitialSchema1700000000000,
        WorkspaceSettingsAndGames1700000000100,
        QuestionBank1700000000200,
        StudentAccounts1700000000300,
        QuestionTaxonomy1700000000400,
        SuperAdmin1700000000500,
        EducationalGames1700000000600
      ],
      synchronize: false,
      migrationsRun: false,
      logging: false
    }),
    AuditModule,
    AuthModule,
    AdminModule,
    WorkspacesModule,
    QuestionsModule,
    TaxonomyModule,
    GamesModule,
    ExamsModule,
    AttemptsModule,
    DataModule
  ],
  controllers: [HealthController]
})
export class AppModule {}
