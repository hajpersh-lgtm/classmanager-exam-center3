import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClassRoom, Exam, ExamAssignment, ExamAttempt, ExamQuestion, Question, Student } from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { DuplicatesModule } from '../duplicates/duplicates.module';
import { ExamsController } from './exams.controller';
import { AssignmentsController } from './assignments.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Exam, ExamQuestion, Question, ExamAttempt, ExamAssignment, ClassRoom, Student]),
    AuditModule,
    WorkspacesModule,
    DuplicatesModule
  ],
  controllers: [ExamsController, AssignmentsController]
})
export class ExamsModule {}
