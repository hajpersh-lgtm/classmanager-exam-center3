import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  CmqSourceDocument,
  Exam,
  ExamAssignment,
  ExamAttempt,
  ExamQuestion,
  Question,
  Student,
  TeacherProfile,
  User,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { CmqSourceDocumentsService } from '../questions/cmq-source-documents.service';
import { ExamsController } from './exams.controller';
import { AssignmentsController } from './assignments.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Exam,
      ExamQuestion,
      Question,
      ExamAttempt,
      ExamAssignment,
      ClassRoom,
      Student,
      CmqSourceDocument,
      Workspace,
      TeacherProfile,
      User
    ]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [ExamsController, AssignmentsController],
  // Read-only use of the uploaded CMQ source document, so an exam can re-prove
  // a question's verdict against the file the server itself extracted.
  providers: [CmqSourceDocumentsService]
})
export class ExamsModule {}
