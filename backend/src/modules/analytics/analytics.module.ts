import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Exam,
  ExamAssignment,
  ExamAttempt,
  GradingRecord,
  Question,
  Student,
  StudentEnrollment
} from '../../database/entities';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Exam,
      ExamAttempt,
      ExamAssignment,
      GradingRecord,
      Student,
      StudentEnrollment,
      ClassRoom,
      Question
    ]),
    WorkspacesModule
  ],
  controllers: [AnalyticsController],
  providers: [AnalyticsService],
  exports: [AnalyticsService]
})
export class AnalyticsModule {}
