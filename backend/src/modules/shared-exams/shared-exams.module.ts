import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Exam,
  ExamQuestion,
  Question,
  SharedExam,
  SharedExamImport,
  SharedExamUpdate,
  SharedExamVersion,
  TeacherProfile,
  User
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { DedupModule } from '../dedup/dedup.module';
import { SharedExamsController } from './shared-exams.controller';
import { SharedExamUpdatesController } from './shared-exam-updates.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SharedExam,
      SharedExamImport,
      SharedExamVersion,
      SharedExamUpdate,
      Exam,
      ExamQuestion,
      Question,
      TeacherProfile,
      User
    ]),
    AuditModule,
    WorkspacesModule,
    DedupModule
  ],
  controllers: [SharedExamsController, SharedExamUpdatesController]
})
export class SharedExamsModule {}
