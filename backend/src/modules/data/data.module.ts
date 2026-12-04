import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  GradingRecord,
  PublishedResult,
  Question,
  Student
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { DataController } from './data.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClassRoom,
      Student,
      Question,
      Exam,
      ExamAssignment,
      ExamAttempt,
      ExamAnswer,
      GradingRecord,
      PublishedResult
    ]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [DataController]
})
export class DataModule {}
