import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  CmqSourceDocument,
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
import { CmqSourceDocumentsService } from '../questions/cmq-source-documents.service';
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
      User,
      CmqSourceDocument
    ]),
    AuditModule,
    WorkspacesModule,
    DedupModule
  ],
  controllers: [SharedExamsController, SharedExamUpdatesController],
  // Read-only use of the uploaded CMQ source document: a received exam's CMQ
  // questions are re-proved against a document this workspace itself uploaded.
  providers: [CmqSourceDocumentsService]
})
export class SharedExamsModule {}
