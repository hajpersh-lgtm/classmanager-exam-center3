import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ContentDuplicate,
  Exam,
  ExamAttempt,
  ExamQuestion,
  Game,
  Question,
  SharedExam,
  SharedExamCopy,
  SharedExamVersion,
  TeacherAvatar,
  TeacherProfile,
  User
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { ColleaguesController } from './colleagues.controller';
import { SharedExamsController } from './shared-exams.controller';
import { ExamBankService } from './exam-bank.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      TeacherProfile,
      TeacherAvatar,
      Question,
      Exam,
      Game,
      ExamQuestion,
      ExamAttempt,
      SharedExam,
      SharedExamVersion,
      SharedExamCopy,
      ContentDuplicate
    ]),
    AuditModule,
    WorkspacesModule
  ],
  controllers: [ColleaguesController, SharedExamsController],
  providers: [ExamBankService]
})
export class ColleaguesModule {}
