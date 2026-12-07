import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Student,
  StudentEnrollment,
  StudentInvite,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { EnrollmentsController } from './enrollments.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Workspace, ClassRoom, Student, StudentEnrollment, StudentInvite]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [EnrollmentsController]
})
export class EnrollmentsModule {}
