import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AdminReauthGrant,
  ClassRoom,
  RefreshSession,
  Student,
  StudentEnrollment,
  User,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { AdminController } from './admin.controller';
import { AdminAnalyticsService } from './admin-analytics.service';
import { CsvExportService } from './csv-export.service';
import { PermissionsGuard } from './admin.guard';
import { PlatformAdminService } from './admin.service';
import { ReauthService } from './reauth.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, Workspace, ClassRoom, Student, StudentEnrollment, RefreshSession, AdminReauthGrant]),
    AuditModule
  ],
  controllers: [AdminController],
  providers: [PlatformAdminService, PermissionsGuard, ReauthService, CsvExportService, AdminAnalyticsService],
  exports: [PlatformAdminService, PermissionsGuard, ReauthService, CsvExportService, AdminAnalyticsService]
})
export class AdminModule {}
