import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { config } from './config';
import { ENTITIES } from './database/entities';
import { MIGRATIONS } from './database/migrations';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { WorkspacesModule } from './modules/workspaces/workspaces.module';
import { QuestionsModule } from './modules/questions/questions.module';
import { TaxonomyModule } from './modules/taxonomy/taxonomy.module';
import { GamesModule } from './modules/games/games.module';
import { ExamsModule } from './modules/exams/exams.module';
import { AttemptsModule } from './modules/attempts/attempts.module';
import { DataModule } from './modules/data/data.module';
import { AiModule } from './modules/ai/ai.module';
import { AdminModule } from './modules/admin/admin.module';
import { EnrollmentsModule } from './modules/enrollments/enrollments.module';
import { ColleaguesModule } from './modules/colleagues/colleagues.module';
import { DuplicatesModule } from './modules/duplicates/duplicates.module';
import { HealthController } from './modules/health/health.controller';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      url: config.databaseUrl,
      entities: ENTITIES,
      // Same registry as `npm run migrate` (database/migrations/index.ts), so
      // every migration the runner applies is also known to the application.
      migrations: MIGRATIONS,
      synchronize: false,
      migrationsRun: false,
      logging: false
    }),
    AuditModule,
    AuthModule,
    AdminModule,
    EnrollmentsModule,
    ColleaguesModule,
    DuplicatesModule,
    WorkspacesModule,
    QuestionsModule,
    TaxonomyModule,
    GamesModule,
    ExamsModule,
    AttemptsModule,
    DataModule,
    AiModule
  ],
  controllers: [HealthController]
})
export class AppModule {}
