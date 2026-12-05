import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Exam,
  ExamAssignment,
  ExamAttempt,
  Question,
  RefreshSession,
  Student,
  StudentCredential,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspaceAccess } from './access.service';
import { WorkspacesController } from './workspaces.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Workspace,
      WorkspaceMembership,
      ClassRoom,
      Student,
      StudentCredential,
      RefreshSession,
      Question,
      Exam,
      ExamAssignment,
      ExamAttempt,
      User
    ]),
    AuditModule
  ],
  controllers: [WorkspacesController],
  providers: [WorkspaceAccess],
  exports: [WorkspaceAccess]
})
export class WorkspacesModule {}
