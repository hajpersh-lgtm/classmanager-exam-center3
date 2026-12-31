import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Exam,
  ExamAssignment,
  ExamAttempt,
  ExamQuestion,
  GradingRecord,
  Question,
  RefreshSession,
  Student,
  StudentCredential,
  StudentEnrollment,
  StudentPhoto,
  TeacherProfile,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { SettingsModule } from '../settings/settings.module';
import { WorkspaceAccess } from './access.service';
import { ClassAllowanceService } from './class-allowance.service';
import { WorkspacesController } from './workspaces.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Workspace,
      WorkspaceMembership,
      ClassRoom,
      Student,
      StudentCredential,
      StudentEnrollment,
      StudentPhoto,
      RefreshSession,
      Question,
      Exam,
      ExamAssignment,
      ExamAttempt,
      ExamQuestion,
      GradingRecord,
      TeacherProfile,
      User
    ]),
    AuditModule,
    SettingsModule
  ],
  controllers: [WorkspacesController],
  providers: [WorkspaceAccess, ClassAllowanceService],
  exports: [WorkspaceAccess, ClassAllowanceService]
})
export class WorkspacesModule {}
