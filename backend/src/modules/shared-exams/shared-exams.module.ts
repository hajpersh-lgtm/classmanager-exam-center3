import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Exam, ExamQuestion, Question, SharedExam, SharedExamImport, TeacherProfile, User } from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { SharedExamsController } from './shared-exams.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([SharedExam, SharedExamImport, Exam, ExamQuestion, Question, TeacherProfile, User]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [SharedExamsController]
})
export class SharedExamsModule {}
