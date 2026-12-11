import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AdminReauthGrant,
  Announcement,
  AuditEvent,
  ClassRoom,
  ContentDuplicate,
  ContentReport,
  ContentReportEvent,
  Exam,
  Game,
  GamePackage,
  GameVersion,
  Question,
  RefreshSession,
  SharedExam,
  SharedExamVersion,
  Student,
  StudentEnrollment,
  TeacherProfile,
  User,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { FeaturesModule } from '../features/features.module';
import { GamesModule } from '../games/games.module';
import { SettingsModule } from '../settings/settings.module';
import { AdminController } from './admin.controller';
import { AdminAnnouncementsController } from './announcements-admin.controller';
import { AnnouncementsAdminService } from './announcements-admin.service';
import { AdminAuditController } from './audit-admin.controller';
import { AdminAuthEventsController } from './auth-events.controller';
import { AdminSessionsController } from './session-admin.controller';
import { AdminClassesController } from './class-admin.controller';
import { AdminGamesController } from './game-admin.controller';
import { AdminQuestionBankController } from './question-bank-admin.controller';
import { AdminReportsController } from './reports-admin.controller';
import { AdminSharedExamsController } from './shared-exam-admin.controller';
import { AdminStudentsController } from './student-admin.controller';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AuditAdminService } from './audit-admin.service';
import { AdminFeatureFlagsController } from './feature-flags-admin.controller';
import { ClassAdminService } from './class-admin.service';
import { AdminPlatformSettingsController } from './platform-settings-admin.controller';
import { CsvExportService } from './csv-export.service';
import { GameAdminService } from './game-admin.service';
import { PermissionsGuard } from './admin.guard';
import { PlatformAdminService } from './admin.service';
import { QuestionBankAdminService } from './question-bank-admin.service';
import { ReportsAdminService } from './reports-admin.service';
import { ReauthService } from './reauth.service';
import { SessionAdminService } from './session-admin.service';
import { SharedExamAdminService } from './shared-exam-admin.service';
import { StudentAdminService } from './student-admin.service';
import { TeacherDirectoryService } from './teacher-directory.service';
import { TeacherRecoveryController } from './teacher-recovery.controller';
import { TeacherRecoveryService } from './teacher-recovery.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      Workspace,
      ClassRoom,
      Student,
      StudentEnrollment,
      RefreshSession,
      AdminReauthGrant,
      TeacherProfile,
      Question,
      Exam,
      Game,
      SharedExam,
      SharedExamVersion,
      GameVersion,
      GamePackage,
      ContentDuplicate,
      ContentReport,
      ContentReportEvent,
      Announcement,
      AuditEvent
    ]),
    AuditModule,
    NotificationsModule,
    FeaturesModule,
    SettingsModule,
    GamesModule
  ],
  controllers: [
    AdminController,
    AdminAnnouncementsController,
    AdminPlatformSettingsController,
    AdminFeatureFlagsController,
    AdminAuditController,
    AdminAuthEventsController,
    AdminSessionsController,
    TeacherRecoveryController,
    AdminStudentsController,
    AdminClassesController,
    AdminSharedExamsController,
    AdminGamesController,
    AdminQuestionBankController,
    AdminReportsController
  ],
  providers: [
    PlatformAdminService,
    PermissionsGuard,
    ReauthService,
    TeacherRecoveryService,
    TeacherDirectoryService,
    StudentAdminService,
    ClassAdminService,
    CsvExportService,
    AdminAnalyticsService,
    AuditAdminService,
    SessionAdminService,
    SharedExamAdminService,
    GameAdminService,
    QuestionBankAdminService,
    ReportsAdminService,
    AnnouncementsAdminService
  ],
  exports: [
    PlatformAdminService,
    PermissionsGuard,
    ReauthService,
    TeacherRecoveryService,
    TeacherDirectoryService,
    StudentAdminService,
    ClassAdminService,
    CsvExportService,
    AdminAnalyticsService,
    SharedExamAdminService,
    GameAdminService,
    QuestionBankAdminService,
    ReportsAdminService,
    AnnouncementsAdminService
  ]
})
export class AdminModule {}
