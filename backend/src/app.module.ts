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
import { SharedExamsModule } from './modules/shared-exams/shared-exams.module';
import { AttemptsModule } from './modules/attempts/attempts.module';
import { ParticipationTitlesModule } from './modules/titles/titles.module';
import { DataModule } from './modules/data/data.module';
import { AiModule } from './modules/ai/ai.module';
import { DedupModule } from './modules/dedup/dedup.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { PerformanceModule } from './modules/performance/performance.module';
import { AdminModule } from './modules/admin/admin.module';
import { FeaturesModule } from './modules/features/features.module';
import { SettingsModule } from './modules/settings/settings.module';
import { EnrollmentsModule } from './modules/enrollments/enrollments.module';
import { CreatorModule } from './modules/creator/creator.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { SupportModule } from './modules/support/support.module';
import { HealthModule } from './modules/health/health.module';
import { BackupModule } from './modules/backup/backup.module';
import { ContentStudioModule } from './modules/content-studio/content-studio.module';
import { AiLearningAnalysisModule } from './modules/ai-learning-analysis/ai-learning-analysis.module';
import { AiTeacherAssistantModule } from './modules/ai-teacher-assistant/ai-teacher-assistant.module';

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
      logging: false,
      extra: config.dbPoolOptions
    }),
    AuditModule,
    AuthModule,
    FeaturesModule,
    SettingsModule,
    AdminModule,
    NotificationsModule,
    SupportModule,
    EnrollmentsModule,
    CreatorModule,
    WorkspacesModule,
    QuestionsModule,
    TaxonomyModule,
    GamesModule,
    ExamsModule,
    SharedExamsModule,
    AttemptsModule,
    // The student's own participation counter and title.
    ParticipationTitlesModule,
    // The student's own performance overview («عملکرد من»).
    PerformanceModule,
    AnalyticsModule,
    DataModule,
    DedupModule,
    AiModule,
    // Public liveness/readiness plus the Super Admin health centre.
    HealthModule,
    // Encrypted full backups, integrity verification and safe restoration.
    BackupModule,
    // Super-admin-only Xdars AI Content Studio.
    ContentStudioModule,
    // Teacher-facing, class-level learning analysis via the shared task router.
    AiLearningAnalysisModule,
    // Teacher-facing assistant through the shared, task-scoped AI gateway.
    AiTeacherAssistantModule
  ]
})
export class AppModule {}
