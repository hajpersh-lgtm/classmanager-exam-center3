import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AdminReauthGrant,
  AuditEvent,
  ClassRoom,
  Exam,
  Game,
  Question,
  RefreshSession,
  SharedExam,
  Student,
  StudentEnrollment,
  TeacherProfile,
  User,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { AdminController } from './admin.controller';
import { AdminAuthEventsController } from './auth-events.controller';
import { AdminClassesController } from './class-admin.controller';
import { AdminStudentsController } from './student-admin.controller';
import { AdminAnalyticsService } from './admin-analytics.service';
import { ClassAdminService } from './class-admin.service';
import { CsvExportService } from './csv-export.service';
import { PermissionsGuard } from './admin.guard';
import { PlatformAdminService } from './admin.service';
import { ReauthService } from './reauth.service';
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
      AuditEvent
    ]),
    AuditModule
  ],
  controllers: [
    AdminController,
    AdminAuthEventsController,
    TeacherRecoveryController,
    AdminStudentsController,
    AdminClassesController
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
    AdminAnalyticsService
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
    AdminAnalyticsService
  ]
})
export class AdminModule {}
