import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  ExamProctoringEvent,
  GradingRecord,
  PublishedResult,
  Student
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AttemptsService } from './attempts.service';
import { StudentAttemptsController } from './student.controller';
import { GradingController } from './grading.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ExamAttempt,
      ExamAnswer,
      ExamProctoringEvent,
      ExamAssignment,
      Exam,
      Student,
      ClassRoom,
      GradingRecord,
      PublishedResult
    ]),
    AuditModule,
    WorkspacesModule,
    AiModule
  ],
  controllers: [StudentAttemptsController, GradingController],
  providers: [AttemptsService],
  exports: [AttemptsService]
})
export class AttemptsModule {}
